import { DatabaseSync } from 'node:sqlite';
import type {
  AuditEntry,
  AuditRecord,
  AutofillPolicyRule,
  CredentialMetadata,
  DeviceDescriptor,
  InterventionEvent,
} from '@omni-hub/shared-types';
import { schema } from './schema.js';
import type { CircuitOutcome } from '../policy/circuit-breaker.js';

export type { AuditEntry, AuditRecord } from '@omni-hub/shared-types';

export interface PendingAuthAttempt {
  deviceId: string;
  targetIdentifier: string;
  startedAt: number;
  limit: number;
}

const interventionMessages: Record<InterventionEvent['reason'], string> = {
  unknown_credential: 'No matching credential is available.',
  circuit_breaker_tripped: 'Automatic retries have been suspended.',
  captcha_detected: 'A CAPTCHA requires operator attention.',
  agent_requested: 'The agent requested operator attention.',
};

function encodeStrings(values: string[]): string {
  if (!Array.isArray(values)) {
    throw new TypeError('Expected a list of metadata strings');
  }
  const strings = Array.from(values);
  if (strings.some((value) => typeof value !== 'string')) {
    throw new TypeError('Expected a list of metadata strings');
  }
  return JSON.stringify(strings);
}

function suppressSqlDetails<T>(operation: () => T): T {
  try {
    return operation();
  } catch {
    throw new Error('SQLite metadata operation failed');
  }
}

export class HubDatabase {
  readonly #database: DatabaseSync;

