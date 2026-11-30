import { setTimeout } from 'node:timers/promises';
import type { AndroidVideoPacket, ConsoleToHubMessage, MobileDeviceDriver, NormalizedPoint } from '@omni-hub/shared-types';
import type { ScrcpyMediaStreamPacket } from '@yume-chan/scrcpy';
import { AndroidVideoFramer } from './h264.js';
import type { AndroidLoginObservation, AndroidLoginProbe } from './ui-automator.js';

type Viewport = { width: number; height: number };
type Point = { x: number; y: number };
type Touch = 'down' | 'move' | 'up' | 'cancel';

export interface AndroidTransport {
  readonly viewport: Viewport;
  close(): Promise<void>;
  watch(onPacket: (packet: ScrcpyMediaStreamPacket) => void, onClosed: () => void): void;
  touch(action: Touch, point: Point): Promise<void>;
  key(key: string, down: boolean): Promise<void>;
  launch(appId: string): Promise<void>;
  sendText(text: string): Promise<void>;
  screenshotJpeg(): Promise<Buffer>;
}

interface DriverOptions {
  deviceId: string;
  openTransport: () => Promise<AndroidTransport>;
  probe?: AndroidLoginProbe;
  allowedApps: readonly string[];
}

export class AndroidScrcpyDriver implements MobileDeviceDriver {
  readonly kind = 'android-phone';
  readonly backendName = 'android-scrcpy';
  readonly deviceId: string;
  readonly #allowedApps: Set<string>;
  readonly #openTransport: DriverOptions['openTransport'];
  readonly #probe?: AndroidLoginProbe;
  #session?: AndroidTransport;
  #connect?: Promise<void>;
  #pressed?: Point;
  #maskUntil = 0;
  #maskedApp?: string;
  #injecting = false;

  constructor(options: DriverOptions) {
    this.deviceId = options.deviceId;
    this.#allowedApps = new Set(options.allowedApps);
    this.#openTransport = options.openTransport;
    this.#probe = options.probe;
  }

  get viewport(): Viewport {
    return this.#session?.viewport ?? { width: 1, height: 1 };
  }

  get masked(): boolean {
    return this.#injecting || Date.now() < this.#maskUntil || this.#maskedApp !== undefined;
  }

  permitsApp(appId: string): boolean {
    return this.#allowedApps.has(appId);
  }

