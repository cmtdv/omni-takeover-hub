import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js';
import type { HubToSidecarMessage, SidecarToHubMessage } from '@omni-hub/shared-types';
import type { CdpSidecarOptions } from './index.js';
import { AgentPauseGate } from './agent-pause-gate.js';
import { BrowserPage, type LoginField, type PageIdentity } from './browser-page.js';
import { generateSidecarKey, openBrowserSecret } from './secret-envelope.js';
import { cdpPageUrl, CdpConnection, hubUrl, openSocket } from './transport.js';

const blackFrame = '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==';
const maxMaskDurationMs = 30_000;
type Lease = { leaseId: string; expiresAt: number };
type Form = {
  identity: PageIdentity;
  fields: LoginField[];
  fingerprint: string;
  token: string;
  expiresAt: number;
  recheckAt?: number;
};

export class CdpSidecar {
  readonly #gate: AgentPauseGate;
  readonly #key = generateSidecarKey();
  readonly #cdp: CdpConnection;
  readonly #cdpSocket: WebSocket;
  readonly #hubSocket: WebSocket;
  readonly #page: BrowserPage;
  readonly #origins: Set<string>;
  readonly #device: Pick<CdpSidecarOptions, 'deviceId' | 'name' | 'agentName'>;
  #ready = false;
  #closed = false;
  #scanning = false;
  #injecting = false;
  #scanTimer?: ReturnType<typeof setInterval>;
  #identity?: PageIdentity;
  #form?: Form;
  #lease?: Lease;
  #generation = 0;
  #queuedCommands = 0;
  #commands = Promise.resolve();
  #lastFrameAt = -Infinity;
  readonly #blockedDocuments = new Set<string>();
  #blackoutUntil = 0;
  #stream = { fps: 1, quality: 60 };
  #viewport = { width: 1, height: 1 };

