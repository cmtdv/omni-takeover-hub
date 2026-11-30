import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceDescriptor } from '@omni-hub/shared-types';
import { SessionRegistry } from '../src/sessions/session-registry.js';

const device: Omit<DeviceDescriptor, 'state'> = {
  deviceId: 'browser-1',
  name: 'Browser 1',
  kind: 'cloud-browser',
  tags: [],
  streamInfo: { width: 1280, height: 720, fps: 1, transport: 'cdp-screencast' },
  lastSeenAt: '2026-01-01T00:00:00.000Z',
};

describe('SessionRegistry', () => {
  let registry: SessionRegistry;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(device.lastSeenAt));
    registry = new SessionRegistry();
    registry.registerDevice(device);
    registry.transitionState(device.deviceId, 'AGENT_ACTIVE');
  });

  afterEach(() => vi.useRealTimers());

  it('grants one of several concurrent requests and isolates leases per device', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => Promise.resolve().then(() =>
        registry.acquireTakeover(device.deviceId, `operator-${index}`, 'manual', 1_000))),
    );
    const granted = results.filter((lease) => lease !== null);
    expect(granted).toHaveLength(1);
    expect(registry.getTakeover(device.deviceId)).toEqual(granted[0]);
    expect(registry.getDevice(device.deviceId)?.state).toBe('HUMAN_TAKEOVER');

    registry.registerDevice({ ...device, deviceId: 'browser-2' });
    registry.transitionState('browser-2', 'AGENT_ACTIVE');
    expect(registry.acquireTakeover('browser-2', 'operator-2', 'manual', 1_000)).not.toBeNull();
  });

  it('automatically expires a lease and restores the waiting state', () => {
    registry.transitionState(device.deviceId, 'NEED_HUMAN_TAKEOVER');
    const original = registry.acquireTakeover(device.deviceId, 'operator', 'auth_prompt', 1_000)!;
    vi.advanceTimersByTime(1_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(registry.getTakeover(device.deviceId)).toBeNull();
    expect(registry.getDevice(device.deviceId)?.state).toBe('NEED_HUMAN_TAKEOVER');
    const replacement = registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000);
    expect(replacement?.leaseId).not.toBe(original.leaseId);
    expect(registry.releaseTakeover(original)).toBe(false);
    expect(registry.getTakeover(device.deviceId)).toEqual(replacement);
  });

  it('requires the holder for renew and release and preserves a circuit break', () => {
    registry.transitionState(device.deviceId, 'CIRCUIT_BROKEN');
    const lease = registry.acquireTakeover(device.deviceId, 'operator', 'circuit_breaker', 1_000)!;
    const otherOperator = { ...lease, operatorId: 'other' };
    expect(registry.renewTakeover(otherOperator, 2_000)).toBeNull();
    expect(registry.releaseTakeover(otherOperator)).toBe(false);
    vi.advanceTimersByTime(500);
    expect(registry.renewTakeover(lease, 2_000)?.expiresAt).toBe('2026-01-01T00:00:02.500Z');
    vi.advanceTimersByTime(500);
    expect(registry.getTakeover(device.deviceId)?.leaseId).toBe(lease.leaseId);
    expect(registry.transitionState(device.deviceId, 'AGENT_ACTIVE')).toBe(false);
    expect(registry.releaseTakeover(lease)).toBe(true);
    expect(registry.getDevice(device.deviceId)?.state).toBe('CIRCUIT_BROKEN');
  });

  it('rejects invalid durations and expires overdue leases even before the timer runs', () => {
    expect(() => registry.acquireTakeover(device.deviceId, 'operator', 'manual', Infinity)).toThrow(RangeError);
    const lease = registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000)!;
    vi.setSystemTime(new Date(lease.expiresAt));
    expect(registry.renewTakeover(lease, 1_000)).toBeNull();
    expect(registry.getDevice(device.deviceId)?.state).toBe('AGENT_ACTIVE');
  });

  it('revokes a lease on disconnect and preserves the circuit break across reconnect', () => {
    registry.transitionState(device.deviceId, 'CIRCUIT_BROKEN');
    const lease = registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000)!;
    expect(registry.transitionState(device.deviceId, 'OFFLINE')).toBe(true);
    expect(registry.getDevice(device.deviceId)?.state).toBe('OFFLINE');
    expect(registry.releaseTakeover(lease)).toBe(false);
    expect(registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000)).toBeNull();
    registry.transitionState(device.deviceId, 'AGENT_ACTIVE');
    expect(registry.getDevice(device.deviceId)?.state).toBe('CIRCUIT_BROKEN');
  });

  it('does not overlap automation with a human command, even if the lease expires during it', async () => {
    const agent = Promise.withResolvers<string>();
    const automation = registry.runAgentCommand(device.deviceId, () => agent.promise);
    expect(registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000)).toBeNull();
    agent.resolve('automated');
    await expect(automation).resolves.toBe('automated');

    const lease = registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000)!;
    const human = Promise.withResolvers<string>();
    const manual = registry.runHumanCommand(lease, () => human.promise);
    const command = vi.fn(async () => 'done');
    await expect(registry.runAgentCommand(device.deviceId, command)).rejects.toThrow('unavailable');
    vi.advanceTimersByTime(1_000);
    await expect(registry.runAgentCommand(device.deviceId, command)).rejects.toThrow('unavailable');
    await expect(registry.runHumanCommand(lease, command)).rejects.toThrow('valid takeover lease');
    expect(command).not.toHaveBeenCalled();
    human.resolve('manual');
    await expect(manual).resolves.toBe('manual');
    await expect(registry.runAgentCommand(device.deviceId, command)).resolves.toBe('done');
  });

  it('blocks commands during autofill and respects a change to intervention state', async () => {
    const autofill = Promise.withResolvers<void>();
    const pending = registry.runAutofill(device.deviceId, () => autofill.promise);
    expect(registry.getDevice(device.deviceId)?.state).toBe('AUTOFILL_IN_FLIGHT');
    expect(registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000)).toBeNull();
    registry.transitionState(device.deviceId, 'NEED_HUMAN_TAKEOVER');
    expect(registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000)).toBeNull();
    autofill.resolve();
    await pending;
    expect(registry.getDevice(device.deviceId)?.state).toBe('NEED_HUMAN_TAKEOVER');
    expect(registry.acquireTakeover(device.deviceId, 'operator', 'manual', 1_000)).not.toBeNull();
  });
});
