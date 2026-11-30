import type { ConsoleToHubMessage, MobileDeviceDriver, NormalizedPoint } from '@omni-hub/shared-types';
import { normalizedToPixel } from '../android/android-driver.js';

export interface WdaSessionOptions {
  deviceId: string;
  endpoint: string; // Must be loopback http://127.0.0.1:<port>
  sessionId: string;
  viewport: { width: number; height: number };
  allowedApps: readonly string[];
  fetchImpl?: typeof fetch;
}

export interface WdaForegroundObservation {
  bundleId: string;
  secureFieldFocused: boolean;
}

function assertLoopbackWdaEndpoint(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')) {
    throw new Error('WDA endpoint must be bound to local loopback');
  }
  return url;
}

function isPrintableAscii(text: string): boolean {
  return typeof text === 'string' && /^[\x20-\x7e]{1,300}$/.test(text);
}

/**
 * Optional local USB WebDriverAgent driver (`TASK-10`) implementing `MobileDeviceDriver`
 * for authorized iOS test devices forwarded over loopback `pymobiledevice3` / `usbmuxd`.
 */
export class IosWdaUsbDriver implements MobileDeviceDriver {
  readonly deviceId: string;
  readonly kind = 'ios-phone' as const;
  readonly backendName = 'ios-wda-usb' as const;
  readonly viewport: { width: number; height: number };
  readonly #baseUrl: URL;
  readonly #sessionId: string;
  readonly #allowedApps: Set<string>;
  readonly #fetch: typeof fetch;
  #connected = false;
  #injecting = false;
  #maskUntil = 0;

  constructor(options: WdaSessionOptions) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.sessionId)) {
      throw new Error('Invalid WDA session identifier');
    }
    if (!Number.isInteger(options.viewport.width) || options.viewport.width < 16 || options.viewport.width > 4_096 ||
        !Number.isInteger(options.viewport.height) || options.viewport.height < 16 || options.viewport.height > 4_096) {
      throw new RangeError('Invalid WDA viewport dimensions');
    }
    this.deviceId = options.deviceId;
    this.viewport = { ...options.viewport };
    this.#baseUrl = assertLoopbackWdaEndpoint(options.endpoint);
    this.#sessionId = options.sessionId;
    this.#allowedApps = new Set(options.allowedApps);
    this.#fetch = options.fetchImpl ?? fetch;
  }

  get masked(): boolean {
    return this.#injecting || Date.now() < this.#maskUntil;
  }

  permitsApp(bundleId: string): boolean {
    return this.#allowedApps.has(bundleId);
  }

  async connect(): Promise<void> {
    await this.#request('GET', '/status');
    this.#connected = true;
  }

  async disconnect(): Promise<void> {
    this.#connected = false;
  }

  async inspectForeground(): Promise<WdaForegroundObservation | null> {
    this.#requireConnected();
    const appInfo = await this.#request<{ value?: { bundleId?: string } }>(
      'GET', `/session/${this.#sessionId}/wda/activeAppInfo`,
    );
    const bundleId = appInfo.value?.bundleId;
    if (!bundleId || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(bundleId)) {
      return null;
    }
    const activeElement = await this.#request<{ value?: { ELEMENT?: string } }>(
      'GET', `/session/${this.#sessionId}/element/active`,
    ).catch(() => ({ value: undefined }));
    const elementId = activeElement.value?.ELEMENT;
    let secureFieldFocused = false;
    if (elementId && /^[A-Za-z0-9._:-]{1,128}$/.test(elementId)) {
      const attr = await this.#request<{ value?: string }>(
        'GET', `/session/${this.#sessionId}/element/${encodeURIComponent(elementId)}/attribute/type`,
      ).catch(() => ({ value: '' }));
      secureFieldFocused = attr.value === 'XCUIElementTypeSecureTextField';
    }
    return { bundleId, secureFieldFocused };
  }

  async launchApp(appIdentifier: string): Promise<void> {
    this.#requireConnected();
    if (!this.#allowedApps.has(appIdentifier)) {
      throw new Error('iOS app is outside the provisioned scope');
    }
    await this.#request('POST', `/session/${this.#sessionId}/wda/apps/launch`, { bundleId: appIdentifier });
  }

  async captureFrameJpeg(): Promise<Buffer> {
    this.#requireConnected();
    if (this.masked) {
      throw new Error('iOS WDA capture is temporarily masked');
    }
    const res = await this.#request<{ value?: string }>('GET', '/screenshot');
    if (typeof res.value !== 'string' || !res.value.length || this.masked) {
      throw new Error('iOS WDA screenshot unavailable');
    }
    return Buffer.from(res.value, 'base64');
  }

  async tapNormalized(point: NormalizedPoint): Promise<void> {
    this.#requireConnected();
    const pixel = normalizedToPixel(point, this.viewport);
    await this.#request('POST', `/session/${this.#sessionId}/wda/tap`, { x: pixel.x, y: pixel.y });
  }

  async swipeNormalized(from: NormalizedPoint, to: NormalizedPoint, durationMs: number): Promise<void> {
    this.#requireConnected();
    if (!Number.isInteger(durationMs) || durationMs < 50 || durationMs > 5_000) {
      throw new RangeError('Invalid WDA swipe duration');
    }
    const start = normalizedToPixel(from, this.viewport);
    const end = normalizedToPixel(to, this.viewport);
    await this.#request('POST', `/session/${this.#sessionId}/wda/dragfromtoforduration`, {
      fromX: start.x,
      fromY: start.y,
      toX: end.x,
      toY: end.y,
      duration: Number((durationMs / 1000).toFixed(3)),
    });
  }

  async operatorInput(event: ConsoleToHubMessage['event']): Promise<void> {
    this.#requireConnected();
    if (event.kind === 'keyDown' && event.text && isPrintableAscii(event.text)) {
      await this.#request('POST', `/session/${this.#sessionId}/wda/keys`, { value: Array.from(event.text) });
      return;
    }
    if (event.kind === 'mouseReleased' && 'x' in event) {
      const x = Math.max(0, Math.min(this.viewport.width - 1, Math.floor(event.x)));
      const y = Math.max(0, Math.min(this.viewport.height - 1, Math.floor(event.y)));
      await this.#request('POST', `/session/${this.#sessionId}/wda/tap`, { x, y });
    }
  }

  async blindInjectText(options: Parameters<MobileDeviceDriver['blindInjectText']>[0]): Promise<void> {
    this.#requireConnected();
    const expected = options.expectedAppIdentifier;
    if (this.#injecting || !expected || !this.#allowedApps.has(expected) ||
        !isPrintableAscii(options.text) || options.focusPoint !== undefined) {
      throw new Error('iOS WDA credential injection denied');
    }
    this.#injecting = true;
    try {
      const fg = await this.inspectForeground();
      if (fg?.bundleId !== expected || !fg.secureFieldFocused) {
        throw new Error('Foreground secure field mismatch');
      }
      const chars = Array.from(options.text);
      if (options.pressEnterAfter) chars.push('\n');
      await this.#request('POST', `/session/${this.#sessionId}/wda/keys`, { value: chars });
    } catch {
      throw new Error('iOS WDA credential injection failed');
    } finally {
      this.#injecting = false;
      this.#maskUntil = Date.now() + 2_000;
    }
  }

  #requireConnected(): void {
    if (!this.#connected) {
      throw new Error('iOS WDA session is offline');
    }
  }

  async #request<T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const target = new URL(path, this.#baseUrl);
    const response = await this.#fetch(target, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) {
      throw new Error(`WDA HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }
}
