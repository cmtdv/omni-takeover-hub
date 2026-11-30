import type { BoundingBox, BrowserAuthFieldKind, BrowserSecretFields, HubToSidecarMessage } from '@omni-hub/shared-types';
import type { CdpConnection } from './transport.js';

type HumanEvent = Extract<HubToSidecarMessage, { type: 'HUMAN_INPUT_EVENT' }>['event'];

export interface LoginField {
  kind: BrowserAuthFieldKind;
  selector: string;
  bounds: BoundingBox;
}

export interface PageIdentity {
  frameId: string;
  documentId: string;
  origin: string;
}

export class BrowserPage {
  constructor(private readonly cdp: CdpConnection) {}

  async identity(): Promise<PageIdentity | null> {
    const { frameTree: { frame } } = await this.cdp.send('Page.getFrameTree');
    try {
      const url = new URL(frame.url);
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== frame.securityOrigin) {
        return null;
      }
      return { frameId: frame.id, documentId: frame.loaderId, origin: url.origin };
    } catch {
      return null;
    }
  }

  async detect(identity: PageIdentity): Promise<LoginField[]> {
    const result = await this.#inspect(identity, null);
    return Array.isArray(result) ? result : [];
  }

  async fill(identity: PageIdentity, detected: LoginField[], fields: BrowserSecretFields, autoSubmit: boolean): Promise<boolean> {
    const result = await this.#inspect(identity, { detected, fields, autoSubmit });
    return result === true;
  }

  async #inspect(identity: PageIdentity, fill: FillRequest | null): Promise<unknown> {
    const { executionContextId } = await this.cdp.send('Page.createIsolatedWorld', {
      frameId: identity.frameId, worldName: 'omni-hub-auth',
    });
    if (fill) {
      const current = await this.identity();
      if (!current || current.documentId !== identity.documentId || current.origin !== identity.origin) {
        return false;
      }
    }
    const result = await this.cdp.send('Runtime.callFunctionOn', {
      executionContextId,
      functionDeclaration: inspectPage.toString(),
      arguments: [{ value: identity.origin }, { value: fill }],
      returnByValue: true,
      silent: true,
    });
    return result.exceptionDetails ? null : result.result.value;
  }

  async humanInput(event: HumanEvent, viewport: { width: number; height: number }): Promise<void> {
    if (event.kind === 'keyDown' || event.kind === 'keyUp' || event.kind === 'char') {
      if (typeof event.key !== 'string' || event.key.length < 1 || event.key.length > 64 ||
          (event.code !== undefined && (typeof event.code !== 'string' || event.code.length > 64)) ||
          (event.text !== undefined && (typeof event.text !== 'string' || event.text.length > 32)) ||
          (event.modifiers !== undefined && (!Number.isInteger(event.modifiers) || event.modifiers < 0 || event.modifiers > 15))) {
        throw new Error('Invalid keyboard event');
      }
      await this.cdp.send('Input.dispatchKeyEvent', {
        type: event.kind, key: event.key, code: event.code, text: event.text, modifiers: event.modifiers,
      });
      return;
    }
    if (!('x' in event) || !Number.isFinite(event.x) || !Number.isFinite(event.y) ||
        event.x < 0 || event.y < 0 || event.x >= viewport.width || event.y >= viewport.height) {
      throw new Error('Invalid pointer coordinates');
    }
    if (event.kind === 'mouseWheel') {
      if (!Number.isFinite(event.deltaX) || !Number.isFinite(event.deltaY) ||
          Math.abs(event.deltaX) > 10_000 || Math.abs(event.deltaY) > 10_000) {
        throw new Error('Invalid wheel event');
      }
      await this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: event.x, y: event.y, deltaX: event.deltaX, deltaY: event.deltaY,
      });
      return;
    }
    if ((event.kind !== 'mouseMoved' && event.kind !== 'mousePressed' && event.kind !== 'mouseReleased') ||
        (event.button !== undefined && !['left', 'right', 'middle'].includes(event.button))) {
      throw new Error('Invalid pointer event');
    }
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: event.kind, x: event.x, y: event.y, button: event.button ?? (event.kind === 'mouseMoved' ? 'none' : 'left'),
      buttons: event.kind === 'mouseReleased' ? 0
        : event.button === 'right' ? 2 : event.button === 'middle' ? 4 : event.button || event.kind === 'mousePressed' ? 1 : 0,
      clickCount: event.kind === 'mouseMoved' ? undefined : event.clickCount === 2 ? 2 : 1,
    });
  }
}

