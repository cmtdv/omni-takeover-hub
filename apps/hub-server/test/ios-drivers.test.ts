import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Esp32HidCommand } from '@omni-hub/shared-types';
import {
  assertValidComPort,
  Esp32KvmChannel,
  IosEsp32KvmDriver,
  pixelToNormalized,
  type Esp32SerialLineTransport,
} from '../src/bridges/ios-kvm/esp32-kvm-driver.js';
import { IosWdaUsbDriver } from '../src/bridges/ios-wda/wda-driver.js';
import { HubDatabase } from '../src/db/index.js';
import { HubControl } from '../src/gateway/hub-control.js';

function createMemorySerialPair(options?: { bleConnected?: boolean; dropSeq?: number }) {
  const sent: Esp32HidCommand[] = [];
  const listeners = new Set<(line: string) => void>();
  const bleConnected = options?.bleConnected ?? true;

  const transport: Esp32SerialLineTransport = {
    async writeLine(line: string) {
      const parsed = JSON.parse(line) as Esp32HidCommand;
      sent.push(parsed);
      if (options?.dropSeq === parsed.seq) return;
      queueMicrotask(() => {
        const ok = bleConnected || parsed.cmd === 'PING' || parsed.cmd === 'STATUS' || parsed.cmd === 'CALIBRATE_SCREEN';
        const reply = JSON.stringify({
          seq: parsed.seq,
          ok,
          bleConnected,
          ...(ok ? {} : { error: 'ble_disconnected' }),
        });
        for (const fn of listeners) fn(reply);
      });
    },
    onLine(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      listeners.clear();
    },
  };

  return { transport, sent };
}

it('validates Windows COM port identifiers and deterministic normalized coordinate mapping', () => {
  expect(assertValidComPort('com7', 921_600)).toBe('COM7');
  expect(() => assertValidComPort('COM0')).toThrow(/Invalid Windows COM port/);
  expect(() => assertValidComPort('\\\\.\\COM3')).toThrow(/Invalid Windows COM port/);
  expect(() => assertValidComPort('COM3', 9600)).toThrow(/Unsupported ESP32 KVM baud rate/);

  expect(pixelToNormalized(0, 0, { width: 1001, height: 2001 })).toEqual({ xNorm: 0, yNorm: 0 });
  expect(pixelToNormalized(500, 1000, { width: 1001, height: 2001 })).toEqual({ xNorm: 5000, yNorm: 5000 });
  expect(pixelToNormalized(9999, 9999, { width: 1001, height: 2001 })).toEqual({ xNorm: 10000, yNorm: 10000 });
});

it('drives ESP32 BLE HID KVM commands deterministically without leaking sensitive text in errors', async () => {
  const { transport, sent } = createMemorySerialPair();
  const driver = new IosEsp32KvmDriver('iphone-kvm-1', { width: 1179, height: 2556 }, async () => transport);

  await driver.connect();
  expect(sent.map((c) => c.cmd)).toEqual(['PING', 'CALIBRATE_SCREEN']);

  await driver.operatorInput({ kind: 'mousePressed', x: 589, y: 1278, button: 'left' });
  await driver.operatorInput({ kind: 'mouseMoved', x: 600, y: 1300, button: 'left' });
  await driver.operatorInput({ kind: 'mouseReleased', x: 600, y: 1300, button: 'left' });
  await driver.operatorInput({ kind: 'keyDown', key: ' ', modifiers: 4 });
  await driver.operatorInput({ kind: 'keyDown', key: 'a', text: 'a', modifiers: 0 });

  expect(sent.slice(2)).toEqual([
    { cmd: 'POINTER_BUTTON', seq: 3, action: 'down', point: { xNorm: 5000, yNorm: 5002 }, button: 'left' },
    { cmd: 'POINTER_BUTTON', seq: 4, action: 'move', point: { xNorm: 5093, yNorm: 5088 }, button: 'left' },
    { cmd: 'POINTER_BUTTON', seq: 5, action: 'up', point: { xNorm: 5093, yNorm: 5088 }, button: 'left' },
    { cmd: 'HOTKEY', seq: 6, modifiers: ['CMD'], key: 'SPACE' },
    { cmd: 'KEY_TEXT', seq: 7, text: 'a', sensitive: true },
  ]);

  await expect(driver.blindInjectText()).rejects.toThrow(/verified app context/);
  await driver.disconnect();

  // Timeout error must never include sensitive keystroke payload
  const secretSample = 'S3cr3tKvmInput!99';
  const timeoutPair = createMemorySerialPair({ dropSeq: 1 });
  const channel = new Esp32KvmChannel(timeoutPair.transport, 25);
  let message = '';
  try {
    await channel.send({ cmd: 'KEY_TEXT', text: secretSample, sensitive: true });
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  } finally {
    await channel.close();
  }
  expect(message).toContain('KEY_TEXT');
  expect(message).not.toContain(secretSample);
});

