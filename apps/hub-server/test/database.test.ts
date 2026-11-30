import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AutofillPolicyRule, CredentialMetadata, DeviceDescriptor, InterventionEvent } from '@omni-hub/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubDatabase, type AuditEntry } from '../src/db/index.js';
import { CircuitBreaker } from '../src/policy/circuit-breaker.js';
import { SessionRegistry } from '../src/sessions/session-registry.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const device: DeviceDescriptor = {
  deviceId: 'browser-1',
  name: 'Browser 1',
  kind: 'cloud-browser',
  tags: ['test'],
  state: 'AGENT_ACTIVE',
  streamInfo: { width: 1280, height: 720, fps: 1, transport: 'cdp-screencast' },
  lastSeenAt: timestamp,
};
const metadata: CredentialMetadata = {
  credentialId: 'record-1',
  source: 'apple-passwords-dpapi',
  label: 'Example',
  allowedOrigins: ['https://example.com'],
  allowedAppIds: [],
  usernameHint: 'u***',
  hasTotp: true,
  updatedAt: timestamp,
};
const rule: AutofillPolicyRule = {
  ruleId: 'rule-1',
  enabled: true,
  agentPattern: '*',
  devicePattern: device.deviceId,
  targetIdentifier: 'https://example.com',
  credentialId: metadata.credentialId,
  autoSubmit: false,
  maxConsecutiveFailures: 2,
};
const sample = 'fixture-value-that-must-not-be-persisted';