  async connect(): Promise<void> {
    if (this.#session) return;
    this.#connect ??= this.#openTransport().then((session) => {
      this.#session = session;
    }).catch(() => {
      throw new Error('Android connection could not be started');
    }).finally(() => { this.#connect = undefined; });
    await this.#connect;
  }

  async disconnect(): Promise<void> {
    await this.#connect?.catch(() => {});
    const session = this.#session;
    this.#session = undefined;
    this.#pressed = undefined;
    await session?.close().catch(() => {});
  }

  watchVideo(onFrame: (frame: AndroidVideoPacket) => void, onClosed: () => void): void {
    const session = this.#requireSession();
    const framer = new AndroidVideoFramer(this.deviceId);
    session.watch((packet) => {
      if (session !== this.#session || (this.masked && packet.type === 'data')) return;
      const frame = framer.accept(packet, session.viewport);
      if (frame) onFrame(frame);
    }, onClosed);
  }

  async inspectLogin(): Promise<AndroidLoginObservation | null> {
    const observation = await this.#probe?.observe() ?? null;
    if (!this.#injecting && observation && this.#maskedApp && observation.appId !== this.#maskedApp) {
      this.#maskedApp = undefined;
    }
    return observation;
  }

  async launchApp(appIdentifier: string): Promise<void> {
    if (!this.#allowedApps.has(appIdentifier)) throw new Error('Android app is outside the provisioned scope');
    await this.#requireSession().launch(appIdentifier);
  }

  async captureFrameJpeg(): Promise<Buffer> {
    if (this.masked) throw new Error('Android capture is temporarily masked');
    try {
      const jpeg = await this.#requireSession().screenshotJpeg();
      if (!this.masked) return jpeg;
      jpeg.fill(0);
    } catch {
      throw new Error('Android capture is unavailable');
    }
    throw new Error('Android capture is temporarily masked');
  }

  async tapNormalized(point: NormalizedPoint): Promise<void> {
    const session = this.#requireSession();
    const pixel = normalizedToPixel(point, session.viewport);
    await session.touch('down', pixel);
    await session.touch('up', pixel);
  }

  async swipeNormalized(from: NormalizedPoint, to: NormalizedPoint, durationMs: number): Promise<void> {
    if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 2_000) {
      throw new RangeError('Invalid Android swipe duration');
    }
    const session = this.#requireSession();
    const start = normalizedToPixel(from, session.viewport);
    const end = normalizedToPixel(to, session.viewport);
    const steps = Math.max(1, Math.ceil(durationMs / 16));
    let current = start;
    await session.touch('down', start);
    try {
      for (let step = 1; step <= steps; step++) {
        await setTimeout(durationMs / steps);
        current = { x: Math.round(start.x + (end.x - start.x) * step / steps),
          y: Math.round(start.y + (end.y - start.y) * step / steps) };
        await session.touch('move', current);
      }
    } finally {
      await session.touch('up', current);
    }
  }

  async operatorInput(event: ConsoleToHubMessage['event']): Promise<void> {
    const session = this.#requireSession();
    if (event.kind === 'keyDown' || event.kind === 'keyUp' || event.kind === 'char') {
      if (event.text && event.kind !== 'keyUp' && isInputText(event.text)) {
        await session.sendText(event.text);
      } else if (event.kind !== 'char') {
        await session.key(event.key, event.kind === 'keyDown');
      }
      return;
    }
    if (!('x' in event) || event.kind === 'mouseWheel') return;
    const { width, height } = session.viewport;
    const point = { x: Math.max(0, Math.min(width - 1, Math.floor(event.x))),
      y: Math.max(0, Math.min(height - 1, Math.floor(event.y))) };
    if (event.kind === 'mousePressed' && !this.#pressed) {
      await session.touch('down', point);
      this.#pressed = point;
    } else if (event.kind === 'mouseMoved' && this.#pressed) {
      await session.touch('move', point);
      this.#pressed = point;
    } else if (event.kind === 'mouseReleased' && this.#pressed) {
      this.#pressed = undefined;
      await session.touch('up', point);
    }
  }

  async cancelPointer(): Promise<void> {
    const point = this.#pressed;
    this.#pressed = undefined;
    if (point) await this.#session?.touch('cancel', point);
  }

  async blindInjectText(options: Parameters<MobileDeviceDriver['blindInjectText']>[0]): Promise<void> {
    const expected = options.expectedAppIdentifier;
    if (this.#injecting || !expected || !this.#allowedApps.has(expected) ||
        !isInputText(options.text) || options.focusPoint !== undefined) {
      throw new Error('Android credential injection denied');
    }
    this.#injecting = true;
    try {
      const observed = await this.inspectLogin();
      if (observed?.appId !== expected || !observed.passwordFocused) {
        throw new Error();
      }
      const session = this.#requireSession();
      this.#maskedApp = expected;
      await session.sendText(options.text);
      if (options.pressEnterAfter) {
        await session.key('Enter', true);
        await session.key('Enter', false);
      }
    } catch {
      throw new Error('Android credential injection failed');
    } finally {
      this.#injecting = false;
      this.#maskUntil = Date.now() + 2_000;
    }
  }

  #requireSession(): AndroidTransport {
    if (!this.#session) throw new Error('Android device is offline');
    return this.#session;
  }
}

function isInputText(text: string): boolean {
  return typeof text === 'string' && /^[\x20-\x7e]{1,300}$/.test(text);
}

export function normalizedToPixel(point: NormalizedPoint, viewport: Viewport): Point {
  if (![point.xNorm, point.yNorm].every((value) => Number.isFinite(value) && value >= 0 && value <= 10_000) ||
      ![viewport.width, viewport.height].every((value) => Number.isInteger(value) && value > 0 && value <= 8_192)) {
    throw new RangeError('Invalid Android coordinate or viewport');
  }
  return { x: Math.round(point.xNorm * (viewport.width - 1) / 10_000),
    y: Math.round(point.yNorm * (viewport.height - 1) / 10_000) };
}