  constructor(filePath: string) {
    this.#database = suppressSqlDetails(() => {
      const database = new DatabaseSync(filePath);
      try {
        database.exec('BEGIN');
        database.exec(schema);
        database.exec('COMMIT');
        return database;
      } catch (error) {
        database.close();
        throw error;
      }
    });
  }

  close(): void {
    this.#database.close();
  }

  saveDevice(device: DeviceDescriptor): void {
    suppressSqlDetails(() => this.#database.prepare(`
      INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET name = excluded.name, kind = excluded.kind,
        agent_name = excluded.agent_name, tags_json = excluded.tags_json,
        stream_width = excluded.stream_width, stream_height = excluded.stream_height,
        stream_fps = excluded.stream_fps, stream_transport = excluded.stream_transport,
        last_seen_at = excluded.last_seen_at
    `).run(device.deviceId, device.name, device.kind, device.agentName ?? null,
      encodeStrings(device.tags), device.streamInfo.width, device.streamInfo.height,
      device.streamInfo.fps, device.streamInfo.transport, device.lastSeenAt));
  }

  listDevices(): DeviceDescriptor[] {
    return suppressSqlDetails(() => this.#database.prepare(`
      SELECT * FROM devices ORDER BY device_id
    `).all().map((row) => ({
      deviceId: row.device_id as string,
      name: row.name as string,
      kind: row.kind as DeviceDescriptor['kind'],
      agentName: (row.agent_name as string | null) ?? undefined,
      tags: JSON.parse(row.tags_json as string) as string[],
      state: 'OFFLINE',
      streamInfo: {
        width: row.stream_width as number,
        height: row.stream_height as number,
        fps: row.stream_fps as number,
        transport: row.stream_transport as DeviceDescriptor['streamInfo']['transport'],
      },
      lastSeenAt: row.last_seen_at as string,
    })));
  }

  saveCredentialMetadata(metadata: CredentialMetadata): void {
    suppressSqlDetails(() => this.#database.prepare(`
      INSERT INTO credential_metadata VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(credential_id) DO UPDATE SET source = excluded.source, label = excluded.label,
        allowed_origins_json = excluded.allowed_origins_json, allowed_app_ids_json = excluded.allowed_app_ids_json,
        username_hint = excluded.username_hint, has_totp = excluded.has_totp, updated_at = excluded.updated_at
    `).run(metadata.credentialId, metadata.source, metadata.label, encodeStrings(metadata.allowedOrigins),
      encodeStrings(metadata.allowedAppIds), metadata.usernameHint, Number(metadata.hasTotp), metadata.updatedAt));
  }

  listCredentialMetadata(): CredentialMetadata[] {
    return suppressSqlDetails(() => this.#database.prepare(`
      SELECT * FROM credential_metadata ORDER BY credential_id
    `).all().map((row) => ({
      credentialId: row.credential_id as string,
      source: row.source as CredentialMetadata['source'],
      label: row.label as string,
      allowedOrigins: JSON.parse(row.allowed_origins_json as string) as string[],
      allowedAppIds: JSON.parse(row.allowed_app_ids_json as string) as string[],
      usernameHint: row.username_hint as string,
      hasTotp: row.has_totp === 1,
      updatedAt: row.updated_at as string,
    })));
  }

  savePolicy(rule: AutofillPolicyRule): void {
    suppressSqlDetails(() => this.#database.prepare(`
      INSERT INTO autofill_policies VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET enabled = excluded.enabled, agent_pattern = excluded.agent_pattern,
        device_pattern = excluded.device_pattern, target_identifier = excluded.target_identifier,
        credential_id = excluded.credential_id, auto_submit = excluded.auto_submit,
        max_consecutive_failures = excluded.max_consecutive_failures
    `).run(rule.ruleId, Number(rule.enabled), rule.agentPattern, rule.devicePattern, rule.targetIdentifier,
      rule.credentialId, Number(rule.autoSubmit), rule.maxConsecutiveFailures));
  }

  listPolicies(): AutofillPolicyRule[] {
    return suppressSqlDetails(() => this.#database.prepare(`
      SELECT * FROM autofill_policies ORDER BY rule_id
    `).all().map((row) => ({
      ruleId: row.rule_id as string,
      enabled: row.enabled === 1,
      agentPattern: row.agent_pattern as string,
      devicePattern: row.device_pattern as string,
      targetIdentifier: row.target_identifier as string,
      credentialId: row.credential_id as string,
      autoSubmit: row.auto_submit === 1,
      maxConsecutiveFailures: row.max_consecutive_failures as number,
    })));
  }

  deletePolicy(ruleId: string): boolean {
    return suppressSqlDetails(() => this.#database.prepare(`
      DELETE FROM autofill_policies WHERE rule_id = ?
    `).run(ruleId).changes > 0);
  }

  recentAuthFailureAt(deviceId: string, target: string): number | undefined {
    return suppressSqlDetails(() => this.#database.prepare(`
      SELECT failed_at_ms FROM recent_auth_failures WHERE device_id = ? AND target_identifier = ?
    `).get(deviceId, target)?.failed_at_ms as number | undefined);
  }

  beginAuthAttempt(attempt: PendingAuthAttempt): void {
    suppressSqlDetails(() => this.#database.prepare(`
      INSERT INTO pending_auth_attempts (device_id, target_identifier, started_at_ms, failure_limit) VALUES (?, ?, ?, ?)
    `).run(attempt.deviceId, attempt.targetIdentifier, attempt.startedAt, attempt.limit));
  }

  listPendingAuthAttempts(deviceId?: string): PendingAuthAttempt[] {
    return suppressSqlDetails(() => this.#database.prepare(`
      SELECT * FROM pending_auth_attempts WHERE (? IS NULL OR device_id = ?) ORDER BY device_id
    `).all(deviceId ?? null, deviceId ?? null).map((row) => ({
      deviceId: row.device_id as string,
      targetIdentifier: row.target_identifier as string,
      startedAt: row.started_at_ms as number,
      limit: row.failure_limit as number,
    })));
  }

  commitAuthOutcome(deviceId: string, target: string, outcome: CircuitOutcome, startedAt?: number): boolean {
    return suppressSqlDetails(() => {
      this.#database.exec('BEGIN IMMEDIATE');
      try {
        if (startedAt !== undefined) {
          const pending = this.#database.prepare(`
            DELETE FROM pending_auth_attempts WHERE device_id = ? AND target_identifier = ? AND started_at_ms = ?
          `).run(deviceId, target, startedAt);
          if (pending.changes !== 1) throw new Error('Authentication attempt was already settled');
          this.appendAudit({ deviceId, action: 'autofill', outcome: outcome.kind === 'left_login' ? 'succeeded' : 'failed' });
        }
        const change = outcome.kind === 'still_in_login'
          ? this.#database.prepare(`
            INSERT INTO recent_auth_failures (device_id, target_identifier, failed_at_ms) VALUES (?, ?, ?)
            ON CONFLICT (device_id, target_identifier) DO UPDATE SET failed_at_ms = excluded.failed_at_ms
          `).run(deviceId, target, outcome.failedAt)
          : this.#database.prepare(`
            DELETE FROM recent_auth_failures WHERE device_id = ? AND target_identifier = ?
          `).run(deviceId, target);
        if (outcome.kind === 'tripped') this.saveIntervention(outcome.event);
        this.#database.exec('COMMIT');
        return change.changes > 0;
      } catch (error) {
        this.#database.exec('ROLLBACK');
        throw error;
      }
    });
  }

  saveIntervention(event: Omit<InterventionEvent, 'message'>): void {
    suppressSqlDetails(() => this.#database.prepare(`
      INSERT INTO intervention_events VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO UPDATE SET resolved_at = excluded.resolved_at
        WHERE intervention_events.device_id = excluded.device_id
    `).run(event.eventId, event.deviceId, event.severity, event.reason, event.targetIdentifier,
      event.createdAt, event.resolvedAt ?? null));
  }

  listInterventions(): InterventionEvent[] {
    return suppressSqlDetails(() => this.#database.prepare(`
      SELECT * FROM intervention_events ORDER BY created_at, event_id
    `).all().map((row) => {
      const reason = row.reason as InterventionEvent['reason'];
      return {
        eventId: row.event_id as string,
        deviceId: row.device_id as string,
        severity: row.severity as InterventionEvent['severity'],
        reason,
        targetIdentifier: row.target_identifier as string,
        message: interventionMessages[reason],
        createdAt: row.created_at as string,
        resolvedAt: (row.resolved_at as string | null) ?? undefined,
      };
    }));
  }

  appendAudit(entry: AuditEntry): void {
    suppressSqlDetails(() => this.#database.prepare(`
      INSERT INTO audit_logs (device_id, action, outcome, created_at) VALUES (?, ?, ?, ?)
    `).run(entry.deviceId, entry.action, entry.outcome, new Date().toISOString()));
  }

  listAudit(): AuditRecord[] {
    return suppressSqlDetails(() => this.#database.prepare(`
      SELECT * FROM audit_logs ORDER BY audit_id DESC
    `).all().map((row) => ({
      auditId: row.audit_id as number,
      deviceId: row.device_id as string,
      action: row.action as AuditEntry['action'],
      outcome: row.outcome as AuditEntry['outcome'],
      createdAt: row.created_at as string,
    })));
  }
}