interface FillRequest {
  detected: LoginField[];
  fields: BrowserSecretFields;
  autoSubmit: boolean;
}

/** This function executes in the top-level Chromium document's isolated world. */
function inspectPage(expected: string, fill: FillRequest | null): LoginField[] | boolean {
  if (window.top !== window) {
    return false;
  }
  const originApi = (globalThis as typeof globalThis & {
    Origin?: { from(value: unknown): { opaque: boolean; isSameOrigin(other: unknown): boolean } };
  }).Origin;
  try {
    if (originApi) {
      const current = originApi.from(window);
      if (current.opaque || !current.isSameOrigin(originApi.from(expected))) {
        return false;
      }
    } else if (location.origin === 'null' || location.origin !== new URL(expected).origin) {
      return false;
    }
  } catch {
    return false;
  }

  const candidates: Array<{ field: LoginField; input: HTMLInputElement }> = [];
  const inputs = document.querySelectorAll('input');
  if (inputs.length > 2_000) {
    return false;
  }
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index];
    const tokens = input.autocomplete.toLowerCase().split(/\s+/);
    if (input.disabled || input.readOnly || input.type === 'hidden' || tokens.includes('new-password')) {
      continue;
    }
    const rect = input.getBoundingClientRect();
    const style = getComputedStyle(input);
    if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 ||
        rect.left >= innerWidth || rect.top >= innerHeight || style.visibility !== 'visible' || style.opacity === '0') {
      continue;
    }
    let kind: BrowserAuthFieldKind | undefined;
    if (input.type === 'password') {
      kind = 'password';
    } else if (tokens.includes('one-time-code')) {
      kind = 'totp';
    } else if (tokens.includes('username') || input.type === 'email' ||
        (input.type === 'text' && /^(user(name)?|email|login)$/i.test(input.name))) {
      kind = 'username';
    }
    if (kind) {
      candidates.push({ input, field: {
        kind, selector: `input:${index}`, bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      } });
    }
  }
  const passwords = candidates.filter(({ field }) => field.kind === 'password');
  const anchors = passwords.length ? passwords : candidates.filter(({ field }) => field.kind === 'totp');
  if (anchors.length !== 1) {
    return fill ? false : [];
  }
  const form = anchors[0].input.form;
  if (form && (new URL(form.action, document.baseURI).origin !== expected ||
    (form.target !== '' && form.target.toLowerCase() !== '_self'))) {
    return false;
  }
  const formControls = candidates.filter((candidate) => candidate.input.form === form);
  const counts = { username: 0, password: 0, totp: 0 };
  for (const { field } of formControls) {
    counts[field.kind]++;
  }
  const matching = formControls.filter(({ field }) => counts[field.kind] === 1);
  if (!fill) {
    return matching.map(({ field }) => field);
  }
  if (fill.autoSubmit && (!form || form.method.toLowerCase() !== 'post')) {
    return false;
  }
  const requested = Object.entries(fill.fields) as Array<[BrowserAuthFieldKind, string]>;
  const controls = requested.map(([kind, value]) => {
    const allowed = fill.detected.find((entry) => entry.kind === kind);
    const candidate = matching.find(({ field }) => field.kind === kind && field.selector === allowed?.selector);
    return { input: candidate?.input, value };
  });
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!setter || !controls.length || controls.some(({ input }) => !input)) {
    return false;
  }
  for (const { input, value } of controls) {
    if (!input?.isConnected || input.form !== form) {
      return false;
    }
    setter.call(input, value);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (fill.autoSubmit && form?.isConnected && form.method.toLowerCase() === 'post' &&
      new URL(form.action, document.baseURI).origin === expected) {
    form.requestSubmit();
  }
  return true;
}
