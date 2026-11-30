import { createPublicKey, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { WebSocket } from 'ws';
import type {
  AndroidVideoPacket, BrowserSecretFields, ConsoleToHubMessage, CredentialMetadata, HubToConsoleMessage, HubToSidecarMessage,
  InterventionEvent, SidecarToHubMessage, TakeoverLease, VaultSecretPayload, VerifiedAuthTarget,
} from '@omni-hub/shared-types';
import { sealBrowserSecret } from '@omni-hub/cdp-sidecar/secret-envelope';
import type { AndroidScrcpyDriver } from '../bridges/android/android-driver.js';
import type { ConnectedAndroid } from '../bridges/android/discovery.js';
import type { AndroidLoginObservation } from '../bridges/android/ui-automator.js';
import type { IosEsp32KvmDriver } from '../bridges/ios-kvm/esp32-kvm-driver.js';
import type { HubDatabase, PendingAuthAttempt } from '../db/index.js';
import { AutofillPolicyEngine } from '../policy/autofill-policy-engine.js';
import { CircuitBreaker } from '../policy/circuit-breaker.js';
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

interface InputLane {
  inputQueue: Promise<void>;
  queuedInput: number;
}

interface Peer extends InputLane {
  socket: WebSocket;
  principal: Sidecar;
  spki: string;
  form?: Form;
  processedToken?: string;
  attempt?: Attempt;
  starting: boolean;
  pauseAck?: string;
  maskedUntil: number;
}

interface AndroidPeer extends InputLane {
  binding: ConnectedAndroid;
  driver: AndroidScrcpyDriver;
  poll?: ReturnType<typeof setInterval>;
  observing: boolean;
  lastPreview: number;
  width: number;
  height: number;
}

interface IosKvmPeer extends InputLane {
  deviceId: string;
  name: string;
  width: number;
  height: number;
  transport: 'uvc-capture' | 'airplay-uxplay';
  driver: IosEsp32KvmDriver;
}

interface Waiter {
  finish(resumed: boolean): void;
}

const maskMs = 2_000;

export class HubControl {
  readonly sessions: SessionRegistry;
  readonly #policy: AutofillPolicyEngine;
  readonly #peers = new Map<string, Peer>();
  readonly #android = new Map<string, AndroidPeer>();
  readonly #iosKvm = new Map<string, IosKvmPeer>();
  readonly #localPreviews = new Map<string, object>();
  readonly #consoles = new Map<WebSocket, string>();
  readonly #waiters = new Map<string, Set<Waiter>>();

  constructor(readonly db: HubDatabase, readonly credentials: HubCredentialSource) {
    this.sessions = new SessionRegistry(db, (lease, cause) => this.#leaseEnded(lease, cause));
    this.#policy = new AutofillPolicyEngine(() => db.listPolicies(), new CircuitBreaker(Date.now, db));
    for (const event of db.listInterventions()) {
      if (event.reason === 'circuit_breaker_tripped' && !event.resolvedAt) {
        this.#policy.circuitBreaker.restoreTrip(event.deviceId, event.targetIdentifier, Date.parse(event.createdAt));
      }
    }
    for (const attempt of db.listPendingAuthAttempts()) {
      this.#settleAuthAttempt(attempt, 'disconnected');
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
              message.agentName !== principal.agentName || this.#isIdInUse(principal.deviceId)) {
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
    for (const deviceId of [...this.#android.keys(), ...this.#iosKvm.keys()]) {
      const lease = this.sessions.getTakeover(deviceId);
      if (lease?.operatorId === operatorId) this.#send(socket, { type: 'LEASE_READY', lease });
    }
  }

  #isIdInUse(deviceId: string): boolean {
    return this.#peers.has(deviceId) || this.#android.has(deviceId) ||
      this.#iosKvm.has(deviceId) || this.#localPreviews.has(deviceId);
  }

  attachAndroid(binding: ConnectedAndroid, driver: AndroidScrcpyDriver, lost: () => void): void {
    const { deviceId } = binding;
    if (this.#isIdInUse(deviceId)) {
      throw new Error('Device identity is already in use');
    }
    const { width, height } = driver.viewport;
    const peer: AndroidPeer = {
      binding, driver, observing: false, lastPreview: -Infinity, width, height,
      inputQueue: Promise.resolve(), queuedInput: 0,
    };
    this.sessions.registerDevice({
      ...binding, kind: 'android-phone', tags: [], lastSeenAt: new Date().toISOString(),
      streamInfo: { width, height, fps: 1, transport: 'scrcpy-h264' },
    });
    this.sessions.transitionState(deviceId, this.#hasTrip(deviceId) ? 'CIRCUIT_BROKEN' : 'AGENT_ACTIVE');
    this.#android.set(deviceId, peer);
    try {
      driver.watchVideo((frame) => this.#androidFrame(peer, frame), lost);
    } catch {
      this.detachAndroid(deviceId);
      throw new Error('Android video could not be attached');
    }
    peer.poll = setInterval(() => void this.#pollAndroid(peer), 1_000);
    peer.poll.unref();
    this.#emitDevice(deviceId);
    void this.#pollAndroid(peer);
  }

  detachAndroid(deviceId: string): void {
    const peer = this.#android.get(deviceId);
    if (!peer) return;
    clearInterval(peer.poll);
    this.#android.delete(deviceId);
    this.sessions.transitionState(deviceId, 'OFFLINE');
    this.#finishWaiters(deviceId, false);
    this.#emitDevice(deviceId);
  }

  attachLocalPreview(binding: {
    deviceId: string; name: string; width: number; height: number; transport: 'uvc-capture' | 'airplay-uxplay';
  }) {
    const { deviceId, name, width, height, transport } = binding;
    if (this.#isIdInUse(deviceId)) {
      throw new Error('Device identity is already in use');
    }
    const owner = {};
    this.sessions.registerDevice({
      deviceId, name, kind: 'ios-phone', tags: [], lastSeenAt: new Date().toISOString(),
      streamInfo: { width, height, fps: 1, transport },
    });
    this.#localPreviews.set(deviceId, owner);
    this.#emitDevice(deviceId);
    return {
      publish: (jpeg: Buffer) => {
        if (this.#localPreviews.get(deviceId) !== owner) return;
        if (this.sessions.getDevice(deviceId)?.state !== 'PREVIEW_ONLY') {
          if (!this.sessions.transitionState(deviceId, 'PREVIEW_ONLY')) return;
          this.#emitDevice(deviceId);
        }
        this.#broadcast({
          type: 'SCREENCAST_FRAME', deviceId, timestamp: Date.now(), format: 'jpeg',
          dataBase64: jpeg.toString('base64'), topLevelOrigin: '', pageTitle: '', masked: false,
          viewport: { width, height },
        });
      },
      offline: () => {
        if (this.#localPreviews.get(deviceId) !== owner) return;
        this.sessions.transitionState(deviceId, 'OFFLINE');
        this.#emitDevice(deviceId);
      },
    };
  }

  attachIosKvm(
    binding: { deviceId: string; name: string; width: number; height: number; transport: 'uvc-capture' | 'airplay-uxplay'; agentName?: string },
    driver: IosEsp32KvmDriver,
  ) {
    const { deviceId, name, width, height, transport, agentName } = binding;
    if (this.#isIdInUse(deviceId)) {
      throw new Error('Device identity is already in use');
    }
    const peer: IosKvmPeer = {
      deviceId, name, width, height, transport, driver,
      inputQueue: Promise.resolve(), queuedInput: 0,
    };
    this.sessions.registerDevice({
      deviceId, name, agentName, kind: 'ios-phone', tags: ['esp32-kvm'], lastSeenAt: new Date().toISOString(),
      streamInfo: { width, height, fps: 1, transport },
    });
    if (driver.connected) {
      this.sessions.transitionState(deviceId, 'AGENT_ACTIVE');
    }
    this.#iosKvm.set(deviceId, peer);
    this.#emitDevice(deviceId);
    return {
      publish: (jpeg: Buffer) => {
        if (this.#iosKvm.get(deviceId) !== peer) return;
        driver.updateFrame(jpeg);
        const current = this.sessions.getDevice(deviceId);
        if (current?.state === 'OFFLINE' && driver.connected) {
          this.sessions.transitionState(deviceId, 'AGENT_ACTIVE');
          this.#emitDevice(deviceId);
        }
        this.#broadcast({
          type: 'SCREENCAST_FRAME', deviceId, timestamp: Date.now(), format: 'jpeg',
          dataBase64: jpeg.toString('base64'), topLevelOrigin: '', pageTitle: '', masked: false,
          viewport: { width, height },
        });
      },
      offline: () => {
        if (this.#iosKvm.get(deviceId) !== peer) return;
        this.#queueInput(peer, () => driver.cancelPointer());
        this.sessions.transitionState(deviceId, 'OFFLINE');
        this.#finishWaiters(deviceId, false);
        this.#emitDevice(deviceId);
      },
    };
  }

  detachIosKvm(deviceId: string): void {
    const peer = this.#iosKvm.get(deviceId);
    if (!peer) return;
    this.#iosKvm.delete(deviceId);
    this.#queueInput(peer, () => peer.driver.cancelPointer());
    this.sessions.transitionState(deviceId, 'OFFLINE');
    this.#finishWaiters(deviceId, false);
    this.#emitDevice(deviceId);
  }

  acquire(deviceId: string, operatorId: string, reason: TakeoverLease['reason'], ttlMs: number): TakeoverLease | null {
    const peer = this.#peers.get(deviceId);
    const localControllable = this.#android.has(deviceId) || (this.#iosKvm.get(deviceId)?.driver.connected ?? false);
    if ((!peer || peer.socket.readyState !== 1) && !localControllable) {
      return null;
    }
    const lease = this.sessions.acquireTakeover(deviceId, operatorId, reason, ttlMs);
    if (lease) {
      if (peer) {
        this.#send(peer.socket, { type: 'SET_AGENT_PAUSE', paused: true, leaseId: lease.leaseId, expiresAt: lease.expiresAt });
        this.#send(peer.socket, { type: 'SET_STREAM_PROFILE', fps: 30, quality: 75 });
      } else {
        this.#broadcast({ type: 'LEASE_READY', lease }, lease.operatorId);
      }
      this.#audit(deviceId, 'takeover_acquire', 'succeeded');
      this.#emitDevice(deviceId);
    }
    return lease;
  }

  renew(holder: LeaseHolder, ttlMs: number): TakeoverLease | null {
    const peer = this.#peers.get(holder.deviceId);
    const localControllable = this.#android.has(holder.deviceId) || (this.#iosKvm.get(holder.deviceId)?.driver.connected ?? false);
    if ((!peer || peer.socket.readyState !== 1) && !localControllable) {
      return null;
    }
    const lease = this.sessions.renewTakeover(holder, ttlMs);
    if (lease && peer) {
      this.#send(peer.socket, { type: 'SET_AGENT_PAUSE', paused: true, leaseId: lease.leaseId, expiresAt: lease.expiresAt });
    }
    return lease;
  }

  release(holder: LeaseHolder, resumeAgent: boolean): boolean {
    const peer = this.#peers.get(holder.deviceId);
    const localControllable = this.#android.has(holder.deviceId) || this.#iosKvm.has(holder.deviceId);
    if (resumeAgent && !localControllable && peer?.pauseAck !== holder.leaseId) {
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
    } else {
      this.#emitDevice(holder.deviceId);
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
      } else {
        this.#emitDevice(deviceId);
      }
    }
    return true;
  }

  requestHuman(deviceId: string, agentName: string, target: string, signal?: AbortSignal): Promise<boolean> {
    const peer = this.#peers.get(deviceId);
    const android = this.#android.get(deviceId);
    if ((peer?.principal.agentName ?? android?.binding.agentName) !== agentName ||
        this.sessions.getDevice(deviceId)?.currentContext?.targetIdentifier !== target || signal?.aborted) {
      return Promise.resolve(false);
    }
    if (this.sessions.getDevice(deviceId)?.state === 'AGENT_ACTIVE') {
      this.#escalateDevice(deviceId, target, 'agent_requested');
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
    for (const deviceId of this.#android.keys()) {
      this.detachAndroid(deviceId);
    }
    for (const deviceId of this.#iosKvm.keys()) {
      this.detachIosKvm(deviceId);
    }
    for (const deviceId of this.#localPreviews.keys()) this.sessions.transitionState(deviceId, 'OFFLINE');
    this.#localPreviews.clear();
    for (const socket of this.#consoles.keys()) {
      socket.terminate();
    }
  }

  #androidFrame(peer: AndroidPeer, frame: AndroidVideoPacket): void {
    const { deviceId } = peer.binding;
    if (this.#android.get(deviceId) !== peer || peer.driver.masked) return;
    const descriptor = this.sessions.getDevice(deviceId);
    if (!descriptor || descriptor.state === 'AUTOFILL_IN_FLIGHT') return;
    if (frame.viewport.width !== peer.width || frame.viewport.height !== peer.height) {
      peer.width = frame.viewport.width;
      peer.height = frame.viewport.height;
      this.sessions.registerDevice({
        ...descriptor, streamInfo: { ...descriptor.streamInfo, ...frame.viewport }, lastSeenAt: new Date().toISOString(),
      });
      this.#emitDevice(deviceId);
    }
    const controlled = descriptor.state === 'HUMAN_TAKEOVER';
    const now = Date.now();
    if (controlled || (frame.keyframe && now - peer.lastPreview >= 900)) {
      if (frame.keyframe) peer.lastPreview = now;
      this.#broadcast(frame);
    }
  }

  async #pollAndroid(peer: AndroidPeer): Promise<void> {
    const { deviceId } = peer.binding;
    if (peer.observing || this.#android.get(deviceId) !== peer) return;
    peer.observing = true;
    try {
      const state = await peer.driver.inspectLogin();
      if (this.#android.get(deviceId) !== peer) return;
      const device = this.sessions.getDevice(deviceId);
      const prior = device?.currentContext;
      if (state?.appId !== prior?.targetIdentifier || Boolean(state?.passwordFocused) !== Boolean(prior?.detectedAuthFields?.length)) {
        this.sessions.updateContext(deviceId, state ? {
          targetIdentifier: state.appId, detectedAuthFields: state.passwordFocused ? ['password'] : [],
        } : undefined);
        this.#emitDevice(deviceId);
      }
      if (state?.passwordFocused && device?.state === 'AGENT_ACTIVE') {
        await this.#androidAutofill(peer, state);
      }
    } catch {
      // Only generic state and audit codes cross the local driver boundary.
    } finally {
      peer.observing = false;
    }
  }

  async #androidAutofill(peer: AndroidPeer, state: AndroidLoginObservation): Promise<void> {
    const { deviceId, agentName } = peer.binding;
    const target = { kind: 'mobile', appId: state.appId } as const;
    const decide = () => this.#policy.evaluate({ deviceId, agentName, verifiedTarget: target });
    const decision = decide();
    if (decision.status === 'circuit_open') {
      this.sessions.transitionState(deviceId, 'CIRCUIT_BROKEN');
      this.#emitDevice(deviceId);
      return;
    }
    const metadata = decision.status === 'allowed' && peer.driver.permitsApp(state.appId)
      ? this.db.listCredentialMetadata().find((record) =>
        record.credentialId === decision.rule.credentialId && record.allowedAppIds.includes(state.appId))
      : undefined;
    if (decision.status !== 'allowed' || !metadata) {
      this.#audit(deviceId, 'autofill', 'denied');
      this.#escalateDevice(deviceId, state.appId, 'unknown_credential');
      return;
    }
    await this.sessions.runAutofill(deviceId, async () => {
      this.#emitDevice(deviceId);
      this.#broadcast({
        type: 'SCREENCAST_FRAME', deviceId, timestamp: Date.now(), format: 'jpeg', dataBase64: '',
        topLevelOrigin: state.appId, pageTitle: state.appId, masked: true,
      });
      let attempt: PendingAuthAttempt | null = null;
      let outcome: Outcome = 'still_in_login';
      try {
        const payload = await this.credentials.resolve(metadata, target, false);
        if (this.#android.get(deviceId) !== peer) return;
        const current = decide();
        if (!payload?.password || current.status !== 'allowed' || current.rule.ruleId !== decision.rule.ruleId ||
            current.rule.credentialId !== metadata.credentialId || current.rule.autoSubmit !== decision.rule.autoSubmit) {
          this.#audit(deviceId, 'autofill', 'denied');
          this.#escalateDevice(deviceId, state.appId, 'unknown_credential');
          return;
        }
        attempt = this.#beginAuthAttempt(deviceId, state.appId, current.rule.maxConsecutiveFailures);
        if (!attempt) return;
        await peer.driver.blindInjectText({
          text: payload.password, expectedAppIdentifier: state.appId, pressEnterAfter: current.rule.autoSubmit,
        });
        await delay(maskMs);
        const after = await peer.driver.inspectLogin();
        if (this.#android.get(deviceId) === peer && after !== null && (after.appId !== state.appId || !after.passwordFocused)) {
          outcome = 'left_login';
        }
      } catch {
        // A failed transport or unverified result counts as a failed attempt.
      } finally {
        if (attempt) this.#finishAuthAttempt(attempt, outcome);
      }
    }).finally(() => this.#emitDevice(deviceId));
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
      const attempt = this.#beginAuthAttempt(deviceId, origin, currentPolicy.rule.maxConsecutiveFailures);
      if (!attempt) return;
      let outcome: Outcome = 'disconnected';
      try {
        outcome = await this.#sendAutofill(peer, form, envelope);
      } finally {
        this.#finishAuthAttempt(attempt, outcome);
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
    this.#escalateDevice(peer.principal.deviceId, targetIdentifier, reason);
  }

  #beginAuthAttempt(deviceId: string, targetIdentifier: string, limit: number): PendingAuthAttempt | null {
    try {
      for (const pending of this.db.listPendingAuthAttempts(deviceId)) {
        this.#settleAuthAttempt(pending, 'disconnected');
      }
      if (this.sessions.getDevice(deviceId)?.state !== 'AUTOFILL_IN_FLIGHT') return null;
      const attempt = { deviceId, targetIdentifier, limit, startedAt: Date.now() };
      this.db.beginAuthAttempt(attempt);
      return attempt;
    } catch {
      this.#pauseForStorageFailure(deviceId);
      return null;
    }
  }

  #finishAuthAttempt(attempt: PendingAuthAttempt, outcome: Outcome): void {
    try {
      this.#settleAuthAttempt(attempt, outcome);
    } catch {
      this.#pauseForStorageFailure(attempt.deviceId);
    }
  }

  #settleAuthAttempt({ deviceId, targetIdentifier, limit, startedAt }: PendingAuthAttempt, outcome: Outcome): void {
    const event = this.#policy.circuitBreaker.recordOutcome(
      deviceId, targetIdentifier, outcome === 'left_login' ? outcome : 'still_in_login', limit, startedAt,
    );
    if (!event) return;
    if (this.sessions.getDevice(deviceId)?.state !== 'OFFLINE') {
      this.sessions.transitionState(deviceId, 'CIRCUIT_BROKEN');
    }
    this.#broadcast({ type: 'INTERVENTION', event });
    this.#publishState(deviceId);
  }

  #pauseForStorageFailure(deviceId: string): void {
    if (this.sessions.getDevice(deviceId)?.state === 'AUTOFILL_IN_FLIGHT') {
      this.sessions.transitionState(deviceId, 'NEED_HUMAN_TAKEOVER');
      this.#publishState(deviceId);
    }
  }

  #escalateDevice(deviceId: string, targetIdentifier: string, reason: 'unknown_credential' | 'agent_requested'): void {
    if (!this.sessions.transitionState(deviceId, 'NEED_HUMAN_TAKEOVER')) {
      return;
    }
    const event: InterventionEvent = {
      eventId: randomUUID(), deviceId, severity: 'warning', reason, targetIdentifier, createdAt: new Date().toISOString(),
      message: reason === 'unknown_credential' ? 'No matching credential is available.' : 'The agent requested operator attention.',
    };
    this.db.saveIntervention(event);
    this.#broadcast({ type: 'INTERVENTION', event });
    this.#publishState(deviceId);
  }

  #publishState(deviceId: string): void {
    const peer = this.#peers.get(deviceId);
    if (peer) this.#applySessionState(peer);
    else this.#emitDevice(deviceId);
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
    const mobile = this.#android.get(deviceId) ?? this.#iosKvm.get(deviceId);
    if (mobile) {
      this.#queueInput(mobile, () => mobile.driver.cancelPointer());
      if (cause !== 'released') this.#emitDevice(deviceId);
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
    const android = this.#android.get(message.deviceId);
    const iosKvm = this.#iosKvm.get(message.deviceId);
    const lane = peer ?? android ?? iosKvm;
    if (!lane || (peer && peer.pauseAck !== message.leaseId)) return;
    this.#queueInput(lane, async () => {
      await this.sessions.runHumanCommand({ deviceId: message.deviceId, leaseId: message.leaseId, operatorId }, async () => {
        if (peer) this.#send(peer.socket, { type: 'HUMAN_INPUT_EVENT', leaseId: message.leaseId, event: message.event });
        else if (this.#android.get(message.deviceId) === android && android) await android.driver.operatorInput(message.event);
        else if (this.#iosKvm.get(message.deviceId) === iosKvm && iosKvm) await iosKvm.driver.operatorInput(message.event);
      });
    });
  }

  #queueInput(lane: InputLane, action: () => Promise<void>): void {
    if (lane.queuedInput >= 256) return;
    lane.queuedInput++;
    lane.inputQueue = lane.inputQueue.then(action).catch(() => {
      // Input contents and socket failures stay out of diagnostics.
    }).finally(() => { lane.queuedInput--; });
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
    const videoPayload = message.type === 'ANDROID_VIDEO' ||
      (message.type === 'SCREENCAST_FRAME' && !message.masked);
    for (const [socket, owner] of this.#consoles) {
      if ((operatorId === undefined || owner === operatorId) &&
          (!videoPayload || socket.bufferedAmount < 1_500_000)) {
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
