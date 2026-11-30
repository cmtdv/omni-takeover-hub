import {
  sessionControlTransitions,
  type DeviceDescriptor,
  type SessionControlState,
  type TakeoverLease,
} from '@omni-hub/shared-types';
import type { HubDatabase } from '../db/index.js';
import { TakeoverLeaseManager, type LeaseEndCause, type LeaseHolder } from './takeover-lease-manager.js';

type NonHumanState = Exclude<SessionControlState, 'HUMAN_TAKEOVER'>;
type LeaseReturnState = 'AGENT_ACTIVE' | 'NEED_HUMAN_TAKEOVER' | 'CIRCUIT_BROKEN';

interface Session {
  device: DeviceDescriptor;
  returnState?: LeaseReturnState;
  reconnectState?: 'NEED_HUMAN_TAKEOVER' | 'CIRCUIT_BROKEN';
  operationActive: boolean;
}

export class SessionRegistry {
  readonly #sessions = new Map<string, Session>();
  readonly #leases = new TakeoverLeaseManager((lease, cause) => {
    const session = this.#sessions.get(lease.deviceId);
    if (session?.returnState) {
      session.device.state = session.returnState;
      session.returnState = undefined;
    }
    this.onLeaseEnded?.(lease, cause);
  });

  constructor(
    private readonly store?: Pick<HubDatabase, 'listDevices' | 'saveDevice'>,
    private readonly onLeaseEnded?: (lease: TakeoverLease, cause: LeaseEndCause) => void,
  ) {
    for (const device of store?.listDevices() ?? []) {
      this.#sessions.set(device.deviceId, { device: { ...device, state: 'OFFLINE' }, operationActive: false });
    }
  }

  registerDevice(device: Omit<DeviceDescriptor, 'state'>): DeviceDescriptor {
    this.#leases.get(device.deviceId);
    const existing = this.#sessions.get(device.deviceId);
    const updated: DeviceDescriptor = {
      deviceId: device.deviceId,
      name: device.name,
      kind: device.kind,
      agentName: device.agentName,
      tags: Array.from(device.tags),
      state: existing?.device.state ?? 'OFFLINE',
      streamInfo: {
        width: device.streamInfo.width,
        height: device.streamInfo.height,
        fps: device.streamInfo.fps,
        transport: device.streamInfo.transport,
      },
      lastSeenAt: device.lastSeenAt,
    };
    const context = device.currentContext;
    if (context) {
      updated.currentContext = {
        targetIdentifier: context.targetIdentifier,
        title: context.title,
        detectedAuthFields: context.detectedAuthFields && Array.from(context.detectedAuthFields),
        maskedRegions: context.maskedRegions?.map(({ x, y, width, height }) => ({ x, y, width, height })),
      };
    }
    this.store?.saveDevice(updated);
    if (existing) {
      existing.device = updated;
    } else {
      this.#sessions.set(updated.deviceId, { device: updated, operationActive: false });
    }
    return structuredClone(updated);
  }

  getDevice(deviceId: string): DeviceDescriptor | null {
    this.#leases.get(deviceId);
    const session = this.#sessions.get(deviceId);
    return session ? structuredClone(session.device) : null;
  }

  listDevices(): DeviceDescriptor[] {
    return Array.from(this.#sessions.entries(), ([deviceId, session]) => {
      this.#leases.get(deviceId);
      return structuredClone(session.device);
    });
  }

  transitionState(deviceId: string, next: NonHumanState): boolean {
    this.#leases.get(deviceId);
    const session = this.#sessions.get(deviceId);
    if (!session) {
      return false;
    }
    const current = session.device.state;
    if (current === next) {
      return true;
    }
    const allowed: readonly NonHumanState[] = sessionControlTransitions[current].filter(
      (state): state is NonHumanState => state !== 'HUMAN_TAKEOVER',
    );
    if (!allowed.includes(next) || (current === 'HUMAN_TAKEOVER' && next !== 'OFFLINE')) {
      return false;
    }
    if (next === 'OFFLINE') {
      const previous = session.returnState ?? current;
      if (previous === 'NEED_HUMAN_TAKEOVER' || previous === 'CIRCUIT_BROKEN') {
        session.reconnectState = previous;
      }
      session.returnState = undefined;
      session.device.currentContext = undefined;
      session.device.state = 'OFFLINE';
      this.#leases.revoke(deviceId);
    }
    if (current === 'OFFLINE' && next === 'AGENT_ACTIVE' && session.reconnectState) {
      session.device.state = session.reconnectState;
    } else {
      session.device.state = next;
    }
    if (next !== 'OFFLINE') {
      session.reconnectState = undefined;
    }
    return true;
  }

  acquireTakeover(
    deviceId: string,
    operatorId: string,
    reason: TakeoverLease['reason'],
    ttlMs: number,
  ): TakeoverLease | null {
    this.#leases.get(deviceId);
    const session = this.#sessions.get(deviceId);
    if (!session || session.operationActive) {
      return null;
    }
    const state = session.device.state;
    if (state !== 'AGENT_ACTIVE' && state !== 'NEED_HUMAN_TAKEOVER' && state !== 'CIRCUIT_BROKEN') {
      return null;
    }
    const lease = this.#leases.acquire({ deviceId, operatorId, reason }, ttlMs);
    if (lease) {
      session.returnState = state;
      session.device.state = 'HUMAN_TAKEOVER';
    }
    return lease;
  }

  getTakeover(deviceId: string): TakeoverLease | null {
    return this.#leases.get(deviceId);
  }

  updateContext(deviceId: string, context?: DeviceDescriptor['currentContext']): void {
    const session = this.#sessions.get(deviceId);
    if (session) {
      session.device.currentContext = context && structuredClone(context);
    }
  }

  renewTakeover(holder: LeaseHolder, ttlMs: number): TakeoverLease | null {
    return this.#leases.renew(holder, ttlMs);
  }

  releaseTakeover(holder: LeaseHolder): boolean {
    return this.#leases.release(holder);
  }

  async runAgentCommand<T>(deviceId: string, command: () => Promise<T>): Promise<T> {
    return this.#runCommand(deviceId, 'AGENT_ACTIVE', command);
  }

  async runAutofill<T>(deviceId: string, command: () => Promise<T>): Promise<T> {
    return this.#runCommand(deviceId, 'AGENT_ACTIVE', async () => {
      this.transitionState(deviceId, 'AUTOFILL_IN_FLIGHT');
      try {
        return await command();
      } finally {
        if (this.#sessions.get(deviceId)?.device.state === 'AUTOFILL_IN_FLIGHT') {
          this.transitionState(deviceId, 'AGENT_ACTIVE');
        }
      }
    });
  }

  async runHumanCommand<T>(holder: LeaseHolder, command: () => Promise<T>): Promise<T> {
    if (!this.#leases.matches(holder)) {
      throw new Error('A valid takeover lease is required');
    }
    return this.#runCommand(holder.deviceId, 'HUMAN_TAKEOVER', command);
  }

  async #runCommand<T>(deviceId: string, requiredState: SessionControlState, command: () => Promise<T>): Promise<T> {
    this.#leases.get(deviceId);
    const session = this.#sessions.get(deviceId);
    if (!session || session.device.state !== requiredState || session.operationActive) {
      throw new Error('The device is unavailable for this command');
    }
    session.operationActive = true;
    try {
      return await command();
    } finally {
      session.operationActive = false;
    }
  }
}
