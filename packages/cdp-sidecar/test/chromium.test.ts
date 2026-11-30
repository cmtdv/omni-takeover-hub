import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { SidecarToHubMessage } from '@omni-hub/shared-types';
import { AgentPauseGate, CdpSidecar, sealBrowserSecret } from '../src/index.js';
import { cdpPageUrl, CdpConnection, openSocket } from '../src/transport.js';

const chromium = [
  process.env.OMNI_TEST_CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((value): value is string => Boolean(value && existsSync(value)));

const token = 'test-hub-token';
const agentGate = new AgentPauseGate();
const deviceId = 'test-device';
const fixtures = { username: 'tester@example.invalid', password: 'test-password', totp: '314159' };
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  const outcomes = await Promise.allSettled(cleanup.splice(0).reverse().map(async (dispose) => dispose()));
  for (const result of outcomes) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Test HTTP port unavailable');
  }
  return `http://127.0.0.1:${address.port}`;
}

async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  do {
    const found = await check();
    if (found !== undefined) {
      return found;
    }
    await setTimeout(30);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for browser integration fixture');
}

async function startChromium(url: string): Promise<string> {
  const profile = await mkdtemp(join(tmpdir(), 'omni-cdp-chromium-'));
  const child = spawn(chromium!, [
    '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--window-size=800,600', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), url,
  ], { stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  cleanup.push(async () => {
    await stop(child);
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const port = await waitFor(async () => {
    const text = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    return /^\d+/.exec(text)?.[0];
  });
  const endpoint = `http://127.0.0.1:${port}`;
  await waitFor(() => cdpPageUrl(endpoint).catch(() => undefined));
  return endpoint;
}

async function stop(process: ChildProcess): Promise<void> {
  if (process.exitCode !== null || process.signalCode !== null || process.pid === undefined) {
    return;
  }
  const exited = new Promise<void>((resolve) => process.once('exit', () => resolve()));
  process.kill();
  await exited;
}

it.skipIf(!chromium)('streams, enforces the pause lease, fills top-level controlled inputs and masks the frame', async () => {
  const iframeOrigin = await listen(createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<input type="password" name="password">');
  }));
  const events: string[] = [];
  const webOrigin = await listen(createServer((req, res) => {
    if (req.url?.startsWith('/observed/')) {
      events.push(req.url);
      res.writeHead(204).end();
      return;
    }
    const html = req.url === '/frame'
      ? `<iframe src="${iframeOrigin}"></iframe>`
      : `<!doctype html>
        <style>
          @keyframes pulse { 50% { opacity: .7 } }
          body { animation: pulse 1s infinite }
          button { position: fixed; top: 100px; left: 20px }
        </style>
        <form method="post">
          <input id="username" autocomplete="username">
          <input id="password" type="password" autocomplete="current-password">
          <input id="totp" autocomplete="one-time-code">
        </form>
        <button onclick="fetch('/observed/click')">Click</button>
        <script>
          const expected = ${JSON.stringify(fixtures)};
          const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
          for (const [key, value] of Object.entries(expected)) {
            const field = document.getElementById(key);
            let tracker = '';
            Object.defineProperty(field, 'value', {
              get() { return nativeValue.get.call(field) },
              set(value) { tracker = value; nativeValue.set.call(field, value) },
            });
            field.addEventListener('input', () => {
              if (field.value !== tracker && field.value === value) fetch('/observed/' + key + '-input');
              tracker = field.value;
            });
            field.addEventListener('change', () => {
              if (field.value === value) fetch('/observed/' + key + '-change');
            });
          }
        </script>`;
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  }));

  const server = createServer();
  const wsUrl = (await listen(server)).replace('http:', 'ws:');
  const wss = new WebSocketServer({ server, path: '/ws/sidecar' });
  cleanup.push(() => { for (const peer of wss.clients) peer.terminate(); wss.close(); });
  const messages: SidecarToHubMessage[] = [];
  let peer: WebSocket | undefined;
  let authHeader: string | undefined;
  wss.on('connection', (socket, request) => {
    peer = socket;
    authHeader = request.headers.authorization;
    socket.on('message', (raw) => messages.push(JSON.parse(raw.toString()) as SidecarToHubMessage));
  });

  const cdpEndpoint = await startChromium(webOrigin);
  const sidecar = await CdpSidecar.connect({
    hubWsUrl: `${wsUrl}/ws/sidecar`, hubAuthToken: token,
    cdpHttpOrWsEndpoint: cdpEndpoint, allowedOrigins: [webOrigin],
    deviceId, agentName: 'test-agent', agentGate,
  });
  cleanup.push(() => sidecar.close());
  expect(JSON.stringify(sidecar)).not.toContain(token);
  const register = await waitFor(() => messages.find((message) => message.type === 'SIDECAR_REGISTER'));
  const detected = await waitFor(() => messages.find((message) => message.type === 'LOGIN_FORM_DETECTED'));
  expect(authHeader).toBe(`Bearer ${token}`);
  expect(detected.verifiedTopLevelOrigin).toBe(webOrigin);
  expect(detected.fields.map((field) => field.kind)).toEqual(['username', 'password', 'totp']);
  await waitFor(() => messages.find((message) => message.type === 'SCREENCAST_FRAME' && !message.masked));

  const leaseId = 'test-lease';
  peer!.send(JSON.stringify({ type: 'SET_AGENT_PAUSE', paused: true, leaseId, expiresAt: new Date(Date.now() + 8_000) }));
  await waitFor(() => messages.find((message) => message.type === 'AGENT_PAUSE_ACK' && message.leaseId === leaseId));
  await expect(agentGate.run(async () => true)).rejects.toThrow('paused');
  peer!.send(JSON.stringify({ type: 'SET_STREAM_PROFILE', fps: 30, quality: 65 }));
  for (const id of ['wrong-lease', leaseId]) {
    for (const kind of ['mousePressed', 'mouseReleased']) {
      peer!.send(JSON.stringify({
        type: 'HUMAN_INPUT_EVENT', leaseId: id, event: { kind, x: 30, y: 110, button: 'left' },
      }));
    }
  }
  await waitFor(() => events.includes('/observed/click') ? true : undefined);
  peer!.send(JSON.stringify({ type: 'SET_AGENT_PAUSE', paused: false, leaseId }));
  await waitFor(() => agentGate.paused ? undefined : true);

  const envelope = sealBrowserSecret(register.publicKeySpkiBase64, deviceId, {
    requestId: 'test-request', formToken: detected.formToken,
    expectedTopLevelOrigin: webOrigin, maskDurationMs: 2_000, autoSubmit: false,
  }, fixtures);
  peer!.send(JSON.stringify(envelope));
  const ack = await waitFor(() => messages.find((message) => message.type === 'BLIND_INJECT_ACK'));
  expect(ack.success).toBe(true);
  const maskedAt = messages.findIndex((message) => message.type === 'SCREENCAST_FRAME' && message.masked);
  expect(maskedAt).toBeGreaterThanOrEqual(0);
  expect(maskedAt).toBeLessThan(messages.indexOf(ack));
  await waitFor(() => events.length >= 7 ? true : undefined);
  expect(events.filter((event) => event === '/observed/click')).toHaveLength(1);
  expect(events).toContain('/observed/password-input');
  expect(events).toContain('/observed/totp-change');
  expect(messages.slice(maskedAt).every((message) => message.type !== 'SCREENCAST_FRAME' || message.masked)).toBe(true);

  peer!.send(JSON.stringify(envelope));
  const replay = await waitFor(() => messages.find((message) => message.type === 'BLIND_INJECT_ACK' && !message.success));
  expect(replay.requestId).toBe(envelope.requestId);

  const browser = await openSocket(await cdpPageUrl(cdpEndpoint), { maxPayload: 2 * 1024 * 1024 });
  cleanup.push(() => browser.terminate());
  await new CdpConnection(browser).send('Page.navigate', { url: `${webOrigin}/frame` });
  await waitFor(() => messages.find((message) => message.type === 'LOGIN_FORM_CLEARED'));
  await setTimeout(650);
  expect(messages.filter((message) => message.type === 'LOGIN_FORM_DETECTED')).toHaveLength(1);
  expect(JSON.stringify(messages)).not.toContain(fixtures.password);
}, 20_000);
