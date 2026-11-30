import { verifiedTargetIdentifier } from '../../policy/auth-target.js';

export interface AndroidLoginObservation {
  appId: string;
  passwordFocused: boolean;
}

export interface AndroidLoginProbe {
  observe(): Promise<AndroidLoginObservation | null>;
}

/** Only query package identity and whether a focused password field exists. */
export class UiAutomator2Probe implements AndroidLoginProbe {
  readonly #session: URL;
  #verified = false;

  constructor(endpoint: string, sessionId: string, private readonly serial: string) {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash || !/^[\w-]{1,128}$/.test(sessionId)) {
      throw new Error('UIAutomator2 requires a provisioned loopback session');
    }
    const base = url.pathname.replace(/\/$/, '');
    this.#session = new URL(`${base}/session/${sessionId}/`, url);
  }

  async observe(): Promise<AndroidLoginObservation | null> {
    try {
      if (!this.#verified) {
        const info = await this.#request('appium/capabilities').catch((error: unknown) => {
          if (error instanceof ProbeHttpError && (error.status === 404 || error.status === 405)) {
            return this.#request('');
          }
          throw error;
        });
        const capabilities = info.value as { 'appium:udid'?: string; udid?: string; capabilities?: Record<string, string> };
        const actual = capabilities?.['appium:udid'] ?? capabilities?.udid ??
          capabilities?.capabilities?.['appium:udid'] ?? capabilities?.capabilities?.udid;
        if (actual !== this.serial) {
          return null;
        }
        this.#verified = true;
      }
      const appId = await this.#package();
      if (!appId) return null;
      const located = await this.#request('elements', {
        using: 'xpath', value: `//*[@package='${appId}' and @password='true' and @focused='true' and @enabled='true']`,
      });
      const current = await this.#package();
      return current === appId && Array.isArray(located.value)
        ? { appId, passwordFocused: located.value.length === 1 } : null;
    } catch {
      this.#verified = false;
      return null;
    }
  }

  async #package(): Promise<string | null> {
    const response = await this.#request('execute/sync', { script: 'mobile: getCurrentPackage', args: [] });
    return typeof response.value === 'string' ? verifiedTargetIdentifier({ kind: 'mobile', appId: response.value }) : null;
  }

  async #request(path: string, body?: Record<string, unknown>): Promise<{ value: unknown }> {
    const url = new URL(path, this.#session);
    if (!path) url.pathname = url.pathname.replace(/\/$/, '');
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(2_000), redirect: 'error',
    });
    if (!response.ok) throw new ProbeHttpError(response.status);
    return await response.json() as { value: unknown };
  }
}

class ProbeHttpError extends Error {
  constructor(readonly status: number) {
    super('UIAutomator2 probe failed');
  }
}
