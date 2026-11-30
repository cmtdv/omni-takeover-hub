import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { identifier } from './wire.js';

export type Principal =
  | { role: 'operator'; operatorId: string }
  | { role: 'agent'; agentName: string }
  | { role: 'sidecar'; deviceId: string; agentName: string; name: string };

export interface HubAccessConfig {
  operators: Array<{ operatorId: string; token: string }>;
  agents: Array<{ agentName: string; token: string }>;
  sidecars: Array<{ deviceId: string; agentName: string; name: string; token: string }>;
}

type Operator = Extract<Principal, { role: 'operator' }>;
type AccessEntry = { tokenHash: Buffer; principal: Principal };
type Ticket = { operator: Operator; origin: string; expiresAt: number };

function digest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export class HubAccess {
  readonly #entries: AccessEntry[] = [];
  readonly #tickets = new Map<string, Ticket>();

  constructor(config: HubAccessConfig) {
    const identifiers = new Set<string>();
    const append = (token: string, principal: Principal, id: string) => {
      if (!/^[A-Za-z0-9_-]{32,256}$/.test(token) || !identifier.safeParse(id).success) {
        throw new Error('Invalid Hub access configuration');
      }
      const key = `${principal.role}:${id}`;
      const tokenHash = digest(token);
      if (identifiers.has(key) || this.#entries.some((entry) => timingSafeEqual(entry.tokenHash, tokenHash))) {
        throw new Error('Hub access tokens and identities must be unique');
      }
      identifiers.add(key);
      this.#entries.push({ tokenHash, principal });
    };
    for (const { operatorId, token } of config.operators) {
      append(token, { role: 'operator', operatorId }, operatorId);
    }
    for (const { agentName, token } of config.agents) {
      append(token, { role: 'agent', agentName }, agentName);
    }
    for (const { deviceId, agentName, name, token } of config.sidecars) {
      if (!identifier.safeParse(agentName).success || !name.trim() || name.length > 128) {
        throw new Error('Invalid Hub sidecar configuration');
      }
      append(token, { role: 'sidecar', deviceId, agentName, name }, deviceId);
    }
  }

  authenticate(header: string | undefined): Principal | null {
    const token = header?.match(/^Bearer ([A-Za-z0-9_-]{32,256})$/)?.[1];
    if (!token) {
      return null;
    }
    const hash = digest(token);
    let matched: Principal | null = null;
    for (const entry of this.#entries) {
      if (timingSafeEqual(entry.tokenHash, hash)) {
        matched = entry.principal;
      }
    }
    return matched;
  }

  issueConsoleTicket(operator: Operator, origin: string): string | null {
    const now = Date.now();
    for (const [key, ticket] of this.#tickets) {
      if (ticket.expiresAt <= now) {
        this.#tickets.delete(key);
      }
    }
    if (this.#tickets.size >= 256) {
      return null;
    }
    const token = randomBytes(32).toString('base64url');
    this.#tickets.set(digest(token).toString('hex'), { operator, origin, expiresAt: now + 15_000 });
    return token;
  }

  consumeConsoleTicket(protocols: string | undefined, origin: string): Operator | null {
    const token = protocols?.split(',').map((value) => value.trim())
      .find((value) => /^ticket\.[A-Za-z0-9_-]{43}$/.test(value))?.slice(7);
    if (!token) {
      return null;
    }
    const key = digest(token).toString('hex');
    const ticket = this.#tickets.get(key);
    if (!ticket || ticket.origin !== origin || ticket.expiresAt <= Date.now()) {
      return null;
    }
    this.#tickets.delete(key);
    return ticket.operator;
  }
}
