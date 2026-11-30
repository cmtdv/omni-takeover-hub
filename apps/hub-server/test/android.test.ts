import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { AndroidScrcpyDriver, normalizedToPixel } from '../src/bridges/android/android-driver.js';
import { parseAdbDevices } from '../src/bridges/android/discovery.js';
import { AndroidVideoFramer } from '../src/bridges/android/h264.js';
import { UiAutomator2Probe } from '../src/bridges/android/ui-automator.js';

const appId = 'com.example.fixture';
const viewport = { width: 720, height: 1280 };
const closures: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const close of closures.splice(0)) close();
});

it('parses USB and wireless ADB transport metadata without equating unauthorized and online devices', () => {
  const snapshot = parseAdbDevices(
    'List of devices attached\r\nSERIAL123 device product:lab model:Pixel transport_id:2\r\n' +
    '192.168.1.50:5555 device product:lab transport_id:3\r\nUNKNOWN unauthorized transport_id:4\r\n',
  );
  expect(snapshot.map(({ serial, state, transportId }) => [serial, state, transportId])).toEqual([
    ['SERIAL123', 'device', 2n], ['192.168.1.50:5555', 'device', 3n], ['UNKNOWN', 'unauthorized', 4n],
  ]);
});

it('normalizes touch coordinates within the current encoded viewport', () => {
  expect(normalizedToPixel({ xNorm: 0, yNorm: 0 }, viewport)).toEqual({ x: 0, y: 0 });
  expect(normalizedToPixel({ xNorm: 10_000, yNorm: 10_000 }, viewport)).toEqual({ x: 719, y: 1279 });
  expect(normalizedToPixel({ xNorm: 5000, yNorm: 5000 }, viewport)).toEqual({ x: 360, y: 640 });
  expect(() => normalizedToPixel({ xNorm: -1, yNorm: 0 }, viewport)).toThrow(RangeError);
});

it('prefixes H.264 IDR packets with the advertised Annex B parameter sets', () => {
  const framer = new AndroidVideoFramer('fixture-device');
  const settings = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 0x80, 0, 0, 1, 0x68, 1]);
  const keyframe = Buffer.from([0, 0, 0, 1, 0x65, 21]);
  expect(framer.accept({ type: 'configuration', data: settings }, viewport)).toBeNull();
  const frame = framer.accept({ type: 'data', pts: 23n, keyframe: true, data: keyframe }, viewport);
  expect(frame).toMatchObject({ deviceId: 'fixture-device', codec: 'avc1.64001f', viewport, keyframe: true, timestampUs: 23 });
  expect(Buffer.from(frame!.dataBase64, 'base64')).toEqual(Buffer.concat([settings, keyframe]));
});

it('checks the focused field, masks video, and keeps credentials out of errors and diagnostics', async () => {
  const credential = 'fixture! secret %';
  let state = { appId, passwordFocused: false };
  const sendText = vi.fn(async (_text: string) => { throw new Error(credential); });
  const touch = vi.fn(async () => {});
  const driver = new AndroidScrcpyDriver({
    deviceId: 'fixture-device', allowedApps: [appId], probe: { observe: async () => state },
    openTransport: async () => ({
      viewport, sendText, touch, key: async () => {}, launch: async () => {},
      screenshotJpeg: async () => Buffer.from('jpeg'), close: async () => {}, watch() {},
    }),
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await driver.connect();
  await expect(driver.blindInjectText({ text: credential, expectedAppIdentifier: appId }))
    .rejects.toThrow(/^Android credential injection failed$/);
  expect(sendText).not.toHaveBeenCalled();
  state = { appId, passwordFocused: true };
  await expect(driver.blindInjectText({ text: credential, expectedAppIdentifier: 'com.example.elsewhere' }))
    .rejects.toThrow(/^Android credential injection denied$/);
  expect(sendText).not.toHaveBeenCalled();
  await expect(driver.blindInjectText({ text: credential, expectedAppIdentifier: appId }))
    .rejects.toThrow(/^Android credential injection failed$/);
  expect(sendText).toHaveBeenCalledExactlyOnceWith(credential);
  expect(driver.masked).toBe(true);
  await expect(driver.captureFrameJpeg()).rejects.toThrow('temporarily masked');
  expect(log).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
  await driver.tapNormalized({ xNorm: 10_000, yNorm: 0 });
  expect(touch.mock.calls).toEqual([['down', { x: 719, y: 0 }], ['up', { x: 719, y: 0 }]]);
  await driver.disconnect();
});

it('binds a UIAutomator2 session to the provisioned serial and rejects a foreground change', async () => {
  const requests: Array<{ url?: string; body: string }> = [];
  let packages: string[] = [appId, appId];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      const value = req.url?.endsWith('/execute/sync') ? packages.shift()
        : req.url?.endsWith('/elements') ? [{ 'element-6066-11e4-a52e-4f735466cecf': 'fixture-field' }]
          : { 'appium:udid': 'SERIAL123' };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ value }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closures.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const origin = `http://127.0.0.1:${address.port}`;
  const probe = new UiAutomator2Probe(origin, 'fixture-session', 'SERIAL123');
  await expect(probe.observe()).resolves.toEqual({ appId, passwordFocused: true });
  expect(requests[0].url).toBe('/session/fixture-session/appium/capabilities');
  expect(requests.some(({ body }) => body.includes("@password='true'") && body.includes("@focused='true'"))).toBe(true);
  expect(requests.some(({ url }) => url?.includes('source'))).toBe(false);
  packages = [appId, 'com.example.elsewhere'];
  await expect(probe.observe()).resolves.toBeNull();
  await expect(new UiAutomator2Probe(origin, 'fixture-session', 'UNKNOWN').observe()).resolves.toBeNull();
});
