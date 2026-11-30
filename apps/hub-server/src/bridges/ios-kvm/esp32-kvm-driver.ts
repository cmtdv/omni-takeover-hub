import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { ConsoleToHubMessage, Esp32HidAck, Esp32HidCommand, MobileDeviceDriver, NormalizedPoint } from '@omni-hub/shared-types';
import { hostEnvironment } from '../host-environment.js';

const execFileAsync = promisify(execFile);
const maxAckLineBytes = 4_096;

export interface Esp32SerialLineTransport {
  writeLine(line: string): Promise<void>;
  onLine(listener: (line: string) => void): () => void;
  close(): Promise<void>;
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
export type Esp32CommandPayload = DistributiveOmit<Esp32HidCommand, 'seq'>;

export function assertValidComPort(comPort: string, baudRate = 921_600): string {
  const normalized = comPort.trim().toUpperCase();
  if (!/^COM[1-9][0-9]{0,2}$/.test(normalized)) {
    throw new Error('Invalid Windows COM port identifier');
  }
  if (!Number.isInteger(baudRate) || ![115_200, 230_400, 460_800, 921_600].includes(baudRate)) {
    throw new Error('Unsupported ESP32 KVM baud rate');
  }
  return normalized;
}

/**
 * Opens a Windows COM port using built-in `mode.com` configuration and native `\\.\COMx` handles,
 * avoiding native C++ addon compilation requirements on Windows 11.
 */
export async function openWindowsComTransport(comPort: string, baudRate = 921_600): Promise<Esp32SerialLineTransport> {
  if (process.platform !== 'win32') {
    throw new Error('Direct COM port transport requires Windows');
  }
  const port = assertValidComPort(comPort, baudRate);
  await execFileAsync('mode.com', [port, `BAUD=${baudRate}`, 'PARITY=N', 'DATA=8', 'STOP=1', 'to=off', 'xon=off', 'dtr=on', 'rts=on'], {
    env: hostEnvironment(),
    windowsHide: true,
    timeout: 5_000,
  });

  const devicePath = `\\\\.\\${port}`;
  const readHandle = await open(devicePath, 'r');
  const writeHandle = await open(devicePath, 'w');
  const reader = createReadStream('', { fd: readHandle.fd, autoClose: true });
  const writer = createWriteStream('', { fd: writeHandle.fd, autoClose: true });
  const listeners = new Set<(line: string) => void>();
  let remainder = '';

  reader.on('data', (chunk: Buffer | string) => {
    remainder += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (remainder.length > maxAckLineBytes * 4) {
      remainder = '';
      return;
    }
    let newline = remainder.indexOf('\n');
    while (newline !== -1) {
      const line = remainder.slice(0, newline).replace(/\r$/, '');
      remainder = remainder.slice(newline + 1);
      if (line.length > 0 && line.length <= maxAckLineBytes) {
        for (const listener of listeners) listener(line);
      }
      newline = remainder.indexOf('\n');
    }
  });
  reader.on('error', () => {});
  writer.on('error', () => {});

  return {
    writeLine: (line: string) => new Promise<void>((resolve, reject) => {
      writer.write(`${line}\n`, 'utf8', (error) => (error ? reject(new Error('ESP32 serial write failed')) : resolve()));
    }),
    onLine: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: async () => {
      listeners.clear();
      reader.destroy();
      writer.destroy();
      await Promise.allSettled([readHandle.close(), writeHandle.close()]);
    },
  };
}

export class Esp32KvmChannel {
  #seq = 0;
  #pending = new Map<number, { resolve: (ack: Esp32HidAck) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  #unsubscribe: (() => void) | undefined;
  #closed = false;

  constructor(
    private readonly transport: Esp32SerialLineTransport,
    private readonly commandTimeoutMs = 2_000,
  ) {
    this.#unsubscribe = transport.onLine((line) => this.#handleLine(line));
  }

  async send(payload: Esp32CommandPayload): Promise<Esp32HidAck> {
    if (this.#closed) {
      throw new Error('ESP32 KVM channel is closed');
    }
    const seq = ++this.#seq;
    const command = { ...payload, seq } as Esp32HidCommand;
    const serialized = JSON.stringify(command);

    return new Promise<Esp32HidAck>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(seq);
        reject(new Error(`ESP32 KVM command timed out (${payload.cmd})`));
      }, this.commandTimeoutMs);
      timer.unref();

