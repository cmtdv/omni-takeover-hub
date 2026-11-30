import { randomUUID } from 'node:crypto';
import type { CircuitBreakerStatus, InterventionEvent } from '@omni-hub/shared-types';

const windowMs = 10 * 60 * 1_000;
const maximumFailures = 2;
const trippedMessage = 'Automatic retries have been suspended.';

interface BreakerEntry {
  failures: number[];
  tripped: boolean;
}

export type CircuitOutcome =
  | { kind: 'left_login' }
  | { kind: 'still_in_login'; failedAt: number }
  | { kind: 'tripped'; event: InterventionEvent };

interface CircuitFailureStore {
  recentAuthFailureAt(deviceId: string, target: string): number | undefined;
  commitAuthOutcome(deviceId: string, target: string, outcome: CircuitOutcome, startedAt?: number): boolean;
}

export class CircuitBreaker {
  readonly #entries = new Map<string, Map<string, BreakerEntry>>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly store?: CircuitFailureStore,
  ) {}

  status(deviceId: string, target: string): CircuitBreakerStatus {
    const entry = this.#entry(deviceId, target);
    const status: CircuitBreakerStatus = {
      key: `${deviceId}::${target}`,
      consecutiveFailures: 0,
      tripped: entry?.tripped ?? false,
    };
    if (entry) {
      const now = this.now();
      const failures = entry.tripped ? entry.failures : entry.failures.filter((time) => time >= now - windowMs);
      if (!failures.length) {
        if (!this.store) this.#forget(deviceId, target);
        return status;
      }
      status.consecutiveFailures = failures.length;
      status.lastAttemptAt = new Date(failures[failures.length - 1]).toISOString();
    }
    if (status.tripped) {
      status.trippedReason = trippedMessage;
    }
    return status;
  }

  recordOutcome(
    deviceId: string,
    target: string,
    outcome: 'left_login' | 'still_in_login',
    configuredLimit = maximumFailures,
    startedAt?: number,
  ): InterventionEvent | null {
    let targets = this.#entries.get(deviceId);
    const existing = this.#entry(deviceId, target);
    if (existing?.tripped) {
      return null;
    }
    if (outcome === 'left_login') {
      this.store?.commitAuthOutcome(deviceId, target, { kind: outcome }, startedAt);
      this.#forget(deviceId, target);
      return null;
    }

    const now = this.now();
    const failedAt = startedAt ?? now;
    const failures = existing?.failures.filter((time) => time >= failedAt - windowMs) ?? [];
    failures.push(failedAt);
    const limit = Number.isInteger(configuredLimit) && configuredLimit > 0
      ? Math.min(maximumFailures, configuredLimit)
      : maximumFailures;
    const tripped = failures.length >= limit;
    const event: InterventionEvent | null = tripped ? {
      eventId: randomUUID(),
      deviceId,
      severity: 'critical',
      reason: 'circuit_breaker_tripped',
      targetIdentifier: target,
      message: trippedMessage,
      createdAt: new Date(now).toISOString(),
    } : null;
    this.store?.commitAuthOutcome(deviceId, target, event ? { kind: 'tripped', event } : { kind: outcome, failedAt }, startedAt);
    if (this.store && !event) return null;
    if (!targets) {
      targets = new Map();
      this.#entries.set(deviceId, targets);
    }
    targets.set(target, { failures, tripped });
    return event;
  }

  reset(deviceId: string, target: string): boolean {
    const cleared = this.store?.commitAuthOutcome(deviceId, target, { kind: 'left_login' }) ?? false;
    return this.#forget(deviceId, target) || cleared;
  }

  #forget(deviceId: string, target: string): boolean {
    const targets = this.#entries.get(deviceId);
    if (!targets?.delete(target)) {
      return false;
    }
    if (!targets.size) {
      this.#entries.delete(deviceId);
    }
    return true;
  }

  restoreTrip(deviceId: string, target: string, timestamp: number): void {
    const targets = this.#entries.get(deviceId) ?? new Map();
    this.#entries.set(deviceId, targets);
    targets.set(target, { failures: [timestamp, timestamp], tripped: true });
  }

  #entry(deviceId: string, target: string): BreakerEntry | undefined {
    const entry = this.#entries.get(deviceId)?.get(target);
    if (entry) return entry;
    const timestamp = this.store?.recentAuthFailureAt(deviceId, target);
    return timestamp === undefined ? undefined : { failures: [timestamp], tripped: false };
  }
}