describe('HubDatabase', () => {
  let folder: string;
  let filePath: string;
  let store: HubDatabase;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'omni-hub-db-'));
    filePath = join(folder, 'metadata.sqlite');
    store = new HubDatabase(filePath);
  });

  afterEach(() => {
    store.close();
    rmSync(folder, { recursive: true });
  });

  it('persists metadata, policies, interventions and audits across reopens', () => {
    const registry = new SessionRegistry(store);
    registry.registerDevice({ ...device, currentContext: { targetIdentifier: 'https://example.com', title: sample } });
    registry.transitionState(device.deviceId, 'AGENT_ACTIVE');
    registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000);

    store.saveCredentialMetadata(metadata);
    store.savePolicy(rule);
    const event: InterventionEvent = {
      eventId: 'event-1',
      deviceId: device.deviceId,
      severity: 'warning',
      reason: 'unknown_credential',
      targetIdentifier: rule.targetIdentifier,
      createdAt: timestamp,
      message: sample,
    };
    store.saveIntervention(event);
    store.saveIntervention({ ...event, resolvedAt: timestamp });
    store.appendAudit({ deviceId: device.deviceId, action: 'autofill', outcome: 'denied' });
    store.close();
    store = new HubDatabase(filePath);

    const recovered = new SessionRegistry(store);
    expect(recovered.getDevice(device.deviceId)).toEqual({ ...device, state: 'OFFLINE' });
    expect(recovered.getTakeover(device.deviceId)).toBeNull();
    expect(store.listCredentialMetadata()).toEqual([metadata]);
    expect(store.listPolicies()).toEqual([rule]);
    expect(store.listInterventions()).toEqual([{
      ...event,
      resolvedAt: timestamp,
      message: 'No matching credential is available.',
    }]);
    expect(store.listAudit()).toMatchObject([{ deviceId: device.deviceId, action: 'autofill', outcome: 'denied' }]);
    expect(store.deletePolicy(rule.ruleId)).toBe(true);
    expect(store.deletePolicy(rule.ruleId)).toBe(false);
    expect(readFileSync(filePath).includes(Buffer.from(sample))).toBe(false);
  });

  it('allowlists audit columns and ignores extra secret-bearing fields', () => {
    store.saveDevice(device);
    const entry = {
      deviceId: device.deviceId,
      action: 'takeover_acquire',
      outcome: 'succeeded',
      password: sample,
      totpCode: sample,
      serviceAccountToken: sample,
    } satisfies AuditEntry & Record<string, string>;
    store.appendAudit(entry);
    store.saveCredentialMetadata({ ...metadata, ...{ password: sample, otpAuth: sample } });
    store.saveDevice({ ...device, ...{ sessionToken: sample } });
    const reader = new DatabaseSync(filePath, { readOnly: true });
    try {
      expect(reader.prepare('PRAGMA table_info(audit_logs)').all().map((column) => column.name)).toEqual([
        'audit_id', 'device_id', 'action', 'outcome', 'created_at',
      ]);
      const tables = [
        'devices', 'credential_metadata', 'autofill_policies', 'intervention_events',
        'recent_auth_failures', 'pending_auth_attempts', 'audit_logs',
      ];
      for (const table of tables) {
        const columns = reader.prepare(`PRAGMA table_info(${table})`).all();
        expect(columns.length).toBeGreaterThan(0);
        expect(columns.map((column) => column.name).join(',')).not.toMatch(/password|token|secret|otp_auth|totp_code|totp_seed/i);
      }
    } finally {
      reader.close();
    }
    expect(JSON.stringify(store.listAudit())).not.toContain(sample);
    expect(JSON.stringify(store.listCredentialMetadata())).not.toContain(sample);
    expect(readFileSync(filePath).includes(Buffer.from(sample))).toBe(false);
  });

  it('expires persisted failures after ten minutes and clears them after a verified departure', () => {
    const { deviceId } = device;
    const { targetIdentifier } = rule;
    let now = Date.parse(timestamp);
    store.saveDevice(device);
    const breaker = new CircuitBreaker(() => now, store);
    breaker.recordOutcome(deviceId, targetIdentifier, 'still_in_login');
    store.close();
    store = new HubDatabase(filePath);

    now += 600_001;
    const restored = new CircuitBreaker(() => now, store);
    expect(restored.recordOutcome(deviceId, targetIdentifier, 'still_in_login')).toBeNull();
    expect(store.recentAuthFailureAt(deviceId, targetIdentifier)).toBe(now);
    const afterDeparture = new CircuitBreaker(() => now, store);
    afterDeparture.recordOutcome(deviceId, targetIdentifier, 'left_login');
    expect(store.recentAuthFailureAt(deviceId, targetIdentifier)).toBeUndefined();
    expect(afterDeparture.status(deviceId, targetIdentifier)).toMatchObject({ tripped: false, consecutiveFailures: 0 });
  });

  it('settles a pending failure atomically using its original time', () => {
    const { deviceId } = device;
    const { targetIdentifier } = rule;
    const firstAt = Date.parse(timestamp);
    store.saveDevice(device);
    new CircuitBreaker(() => firstAt, store).recordOutcome(deviceId, targetIdentifier, 'still_in_login');
    const pending = { deviceId, targetIdentifier, limit: 2, startedAt: firstAt + 599_999 };
    store.beginAuthAttempt(pending);
    const breaker = new CircuitBreaker(() => firstAt + 1_200_000, store);
    const commit = () => breaker.recordOutcome(deviceId, targetIdentifier, 'still_in_login', pending.limit, pending.startedAt);
    const save = vi.spyOn(store, 'saveIntervention').mockImplementationOnce(() => { throw new Error('Fixture storage failure'); });

    expect(commit).toThrow(/^SQLite metadata operation failed$/);
    expect(store.listPendingAuthAttempts()).toEqual([pending]);
    expect(store.recentAuthFailureAt(deviceId, targetIdentifier)).toBe(firstAt);
    expect(store.listAudit()).toEqual([]);
    save.mockRestore();

    expect(commit()).toMatchObject({ reason: 'circuit_breaker_tripped' });
    expect(store.listPendingAuthAttempts()).toEqual([]);
    expect(store.recentAuthFailureAt(deviceId, targetIdentifier)).toBeUndefined();
    expect(store.listAudit()).toHaveLength(1);
  });

  it('uses fixed errors for invalid SQL values and enforces metadata references', () => {
    expect(() => store.savePolicy(rule)).toThrow('SQLite metadata operation failed');
    store.saveDevice(device);
    expect(() => store.appendAudit({
      deviceId: device.deviceId,
      action: sample as AuditEntry['action'],
      outcome: 'failed',
    })).toThrow(/^SQLite metadata operation failed$/);
    expect(store.listAudit()).toEqual([]);
  });
});