      this.#pending.set(seq, { resolve, reject, timer });
      this.transport.writeLine(serialized).catch(() => {
        clearTimeout(timer);
        this.#pending.delete(seq);
        reject(new Error(`ESP32 KVM write failed (${payload.cmd})`));
      });
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe?.();
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('ESP32 KVM channel closed'));
    }
    this.#pending.clear();
    await this.transport.close();
  }

  #handleLine(line: string): void {
    try {
      const parsed = JSON.parse(line) as Partial<Esp32HidAck>;
      if (typeof parsed.seq !== 'number' || typeof parsed.ok !== 'boolean' || typeof parsed.bleConnected !== 'boolean') {
        return;
      }
      const pending = this.#pending.get(parsed.seq);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pending.delete(parsed.seq);
      if (!parsed.ok) {
        pending.reject(new Error(`ESP32 KVM command rejected (${parsed.error ?? 'device_error'})`));
        return;
      }
      pending.resolve({
        seq: parsed.seq,
        ok: true,
        bleConnected: parsed.bleConnected,
      });
    } catch {
      // Ignore malformed serial noise without echoing wire contents.
    }
  }
}

function assertNormalizedPoint(point: NormalizedPoint): NormalizedPoint {
  if (!Number.isFinite(point.xNorm) || !Number.isFinite(point.yNorm) ||
      point.xNorm < 0 || point.xNorm > 10_000 || point.yNorm < 0 || point.yNorm > 10_000) {
    throw new RangeError('Invalid normalized HID coordinate');
  }
  return { xNorm: Math.round(point.xNorm), yNorm: Math.round(point.yNorm) };
}

export function pixelToNormalized(x: number, y: number, viewport: { width: number; height: number }): NormalizedPoint {
  if (!Number.isInteger(viewport.width) || !Number.isInteger(viewport.height) || viewport.width <= 1 || viewport.height <= 1) {
    throw new RangeError('Invalid KVM viewport');
  }
  const clampedX = Math.max(0, Math.min(viewport.width - 1, Math.floor(x)));
  const clampedY = Math.max(0, Math.min(viewport.height - 1, Math.floor(y)));
  return {
    xNorm: Math.round((clampedX * 10_000) / (viewport.width - 1)),
    yNorm: Math.round((clampedY * 10_000) / (viewport.height - 1)),
  };
}

function isPrintableAscii(text: string): boolean {
  return typeof text === 'string' && /^[\x20-\x7e]{1,300}$/.test(text);
}

/**
 * Standard deterministic USB-to-BLE HID KVM driver for operator-controlled iOS takeover.
 * Forwards authenticated human pointer/keyboard actions 1:1 without trajectory spoofing.
 */
export class IosEsp32KvmDriver implements MobileDeviceDriver {
  readonly kind = 'ios-phone' as const;
  readonly backendName = 'ios-esp32-ble-hid' as const;
  #channel: Esp32KvmChannel | undefined;
  #latestFrame: Buffer | undefined;
  #pressed: NormalizedPoint | undefined;
  #connected = false;

  constructor(
    readonly deviceId: string,
    readonly viewport: { width: number; height: number },
    private readonly openTransport: () => Promise<Esp32SerialLineTransport>,
  ) {
    if (!Number.isInteger(viewport.width) || viewport.width < 16 || viewport.width > 4_096 ||
        !Number.isInteger(viewport.height) || viewport.height < 16 || viewport.height > 4_096) {
      throw new RangeError('Invalid iOS KVM viewport dimensions');
    }
  }

  get connected(): boolean {
    return this.#connected;
  }

  updateFrame(jpeg: Buffer): void {
    this.#latestFrame = Buffer.from(jpeg);
  }