  private constructor(
    options: CdpSidecarOptions,
    cdpSocket: WebSocket,
    hubSocket: WebSocket,
  ) {
    this.#device = { deviceId: options.deviceId, name: options.name, agentName: options.agentName };
    this.#cdpSocket = cdpSocket;
    this.#hubSocket = hubSocket;
    this.#gate = options.agentGate;
    this.#origins = new Set(options.allowedOrigins);
    this.#cdp = new CdpConnection(cdpSocket);
    this.#page = new BrowserPage(this.#cdp);
    cdpSocket.once('close', () => this.close());
    hubSocket.once('close', () => this.close());
    hubSocket.on('message', (raw, binary) => {
      if (!binary) {
        this.#queue(raw.toString());
      }
    });
    this.#cdp.on('Page.screencastFrame', (frame) => this.#frame(frame));
    this.#cdp.on('Page.frameNavigated', ({ frame, type }) => {
      if (!frame.parentId) {
        this.#generation++;
        this.#identity = undefined;
        if (type === 'BackForwardCacheRestore' && this.#blockedDocuments.size) {
          this.#blockedDocuments.add(frame.loaderId);
        }
      }
    });
  }

  static async connect(options: CdpSidecarOptions): Promise<CdpSidecar> {
    const target = hubUrl(options.hubWsUrl);
    if (!options.hubAuthToken.trim() || /[\r\n]/.test(options.hubAuthToken) || !options.deviceId || !options.agentName ||
        options.allowedOrigins.some((origin) => !isOrigin(origin))) {
      throw new Error('Invalid sidecar configuration');
    }
    await options.agentGate.pause();
    const pageEndpoint = await cdpPageUrl(options.cdpHttpOrWsEndpoint, options.targetId);
    const cdp = await openSocket(pageEndpoint, { maxPayload: 16 * 1024 * 1024 });
    let sidecar: CdpSidecar | undefined;
    try {
      const hub = await openSocket(target, { maxPayload: 128 * 1024, token: options.hubAuthToken });
      sidecar = new CdpSidecar(options, cdp, hub);
      await sidecar.#start();
      return sidecar;
    } catch {
      sidecar?.close();
      cdp.terminate();
      throw new Error('Browser sidecar could not start');
    }
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    clearInterval(this.#scanTimer);
    void this.#gate.pause();
    this.#lease = undefined;
    this.#hubSocket.terminate();
    this.#cdpSocket.terminate();
  }

  async #start(): Promise<void> {
    await this.#cdp.send('Page.enable');
    const { cssVisualViewport: { clientWidth, clientHeight } } = await this.#cdp.send('Page.getLayoutMetrics');
    this.#viewport = { width: clientWidth, height: clientHeight };
    this.#send({
      type: 'SIDECAR_REGISTER',
      deviceId: this.#device.deviceId,
      agentName: this.#device.agentName,
      name: this.#device.name ?? this.#device.deviceId,
      viewport: this.#viewport,
      publicKeySpkiBase64: this.#key.publicKeySpkiBase64,
    });
    this.#identity = await this.#page.identity() ?? undefined;
    this.#ready = true;
    await this.#cdp.send('Page.startScreencast', { format: 'jpeg', quality: this.#stream.quality });
    await this.#scan();
    if (!this.#closed) {
      this.#scanTimer = setInterval(() => void this.#scan(), 500);
      this.#scanTimer.unref();
    }
  }

  #queue(raw: string): void {
    if (this.#queuedCommands >= 256) {
      this.close();
      return;
    }
    this.#queuedCommands++;
    this.#commands = this.#commands.then(async () => {
      if (!this.#closed) {
        await this.#onCommand(JSON.parse(raw) as HubToSidecarMessage);
      }
    }).catch(() => {
      // Wire payloads may contain operator keystrokes. Do not log upstream errors or messages.
    }).finally(() => {
      this.#queuedCommands--;
    });
  }

  async #onCommand(message: HubToSidecarMessage): Promise<void> {
    switch (message.type) {
      case 'SET_AGENT_PAUSE':
        if (message.paused === false) {
          if (!this.#lease || message.leaseId === this.#lease.leaseId) {
            this.#lease = undefined;
            this.#gate.resume();
          }
        } else if (message.paused === true) {
          if (message.leaseId === undefined) {
            this.#lease = undefined;
            await this.#gate.pause();
            return;
          }
          const expiresAt = Date.parse(message.expiresAt ?? '');
          if (typeof message.leaseId !== 'string' || !message.leaseId || !(expiresAt > Date.now())) {
            return;
          }
          await this.#gate.pause();
          if (!this.#closed && expiresAt > Date.now()) {
            this.#lease = { leaseId: message.leaseId, expiresAt };
            this.#send({ type: 'AGENT_PAUSE_ACK', deviceId: this.#device.deviceId, leaseId: message.leaseId });
          }
        }
        return;
      case 'SET_STREAM_PROFILE':
        if (!this.#ready || !Number.isFinite(message.fps) || !Number.isFinite(message.quality)) {
          return;
        }
        this.#stream.fps = Math.round(Math.min(30, Math.max(1, message.fps)));
        const quality = Math.round(Math.min(95, Math.max(20, message.quality)));
        if (quality !== this.#stream.quality) {
          await this.#cdp.send('Page.stopScreencast');
          await this.#cdp.send('Page.startScreencast', { format: 'jpeg', quality });
          this.#stream.quality = quality;
        }
        return;
      case 'HUMAN_INPUT_EVENT':
        if (this.#gate.paused && this.#lease?.leaseId === message.leaseId && this.#lease.expiresAt > Date.now()) {
          await this.#page.humanInput(message.event, this.#viewport);
        }
        return;
      case 'BLIND_SECRET_INJECT':
        await this.#inject(message);
    }
  }

  async #scan(): Promise<void> {
    if (this.#closed || this.#scanning || this.#injecting) {
      return;
    }
    this.#scanning = true;
    const generation = this.#generation;
    try {
      const identity = await this.#page.identity();
      if (this.#closed || generation !== this.#generation) {
        return;
      }
      this.#identity = identity ?? undefined;
      const fields = identity ? await this.#page.detect(identity) : [];
      if (this.#closed || this.#injecting || generation !== this.#generation) {
        return;
      }
      if (!identity || !fields.length) {
        if (this.#form) {
          this.#send({ type: 'LOGIN_FORM_CLEARED', deviceId: this.#device.deviceId, formToken: this.#form.token });
          this.#form = undefined;
        }
        return;
      }
      const fingerprint = JSON.stringify([identity.documentId, identity.origin, fields.map(({ kind, selector }) => [kind, selector])]);
      const previous = this.#form;
      const now = Date.now();
      if (previous?.fingerprint === fingerprint && (previous.recheckAt ?? previous.expiresAt) > now) {
        return;
      }
      if (previous && previous.fingerprint !== fingerprint) {
        this.#send({ type: 'LOGIN_FORM_CLEARED', deviceId: this.#device.deviceId, formToken: previous.token });
      }
      const token = randomUUID();
      this.#form = { identity, fields, fingerprint, token, expiresAt: now + 30_000 };
      this.#send({
        type: 'LOGIN_FORM_DETECTED',
        deviceId: this.#device.deviceId,
        verifiedTopLevelOrigin: identity.origin,
        pageUrl: identity.origin,
        formToken: token,
        fields,
      });
    } catch {
      this.#identity = undefined;
    } finally {
      this.#scanning = false;
    }
  }

  async #inject(message: Extract<HubToSidecarMessage, { type: 'BLIND_SECRET_INJECT' }>): Promise<void> {
    let success = false;
    const form = this.#form;
    const operator = message.operatorLeaseId !== undefined;
    const controlled = operator
      ? this.#gate.paused && this.#lease !== undefined && this.#lease.leaseId === message.operatorLeaseId &&
        this.#lease.expiresAt > Date.now()
      : !this.#gate.paused && !this.#lease;
    if (!form || form.recheckAt !== undefined || form.expiresAt <= Date.now() || !this.#origins.has(form.identity.origin) ||
        !controlled || !this.#ready ||
        form.token !== message.formToken || form.identity.origin !== message.expectedTopLevelOrigin ||
        !Number.isInteger(message.maskDurationMs) || message.maskDurationMs < 2_000 || message.maskDurationMs > maxMaskDurationMs ||
        typeof message.autoSubmit !== 'boolean' || typeof message.requestId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(message.requestId)) {
      this.#ack(message.requestId, false);
      return;
    }
    this.#injecting = true;
    form.recheckAt = Infinity;
    try {
      await this.#gate.pause();
      if (this.#closed || form.expiresAt <= Date.now()) {
        return;
      }
      const secret = openBrowserSecret(this.#key.privateKey, this.#device.deviceId, message);
      this.#blockedDocuments.add(form.identity.documentId);
      this.#blackoutUntil = Infinity;
      this.#sendFrame(blackFrame, form.identity.origin, true);
      success = await this.#page.fill(form.identity, form.fields, secret, message.autoSubmit);
    } catch {
      success = false;
    } finally {
      if (this.#blackoutUntil === Infinity) {
        this.#blackoutUntil = Date.now() + message.maskDurationMs;
      }
      form.recheckAt = Date.now() + 2_000;
      this.#injecting = false;
      if (!this.#closed && !operator) {
        this.#gate.resume();
      }
      this.#ack(message.requestId, success);
      void this.#scan();
    }
  }

  #frame({ data, metadata, sessionId }: ProtocolMapping.Events['Page.screencastFrame'][0]): void {
    void this.#cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    const now = Date.now();
    const identity = this.#identity;
    const takeover = this.#lease !== undefined && this.#lease.expiresAt > now;
    const fps = takeover ? this.#stream.fps : 1;
    if (!identity || !this.#ready || now - this.#lastFrameAt < 1_000 / fps) {
      return;
    }
    if (metadata.deviceWidth > 0 && metadata.deviceHeight > 0 &&
        metadata.deviceWidth <= 8_192 && metadata.deviceHeight <= 8_192) {
      this.#viewport = { width: metadata.deviceWidth, height: metadata.deviceHeight };
    }
    const masked = now < this.#blackoutUntil || this.#blockedDocuments.has(identity.documentId);
    this.#sendFrame(masked ? blackFrame : data, identity.origin, masked);
    this.#lastFrameAt = now;
  }

  #sendFrame(dataBase64: string, origin: string, masked: boolean): void {
    // Backpressure must not queue an unbounded series of already captured frames.
    if (this.#hubSocket.bufferedAmount > 512_000 && !masked) {
      return;
    }
    this.#send({
      type: 'SCREENCAST_FRAME',
      deviceId: this.#device.deviceId,
      timestamp: Date.now(),
      format: 'jpeg',
      dataBase64,
      topLevelOrigin: origin,
      pageTitle: origin,
      masked,
      viewport: this.#viewport,
    });
  }

  #ack(requestId: string, success: boolean): void {
    if (typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(requestId)) {
      this.#send({
        type: 'BLIND_INJECT_ACK', requestId, deviceId: this.#device.deviceId, success,
        ...(success ? {} : { errorCode: 'INJECTION_REJECTED' }),
      });
    }
  }

  #send(message: SidecarToHubMessage): void {
    if (!this.#closed && this.#hubSocket.readyState === WebSocket.OPEN) {
      this.#hubSocket.send(JSON.stringify(message));
    }
  }
}

function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  } catch {
    return false;
  }
}
