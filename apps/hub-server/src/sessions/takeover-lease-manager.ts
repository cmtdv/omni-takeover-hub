import { randomUUID } from 'node:crypto';
import type { TakeoverLease } from '@omni-hub/shared-types';

export type LeaseHolder = Pick<TakeoverLease, 'deviceId' | 'leaseId' | 'operatorId'>;

type LeaseRequest = Pick<TakeoverLease, 'deviceId' | 'operatorId' | 'reason'>;
export type LeaseEndCause = 'expired' | 'released' | 'revoked';

interface ActiveLease {
  lease: TakeoverLease;
  expiresAtMs: number;
  timer: ReturnType<typeof setTimeout>;
}

export class TakeoverLeaseManager {
  readonly #leases = new Map<string, ActiveLease>();

  constructor(private readonly onEnded: (lease: TakeoverLease, cause: LeaseEndCause) => void = () => {}) {}

  acquire(request: LeaseRequest, ttlMs: number): TakeoverLease | null {
    this.#validateTtl(ttlMs);
    if (!request.operatorId.trim()) {
      throw new TypeError('An operator ID is required');
    }
    if (this.get(request.deviceId)) {
      return null;
    }

    const now = Date.now();
    const lease: TakeoverLease = {
      leaseId: randomUUID(),
      deviceId: request.deviceId,
      operatorId: request.operatorId,
      reason: request.reason,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    this.#schedule(lease, now + ttlMs);
    return { ...lease };
  }

  get(deviceId: string): TakeoverLease | null {
    const active = this.#leases.get(deviceId);
    if (!active) {
      return null;
    }
    if (active.expiresAtMs <= Date.now()) {
      this.#end(deviceId, 'expired');
      return null;
    }
    return { ...active.lease };
  }

  matches(holder: LeaseHolder): boolean {
    return this.#getHeldLease(holder) !== null;
  }

  renew(holder: LeaseHolder, ttlMs: number): TakeoverLease | null {
    this.#validateTtl(ttlMs);
    const active = this.#getHeldLease(holder);
    if (!active) {
      return null;
    }
    const expiresAtMs = Math.max(active.expiresAtMs, Date.now() + ttlMs);
    clearTimeout(active.timer);
    const lease = { ...active.lease, expiresAt: new Date(expiresAtMs).toISOString() };
    this.#schedule(lease, expiresAtMs);
    return { ...lease };
  }

  release(holder: LeaseHolder): boolean {
    return this.matches(holder) && this.#end(holder.deviceId, 'released');
  }

  revoke(deviceId: string): boolean {
    return this.#end(deviceId, 'revoked');
  }

  #end(deviceId: string, cause: LeaseEndCause): boolean {
    const active = this.#leases.get(deviceId);
    if (!active) {
      return false;
    }
    clearTimeout(active.timer);
    this.#leases.delete(deviceId);
    this.onEnded({ ...active.lease }, cause);
    return true;
  }

  #validateTtl(ttlMs: number): void {
    if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_147_483_647) {
      throw new RangeError('Invalid takeover lease duration');
    }
  }

  #getHeldLease(holder: LeaseHolder): ActiveLease | null {
    const lease = this.get(holder.deviceId);
    if (!lease || lease.leaseId !== holder.leaseId || lease.operatorId !== holder.operatorId) {
      return null;
    }
    return this.#leases.get(holder.deviceId) ?? null;
  }

  #schedule(lease: TakeoverLease, expiresAtMs: number): void {
    const timer = setTimeout(() => {
      if (this.#leases.get(lease.deviceId)?.timer !== timer) {
        return;
      }
      if (Date.now() < expiresAtMs) {
        this.#schedule(lease, expiresAtMs);
        return;
      }
      this.#end(lease.deviceId, 'expired');
    }, Math.min(2_147_483_647, Math.max(0, expiresAtMs - Date.now())));
    timer.unref();
    this.#leases.set(lease.deviceId, { lease, expiresAtMs, timer });
  }
}