  async connect(): Promise<void> {
    if (this.#channel) return;
    const transport = await this.openTransport();
    const channel = new Esp32KvmChannel(transport);
    try {
      await channel.send({ cmd: 'PING' });
      await channel.send({
        cmd: 'CALIBRATE_SCREEN',
        logicalWidth: this.viewport.width,
        logicalHeight: this.viewport.height,
      });
      this.#channel = channel;
      this.#connected = true;
    } catch (error) {
      await channel.close().catch(() => {});
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.#connected = false;
    this.#pressed = undefined;
    const channel = this.#channel;
    this.#channel = undefined;
    await channel?.close();
  }

  async launchApp(appIdentifier: string): Promise<void> {
    if (!isPrintableAscii(appIdentifier) || appIdentifier.length > 80) {
      throw new Error('Invalid application search label');
    }
    const channel = this.#requireChannel();
    await channel.send({ cmd: 'HOTKEY', modifiers: ['CMD'], key: 'SPACE' });
    await channel.send({ cmd: 'KEY_TEXT', text: appIdentifier, sensitive: false, pressEnterAfter: true });
  }

  async captureFrameJpeg(): Promise<Buffer> {
    if (!this.#latestFrame) {
      throw new Error('iOS KVM video frame is unavailable');
    }
    return Buffer.from(this.#latestFrame);
  }

  async tapNormalized(point: NormalizedPoint): Promise<void> {
    await this.#requireChannel().send({ cmd: 'ABS_TAP', point: assertNormalizedPoint(point) });
  }

  async swipeNormalized(from: NormalizedPoint, to: NormalizedPoint, durationMs: number): Promise<void> {
    if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 5_000) {
      throw new RangeError('Invalid swipe duration');
    }
    await this.#requireChannel().send({
      cmd: 'LINEAR_SWIPE',
      from: assertNormalizedPoint(from),
      to: assertNormalizedPoint(to),
      durationMs,
    });
  }

  async operatorInput(event: ConsoleToHubMessage['event']): Promise<void> {
    const channel = this.#requireChannel();
    if (event.kind === 'keyDown' || event.kind === 'keyUp' || event.kind === 'char') {
      const mods = event.modifiers ?? 0;
      const modifierNames: Array<'CMD' | 'CTRL' | 'ALT' | 'SHIFT'> = [];
      if (mods & 1) modifierNames.push('ALT');
      if (mods & 2) modifierNames.push('CTRL');
      if (mods & 4) modifierNames.push('CMD');
      if (mods & 8) modifierNames.push('SHIFT');

      if (event.kind === 'keyDown' && (mods & (1 | 2 | 4)) !== 0 && /^[A-Za-z0-9 ]$/.test(event.key)) {
        await channel.send({
          cmd: 'HOTKEY',
          modifiers: modifierNames,
          key: event.key === ' ' ? 'SPACE' : event.key.toUpperCase(),
        });
        return;
      }
      if (event.text && event.kind !== 'keyUp' && isPrintableAscii(event.text)) {
        await channel.send({ cmd: 'KEY_TEXT', text: event.text, sensitive: true });
      } else if (event.kind !== 'char' && /^[A-Za-z0-9_]{1,24}$/.test(event.key)) {
        await channel.send({ cmd: 'KEY_EVENT', action: event.kind === 'keyDown' ? 'down' : 'up', key: event.key });
      }
      return;
    }

    if (!('x' in event) || event.kind === 'mouseWheel') return;
    const point = pixelToNormalized(event.x, event.y, this.viewport);
    const button = event.button ?? 'left';
    if (event.kind === 'mousePressed' && !this.#pressed) {
      this.#pressed = point;
      await channel.send({ cmd: 'POINTER_BUTTON', action: 'down', point, button });
    } else if (event.kind === 'mouseMoved' && this.#pressed) {
      this.#pressed = point;
      await channel.send({ cmd: 'POINTER_BUTTON', action: 'move', point, button });
    } else if (event.kind === 'mouseReleased' && this.#pressed) {
      this.#pressed = undefined;
      await channel.send({ cmd: 'POINTER_BUTTON', action: 'up', point, button });
    }
  }

  async cancelPointer(): Promise<void> {
    const active = this.#pressed;
    this.#pressed = undefined;
    if (active && this.#channel) {
      await this.#channel.send({ cmd: 'POINTER_BUTTON', action: 'cancel', point: active }).catch(() => {});
    }
  }

  /**
   * Unattended background app-level blind injection is disabled on agentless hardware KVM
   * because the host cannot cryptographically verify the foreground iOS bundle identifier
   * without an on-device accessibility agent (WDA).
   */
  async blindInjectText(): Promise<void> {
    throw new Error('Unattended blind injection requires a verified app context (use operator KVM takeover or WDA driver)');
  }

  #requireChannel(): Esp32KvmChannel {
    if (!this.#channel || !this.#connected) {
      throw new Error('iOS ESP32 KVM device is offline');
    }
    return this.#channel;
  }
}
