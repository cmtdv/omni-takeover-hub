import { createPublicKey, randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import type {
  BrowserSecretFields, ConsoleToHubMessage, CredentialMetadata, HubToConsoleMessage, HubToSidecarMessage,
  InterventionEvent, SidecarToHubMessage, TakeoverLease, VaultSecretPayload, VerifiedAuthTarget,
} from '@omni-hub/shared-types';
import { sealBrowserSecret } from '@omni-hub/cdp-sidecar/secret-envelope';
import type { HubDatabase } from '../db/index.js';
import { AutofillPolicyEngine } from '../policy/autofill-policy-engine.js';
import { SessionRegistry } from '../sessions/session-registry.js';
import type { LeaseEndCause, LeaseHolder } from '../sessions/takeover-lease-manager.js';
import type { Principal } from './access.js';
import { consoleWire, decodeWire, sidecarWire } from './wire.js';

type Sidecar = Extract<Principal, { role: 'sidecar' }>;
type Form = Extract<SidecarToHubMessage, { type: 'LOGIN_FORM_DETECTED' }>;
type Outcome = 'left_login' | 'still_in_login' | 'disconnected';

export interface HubCredentialSource {
  resolve(metadata: CredentialMetadata, target: VerifiedAuthTarget, includeTotp: boolean): Promise<VaultSecretPayload | null>;
  addOnePassword?(credentialId: string, target: VerifiedAuthTarget): Promise<CredentialMetadata | null>;
  chooseAppleImport?(): Promise<number | null>;
  importAppleClipboard?(input: { url: string; username: string; label?: string }): Promise<void>;
}

interface Attempt {
  requestId: string;
  form: Form;
  acknowledged: boolean;
  observed?: Exclude<Outcome, 'disconnected'>;
  finish(outcome: Outcome): void;
}

interface Peer {
  socket: WebSocket;
  principal: Sidecar;
  spki: string;
  form?: Form;
  processedToken?: string;
  attempt?: Attempt;
  starting: boolean;
  pauseAck?: string;
  maskedUntil: number;
  inputQueue: Promise<void>;
  queuedInput: number;
}

interface Waiter {
  finish(resumed: boolean): void;
}

const maskMs = 2_000;

export class HubControl {
  readonly sessions: SessionRegistry;
  readonly #policy: AutofillPolicyEngine;
  readonly #peers = new Map<string, Peer>();
  readonly #consoles = new Map<WebSocket, string>();
  readonly #waiters = new Map<string, Set<Waiter>>();

  constructor(readonly db: HubDatabase, readonly credentials: HubCredentialSource) {
    this.sessions = new SessionRegistry(db, (lease, cause) => this.#leaseEnded(lease, cause));
    this.#policy = new AutofillPolicyEngine(() => db.listPolicies());
    for (const event of db.listInterventions()) {
      if (event.reason === 'circuit_breaker_tripped' && !event.resolvedAt) {
        this.#policy.circuitBreaker.restoreTrip(event.deviceId, event.targetIdentifier, Date.parse(event.createdAt));
      }
    }
  }

  acceptSidecar(socket: WebSocket, principal: Sidecar): void {
    let peer: Peer | undefined;
    const registration = setTimeout(() => socket.close(1008), 5_000);
    registration.unref();
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(registration);
      if (peer && this.#peers.get(principal.deviceId) === peer) {
        this.#peers.delete(principal.deviceId);
        peer.attempt?.finish('disconnected');
        this.sessions.transitionState(principal.deviceId, 'OFFLINE');
        this.#finishWaiters(principal.deviceId, false);
        this.#emitDevice(principal.deviceId);
      }
    });
    socket.on('message', (raw, binary) => {
      try {
        const message = binary ? null : decodeWire(sidecarWire, raw.toString());
        if (!message || message.deviceId !== principal.deviceId) {
          socket.close(1008);
          return;
        }
        if (!peer) {
          if (message.type !== 'SIDECAR_REGISTER' || !validSpki(message.publicKeySpkiBase64) ||
              message.agentName !== principal.agentName || this.#peers.has(principal.deviceId)) {
            socket.close(1008);
            return;
          }
          clearTimeout(registration);
          peer = {
            socket, principal, spki: message.publicKeySpkiBase64, starting: false, maskedUntil: 0,
            inputQueue: Promise.resolve(), queuedInput: 0,
          };
          this.#register(peer, message.viewport);
          this.#peers.set(principal.deviceId, peer);
          this.#applySessionState(peer);
          return;
        }
        if (message.type === 'SIDECAR_REGISTER') {
          socket.close(1008);
          return;
        }
        this.#handleSidecar(peer, message);
      } catch {
        socket.close(1011);
      }
    });
  }

  acceptConsole(socket: WebSocket, operatorId: string): void {
    this.#consoles.set(socket, operatorId);
    socket.on('error', () => {});
    socket.on('close', () => this.#consoles.delete(socket));
    socket.on('message', (raw, binary) => {
      if (binary || raw.toString().length > 4_096) {
        socket.close(1008);
        return;
      }
      const message = decodeWire(consoleWire, raw.toString());
      if (message) {
        this.#forwardInput(operatorId, message);
      }
    });
    this.#send(socket, { type: 'DEVICES_SNAPSHOT', devices: this.sessions.listDevices() });
    for (const peer of this.#peers.values()) {
      const lease = this.sessions.getTakeover(peer.principal.deviceId);
      if (lease?.operatorId === operatorId && lease.leaseId === peer.pauseAck) {
        this.#send(socket, { type: 'LEASE_READY', lease });
      }
    }
  }

  acquire(deviceId: string, operatorId: string, reason: TakeoverLease['reason'], ttlMs: number): TakeoverLease | null {
    const peer = this.#peers.get(deviceId);
    if (!peer || peer.socket.readyState !== 1) {
      return null;
    }
    const lease = this.sessions.acquireTakeover(deviceId, operatorId, reason, ttlMs);
    if (lease) {
      this.#send(peer.socket, { type: 'SET_AGENT_PAUSE', paused: true, leaseId: lease.leaseId, expiresAt: lease.expiresAt });
      this.#send(peer.socket, { type: 'SET_STREAM_PROFILE', fps: 30, quality: 75 });
      this.#audit(deviceId, 'takeover_acquire', 'succeeded');
      this.#emitDevice(deviceId);
    }
    return lease;
  }

  renew(holder: LeaseHolder, ttlMs: number): TakeoverLease | null {
    const peer = this.#peers.get(holder.deviceId);
    if (!peer || peer.socket.readyState !== 1) {
      return null;
    }
    const lease = this.sessions.renewTakeover(holder, ttlMs);
    if (lease) {
      this.#send(peer.socket, { type: 'SET_AGENT_PAUSE', paused: true, leaseId: lease.leaseId, expiresAt: lease.expiresAt });
    }
    return lease;
  }

  release(holder: LeaseHolder, resumeAgent: boolean): boolean {
    const peer = this.#peers.get(holder.deviceId);
    if (resumeAgent && peer?.pauseAck !== holder.leaseId) {
      return false;
    }
    if (!this.sessions.releaseTakeover(holder)) {
      return false;
    }
    if (resumeAgent && this.sessions.getDevice(holder.deviceId)?.state === 'NEED_HUMAN_TAKEOVER') {
      this.sessions.transitionState(holder.deviceId, 'AGENT_ACTIVE');
    }
    if (peer) {
      this.#applySessionState(peer, holder.leaseId);
    }
    if (resumeAgent && this.sessions.getDevice(holder.deviceId)?.state === 'AGENT_ACTIVE') {
      this.#resolveEvents(holder.deviceId, (event) => event.reason !== 'circuit_breaker_tripped');
      this.#finishWaiters(holder.deviceId, true);
    }
    return true;
  }

  resetCircuit(deviceId: string, target: string): boolean {
    if (this.sessions.getDevice(deviceId)?.state === 'HUMAN_TAKEOVER' ||
        !this.#policy.circuitBreaker.status(deviceId, target).tripped) {
      return false;
    }
    this.#resolveEvents(deviceId, (event) => event.reason === 'circuit_breaker_tripped' && event.targetIdentifier === target);
    this.#policy.circuitBreaker.reset(deviceId, target);
    if (!this.#hasTrip(deviceId) && this.sessions.getDevice(deviceId)?.state === 'CIRCUIT_BROKEN') {
      this.sessions.transitionState(deviceId, 'NEED_HUMAN_TAKEOVER');
      const peer = this.#peers.get(deviceId);
      if (peer) {
        this.#applySessionState(peer);
      }
    }
    return true;
  }

  requestHuman(deviceId: string, agentName: string, target: string, signal?: AbortSignal): Promise<boolean> {
    const peer = this.#peers.get(deviceId);
    if (!peer || peer.principal.agentName !== agentName ||
        this.sessions.getDevice(deviceId)?.currentContext?.targetIdentifier !== target || signal?.aborted) {
      return Promise.resolve(false);
    }
    if (this.sessions.getDevice(deviceId)?.state === 'AGENT_ACTIVE') {
      this.#escalate(peer, target, 'agent_requested');
    } else if (this.sessions.getDevice(deviceId)?.state === 'AUTOFILL_IN_FLIGHT') {
      return Promise.resolve(false);
    }
    const set = this.#waiters.get(deviceId) ?? new Set<Waiter>();
    if (set.size >= 10) {
      return Promise.resolve(false);
    }
    this.#waiters.set(deviceId, set);
    return new Promise((resolve) => {
      const finish = (resumed: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        set.delete(waiter);
        if (!set.size) {
          this.#waiters.delete(deviceId);
        }
        resolve(resumed);
      };
      const aborted = () => finish(false);
      const timer = setTimeout(aborted, 60 * 60 * 1_000);
      timer.unref();
      const waiter = { finish };
      set.add(waiter);
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }

  requestAutofill(deviceId: string): boolean {
    const peer = this.#peers.get(deviceId);
    if (!peer?.form || peer.starting || this.sessions.getDevice(deviceId)?.state !== 'AGENT_ACTIVE' ||
        peer.processedToken === peer.form.formToken) {
      return false;
    }
    this.#maybeAutofill(peer);
    return true;
  }

  async requestOperatorAutofill(holder: LeaseHolder): Promise<boolean> {
    const peer = this.#peers.get(holder.deviceId);
    if (!peer?.form || peer.pauseAck !== holder.leaseId || peer.attempt) {
      return false;
    }
    try {
      return await this.sessions.runHumanCommand(holder, async () => {
        const { form } = peer;
        if (!form) return false;
        const target = { kind: 'web', origin: form.verifiedTopLevelOrigin } as const;
        const findPolicy = () => this.#policy.evaluate({
          deviceId: holder.deviceId, agentName: peer.principal.agentName, verifiedTarget: target,
        });
        const policy = findPolicy();
        if (policy.status !== 'allowed') return false;
        const metadata = this.db.listCredentialMetadata().find((item) =>
          item.credentialId === policy.rule.credentialId && item.allowedOrigins.includes(target.origin));
        if (!metadata) return false;
        const kinds = new Set(form.fields.map((field) => field.kind));
        const payload = await this.credentials.resolve(metadata, target, kinds.has('totp'));
        const current = findPolicy();
        const lease = this.sessions.getTakeover(holder.deviceId);
        if (peer.form !== form || current.status !== 'allowed' ||
            current.rule.ruleId !== policy.rule.ruleId || current.rule.credentialId !== metadata.credentialId ||
            lease?.leaseId !== holder.leaseId || this.#peers.get(holder.deviceId) !== peer) {
          return false;
        }
        const fields = selectFields(payload, kinds);
        if (!fields) return false;
        const envelope = sealBrowserSecret(peer.spki, holder.deviceId, {
          requestId: randomUUID(), expectedTopLevelOrigin: target.origin, formToken: form.formToken,
          autoSubmit: current.rule.autoSubmit, maskDurationMs: maskMs, operatorLeaseId: holder.leaseId,
        }, fields);
        peer.processedToken = form.formToken;
        const outcome = await this.#sendAutofill(peer, form, envelope);
        if (outcome !== 'disconnected') {
          this.#audit(holder.deviceId, 'autofill', outcome === 'left_login' ? 'succeeded' : 'failed');
        }
        return outcome !== 'disconnected';
      });
    } catch {
      return false;
    }
  }

  close(): void {
    for (const deviceId of this.#waiters.keys()) {
      this.#finishWaiters(deviceId, false);
    }
    for (const peer of this.#peers.values()) {
      this.#peers.delete(peer.principal.deviceId);
      peer.attempt?.finish('disconnected');
      this.sessions.transitionState(peer.principal.deviceId, 'OFFLINE');
      peer.socket.terminate();
    }
    for (const socket of this.#consoles.keys()) {
      socket.terminate();
    }
  }

  #register(peer: Peer, viewport: { width: number; height: number }): void {
    const { deviceId, agentName, name } = peer.principal;
    this.sessions.registerDevice({
      deviceId, name, agentName, kind: 'cloud-browser', tags: [],
      streamInfo: {
        width: Math.round(viewport.width), height: Math.round(viewport.height), fps: 1, transport: 'cdp-screencast',
      },
      lastSeenAt: new Date().toISOString(),
    });
    if (this.#hasTrip(deviceId)) {
      this.sessions.transitionState(deviceId, 'CIRCUIT_BROKEN');
    } else {
      this.sessions.transitionState(deviceId, 'AGENT_ACTIVE');
      if (this.sessions.getDevice(deviceId)?.state === 'CIRCUIT_BROKEN') {
        this.sessions.transitionState(deviceId, 'NEED_HUMAN_TAKEOVER');
      }
    }
  }

  #handleSidecar(peer: Peer, message: Exclude<SidecarToHubMessage, { type: 'SIDECAR_REGISTER' }>): void {
    const { deviceId } = peer.principal;
    switch (message.type) {
      case 'AGENT_PAUSE_ACK': {
        const lease = this.sessions.getTakeover(deviceId);
        if (lease?.leaseId === message.leaseId) {
          peer.pauseAck = lease.leaseId;
          this.#broadcast({ type: 'LEASE_READY', lease }, lease.operatorId);
        }
        return;
      }
      case 'SCREENCAST_FRAME': {
        const device = this.sessions.getDevice(deviceId);
        if (device?.currentContext?.targetIdentifier !== message.topLevelOrigin) {
          this.sessions.updateContext(deviceId, { targetIdentifier: message.topLevelOrigin });
          this.#emitDevice(deviceId);
        }
        const masked = message.masked || device?.state === 'AUTOFILL_IN_FLIGHT' || peer.maskedUntil > Date.now();
        this.#broadcast({
          type: 'SCREENCAST_FRAME', deviceId, timestamp: Date.now(), format: message.format,
          topLevelOrigin: message.topLevelOrigin, pageTitle: message.topLevelOrigin,
          dataBase64: masked ? '' : message.dataBase64, masked, viewport: message.viewport,
        });
        return;
      }
      case 'LOGIN_FORM_CLEARED':
        if (peer.form?.formToken === message.formToken) {
          peer.form = undefined;
          if (peer.attempt?.form.formToken === message.formToken) {
            this.#observe(peer.attempt, 'left_login');
          }
          const context = this.sessions.getDevice(deviceId)?.currentContext;
          this.sessions.updateContext(deviceId, context && { targetIdentifier: context.targetIdentifier });
          this.#emitDevice(deviceId);
        }
        return;
      case 'LOGIN_FORM_DETECTED':
        if (peer.form?.formToken === message.formToken) {
          return;
        }
        peer.form = message;
        this.sessions.updateContext(deviceId, {
          targetIdentifier: message.verifiedTopLevelOrigin,
          detectedAuthFields: message.fields.map(({ kind }) => kind),
          maskedRegions: message.fields.filter(({ kind }) => kind !== 'username').map(({ bounds }) => bounds),
        });
        if (peer.attempt) {
          this.#observe(peer.attempt, peer.attempt.form.verifiedTopLevelOrigin === message.verifiedTopLevelOrigin
            ? 'still_in_login' : 'left_login');
        } else {
          this.#maybeAutofill(peer);
        }
        this.#emitDevice(deviceId);
        return;
      case 'BLIND_INJECT_ACK':
        if (peer.attempt?.requestId === message.requestId) {
          if (!message.success) {
            peer.attempt.finish('still_in_login');
          } else {
            peer.attempt.acknowledged = true;
            if (peer.attempt.observed) {
              peer.attempt.finish(peer.attempt.observed);
            }
          }
        }
    }
  }

  #maybeAutofill(peer: Peer): void {
    const deviceId = peer.principal.deviceId;
    const form = peer.form;
    if (this.#peers.get(deviceId) !== peer || !form || peer.starting || peer.processedToken === form.formToken ||
        this.sessions.getDevice(deviceId)?.state !== 'AGENT_ACTIVE') {
      return;
    }
    const origin = form.verifiedTopLevelOrigin;
    const target = { kind: 'web', origin } as const;
    const policy = this.#policy.evaluate({ deviceId, agentName: peer.principal.agentName, verifiedTarget: target });
    peer.processedToken = form.formToken;
    if (policy.status !== 'allowed') {
      this.#audit(deviceId, 'autofill', 'denied');
      if (policy.status === 'circuit_open') {
        this.sessions.transitionState(deviceId, 'CIRCUIT_BROKEN');
        this.#applySessionState(peer);
      } else {
        this.#escalate(peer, origin, 'unknown_credential');
      }
      return;
    }
    const { rule } = policy;
    const metadata = this.db.listCredentialMetadata().find((item) => item.credentialId === rule.credentialId &&
      item.allowedOrigins.includes(origin));
    if (!metadata) {
      this.#audit(deviceId, 'autofill', 'denied');
      this.#escalate(peer, origin, 'unknown_credential');
      return;
    }

    peer.starting = true;
    void this.sessions.runAutofill(deviceId, async () => {
      this.#emitDevice(deviceId);
      const kinds = new Set(form.fields.map((field) => field.kind));
      let payload: VaultSecretPayload | null;
      try {
        payload = await this.credentials.resolve(metadata, target, kinds.has('totp'));
      } catch {
        payload = null;
      }
      if (!this.#formIsCurrent(peer, form)) {
        return;
      }
      const currentPolicy = this.#policy.evaluate({ deviceId, agentName: peer.principal.agentName, verifiedTarget: target });
      if (currentPolicy.status !== 'allowed' || currentPolicy.rule.ruleId !== rule.ruleId ||
          currentPolicy.rule.credentialId !== rule.credentialId || currentPolicy.rule.autoSubmit !== rule.autoSubmit) {
        this.#audit(deviceId, 'autofill', 'denied');
        this.#escalate(peer, origin, 'unknown_credential');
        return;
      }
      const selected = selectFields(payload, kinds);
      if (!selected) {
        this.#audit(deviceId, 'autofill', 'denied');
        this.#escalate(peer, origin, 'unknown_credential');
        return;
      }
      const requestId = randomUUID();
      const envelope = sealBrowserSecret(peer.spki, deviceId, {
        requestId, expectedTopLevelOrigin: origin, formToken: form.formToken,
        autoSubmit: rule.autoSubmit, maskDurationMs: maskMs,
      }, selected);
      const outcome = await this.#sendAutofill(peer, form, envelope);
      if (outcome === 'disconnected') {
        return;
      }
      this.#audit(deviceId, 'autofill', outcome === 'left_login' ? 'succeeded' : 'failed');
      const intervention = this.#policy.circuitBreaker.recordOutcome(
        deviceId, origin, outcome, currentPolicy.rule.maxConsecutiveFailures,
      );
      if (intervention) {
        this.db.saveIntervention(intervention);
        this.sessions.transitionState(deviceId, 'CIRCUIT_BROKEN');
        this.#broadcast({ type: 'INTERVENTION', event: intervention });
        this.#applySessionState(peer);
      }
    }).catch(() => {
      if (this.#peers.get(deviceId) === peer && peer.form) {
        try {
          this.#escalate(peer, peer.form.verifiedTopLevelOrigin, 'unknown_credential');
        } catch {
          peer.socket.close(1011);
        }
      }
    }).finally(() => {
      peer.starting = false;
      if (this.#peers.get(deviceId) === peer) {
        this.#emitDevice(deviceId);
        this.#maybeAutofill(peer);
      }
    }).catch(() => peer.socket.close(1011));
  }

  #formIsCurrent(peer: Peer, form: Form): boolean {
    const device = this.sessions.getDevice(peer.principal.deviceId);
    return this.#peers.get(peer.principal.deviceId) === peer && peer.socket.readyState === 1 &&
      peer.form === form && device?.state === 'AUTOFILL_IN_FLIGHT' &&
      device.currentContext?.targetIdentifier === form.verifiedTopLevelOrigin;
  }

  #sendAutofill(
    peer: Peer, form: Form, envelope: Extract<HubToSidecarMessage, { type: 'BLIND_SECRET_INJECT' }>,
  ): Promise<Outcome> {
    peer.maskedUntil = Date.now() + maskMs;
    this.#broadcast({
      type: 'SCREENCAST_FRAME', deviceId: form.deviceId, timestamp: Date.now(), format: 'jpeg',
      dataBase64: '', masked: true, topLevelOrigin: form.verifiedTopLevelOrigin, pageTitle: form.verifiedTopLevelOrigin,
    });
    return new Promise((resolve) => {
      const finish = (outcome: Outcome) => {
        clearTimeout(timer);
        peer.attempt = undefined;
        peer.maskedUntil = Date.now() + maskMs;
        resolve(outcome);
      };
      const timer = setTimeout(() => finish('still_in_login'), 12_000);
      timer.unref();
      peer.attempt = { requestId: envelope.requestId, form, finish, acknowledged: false };
      if (!this.#send(peer.socket, envelope)) {
        finish('disconnected');
      }
    });
  }

  #observe(attempt: Attempt, outcome: Exclude<Outcome, 'disconnected'>): void {
    if (attempt.acknowledged) {
      attempt.finish(outcome);
    } else {
      attempt.observed = outcome;
    }
  }

  #escalate(peer: Peer, targetIdentifier: string, reason: 'unknown_credential' | 'agent_requested'): void {
    const { deviceId } = peer.principal;
    if (!this.sessions.transitionState(deviceId, 'NEED_HUMAN_TAKEOVER')) {
      return;
    }
    const event: InterventionEvent = {
      eventId: randomUUID(), deviceId, severity: 'warning', reason, targetIdentifier, createdAt: new Date().toISOString(),
      message: reason === 'unknown_credential' ? 'No matching credential is available.' : 'The agent requested operator attention.',
    };
    this.db.saveIntervention(event);
    this.#broadcast({ type: 'INTERVENTION', event });
    this.#applySessionState(peer);
  }

  #applySessionState(peer: Peer, priorLeaseId?: string): void {
    const paused = this.sessions.getDevice(peer.principal.deviceId)?.state !== 'AGENT_ACTIVE';
    this.#send(peer.socket, {
      type: 'SET_AGENT_PAUSE',
      paused,
      leaseId: paused ? undefined : priorLeaseId,
    });
    this.#emitDevice(peer.principal.deviceId);
  }

  #leaseEnded(lease: TakeoverLease, cause: LeaseEndCause): void {
    const { deviceId, leaseId, operatorId } = lease;
    const peer = this.#peers.get(deviceId);
    if (peer) {
      peer.pauseAck = undefined;
      this.#send(peer.socket, { type: 'SET_STREAM_PROFILE', fps: 1, quality: 60 });
      if (cause !== 'released') {
        this.#applySessionState(peer, leaseId);
      }
    }
    this.#broadcast({ type: 'LEASE_ENDED', deviceId, leaseId }, operatorId);
    try {
      this.#audit(deviceId, 'takeover_release', cause === 'expired' ? 'expired' : 'succeeded');
    } catch {
      peer?.socket.close(1011);
    }
  }

  #forwardInput(operatorId: string, message: ConsoleToHubMessage): void {
    const peer = this.#peers.get(message.deviceId);
    if (!peer || peer.pauseAck !== message.leaseId || peer.queuedInput >= 256) {
      return;
    }
    peer.queuedInput++;
    peer.inputQueue = peer.inputQueue.then(async () => {
      await this.sessions.runHumanCommand({ deviceId: message.deviceId, leaseId: message.leaseId, operatorId }, async () => {
        this.#send(peer.socket, { type: 'HUMAN_INPUT_EVENT', leaseId: message.leaseId, event: message.event });
      });
    }).catch(() => {
      // Input contents and socket failures stay out of diagnostics.
    }).finally(() => { peer.queuedInput--; });
  }

  #audit(deviceId: string, action: 'autofill' | 'takeover_acquire' | 'takeover_release',
    outcome: 'succeeded' | 'denied' | 'failed' | 'expired'): void {
    this.db.appendAudit({ deviceId, action, outcome });
  }

  #resolveEvents(deviceId: string, predicate: (event: InterventionEvent) => boolean): void {
    for (const event of this.db.listInterventions()) {
      if (event.deviceId === deviceId && !event.resolvedAt && predicate(event)) {
        const resolved = { ...event, resolvedAt: new Date().toISOString() };
        this.db.saveIntervention(resolved);
        this.#broadcast({ type: 'INTERVENTION', event: resolved });
      }
    }
  }

  #hasTrip(deviceId: string): boolean {
    return this.db.listInterventions().some((event) =>
      event.deviceId === deviceId && event.reason === 'circuit_breaker_tripped' && !event.resolvedAt);
  }

  #finishWaiters(deviceId: string, resumed: boolean): void {
    for (const waiter of this.#waiters.get(deviceId) ?? []) {
      waiter.finish(resumed);
    }
  }

  #emitDevice(deviceId: string): void {
    const device = this.sessions.getDevice(deviceId);
    if (device) this.#broadcast({ type: 'DEVICE_UPDATED', device });
  }

  #broadcast(message: HubToConsoleMessage, operatorId?: string): void {
    for (const [socket, owner] of this.#consoles) {
      if ((operatorId === undefined || owner === operatorId) &&
          (message.type !== 'SCREENCAST_FRAME' || socket.bufferedAmount < 1_500_000)) {
        this.#send(socket, message);
      }
    }
  }

  #send(socket: WebSocket, message: HubToConsoleMessage | HubToSidecarMessage): boolean {
    if (socket.readyState !== 1) {
      return false;
    }
    try {
      socket.send(JSON.stringify(message), (error) => { if (error) socket.terminate(); });
      return true;
    } catch {
      socket.terminate();
      return false;
    }
  }
}

function selectFields(
  payload: VaultSecretPayload | null,
  kinds: Set<keyof BrowserSecretFields>,
): BrowserSecretFields | null {
  const selected: BrowserSecretFields = {};
  if (payload?.username && kinds.has('username')) selected.username = payload.username;
  if (payload?.password && kinds.has('password')) selected.password = payload.password;
  if (payload?.totpCode && kinds.has('totp')) selected.totp = payload.totpCode;
  return (selected.password || selected.totp) && (!kinds.has('totp') || selected.totp) ? selected : null;
}

function validSpki(value: string): boolean {
  try {
    return createPublicKey({ key: Buffer.from(value, 'base64'), type: 'spki', format: 'der' }).asymmetricKeyType === 'x25519';
  } catch {
    return false;
  }
}