it('integrates IosEsp32KvmDriver with HubControl takeover leases and pointer cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omni-ios-kvm-hub-'));
  const dbPath = join(dir, 'hub.sqlite');
  const db = new HubDatabase(dbPath);
  const { transport, sent } = createMemorySerialPair();
  const driver = new IosEsp32KvmDriver('ios-kvm-desk', { width: 1000, height: 2000 }, async () => transport);
  const control = new HubControl(db, { resolve: async () => null });

  try {
    await driver.connect();
    const sink = control.attachIosKvm({
      deviceId: 'ios-kvm-desk',
      name: 'Desk iPhone KVM',
      width: 1000,
      height: 2000,
      transport: 'airplay-uxplay',
    }, driver);

    sink.publish(Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xd9]));
    expect(control.sessions.getDevice('ios-kvm-desk')?.state).toBe('AGENT_ACTIVE');

    const lease = control.acquire('ios-kvm-desk', 'op-1', 'manual', 15_000);
    expect(lease).not.toBeNull();
    expect(control.sessions.getDevice('ios-kvm-desk')?.state).toBe('HUMAN_TAKEOVER');

    await driver.operatorInput({ kind: 'mousePressed', x: 500, y: 1000, button: 'left' });
    expect(control.release({ deviceId: 'ios-kvm-desk', leaseId: lease!.leaseId, operatorId: 'op-1' }, true)).toBe(true);
    // Allow queued cancelPointer on release to flush
    await new Promise((r) => setTimeout(r, 15));
    expect(sent.some((cmd) => cmd.cmd === 'POINTER_BUTTON' && cmd.action === 'cancel')).toBe(true);
  } finally {
    control.close();
    await driver.disconnect();
    db.close();
    await rm(dbPath, { force: true });
    await rm(`${dbPath}-wal`, { force: true });
    await rm(`${dbPath}-shm`, { force: true });
    await rmdir(dir);
  }
});

it('enforces loopback endpoint, allowed bundleId scope, secure field check, and 2s mask in IosWdaUsbDriver', async () => {
  expect(() => new IosWdaUsbDriver({
    deviceId: 'ios-wda-1',
    endpoint: 'http://192.168.1.25:8100',
    sessionId: 'sess-1',
    viewport: { width: 393, height: 852 },
    allowedApps: ['com.example.app'],
  })).toThrow(/loopback/);

  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let activeType = 'XCUIElementTypeSecureTextField';
  const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, body });

    if (url.pathname === '/status') return Response.json({ value: { ready: true } });
    if (url.pathname.endsWith('/wda/activeAppInfo')) return Response.json({ value: { bundleId: 'com.example.app' } });
    if (url.pathname.endsWith('/element/active')) return Response.json({ value: { ELEMENT: 'el-1' } });
    if (url.pathname.endsWith('/attribute/type')) return Response.json({ value: activeType });
    if (url.pathname === '/screenshot') return Response.json({ value: Buffer.from('jpeg-bytes').toString('base64') });
    return Response.json({ value: {} });
  }) as unknown as typeof fetch;

  const wda = new IosWdaUsbDriver({
    deviceId: 'ios-wda-1',
    endpoint: 'http://127.0.0.1:8100',
    sessionId: 'sess_01',
    viewport: { width: 393, height: 852 },
    allowedApps: ['com.example.app'],
    fetchImpl: mockFetch,
  });

  await wda.connect();
  await expect(wda.launchApp('com.untrusted.app')).rejects.toThrow(/outside the provisioned scope/);
  await wda.launchApp('com.example.app');

  const secret = 'WdaTestSecret#42';
  await wda.blindInjectText({
    text: secret,
    expectedAppIdentifier: 'com.example.app',
    pressEnterAfter: true,
  });
  expect(wda.masked).toBe(true);
  await expect(wda.captureFrameJpeg()).rejects.toThrow(/masked/);

  activeType = 'XCUIElementTypeTextField';
  let deniedMsg = '';
  try {
    await wda.blindInjectText({ text: secret, expectedAppIdentifier: 'com.example.app' });
  } catch (err) {
    deniedMsg = err instanceof Error ? err.message : String(err);
  }
  expect(deniedMsg).not.toContain(secret);
  expect(calls.some((c) => c.path.endsWith('/wda/keys'))).toBe(true);
});
