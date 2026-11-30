import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { generateSidecarKey, openBrowserSecret } from '@omni-hub/cdp-sidecar/secret-envelope';
import type { HubToConsoleMessage, HubToSidecarMessage, SidecarToHubMessage, TakeoverLease } from '@omni-hub/shared-types';
import { consoleWebSocketProtocol } from '@omni-hub/shared-types';
import { HubDatabase } from '../src/db/index.js';
import { createHubServer } from '../src/gateway/server.js';
import { AndroidScrcpyDriver } from '../src/bridges/android/android-driver.js';

const deviceId = 'test-device';
const agentName = 'test-agent';
const deviceToken = 's'.repeat(43);
const operatorToken = 'o'.repeat(43);
const otherOperatorToken = 'p'.repeat(43);
const agentToken = 'a'.repeat(43);
const origin = 'https://example.com';
const consoleOrigin = 'http://localhost:3000';
const secret = { credentialId: 'item-1', username: 'fixture-user', password: 'fixture-password' };
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 3_000;
  do {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    await setTimeout(10);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for Hub integration fixture');
}

async function connect<T>(url: string, token: string): Promise<{ ws: WebSocket; messages: T[] }> {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const messages: T[] = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString()) as T));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.on('error', reject);
  });
  cleanup.push(() => ws.terminate());
  return { ws, messages };
}

async function setup(allowed: boolean, databaseFile = ':memory:', paused = false) {
  const db = new HubDatabase(databaseFile);
  let dbClosed = false;
  const closeDb = () => {
    if (dbClosed) return;
    dbClosed = true;
    db.close();
  };
  cleanup.push(closeDb);
  if (allowed) {
    db.saveCredentialMetadata({
      credentialId: secret.credentialId, source: '1password-service-account', label: 'Fixture',
      allowedOrigins: [origin], allowedAppIds: [], usernameHint: '***', hasTotp: false,
      updatedAt: new Date(0).toISOString(),
    });
    db.savePolicy({
      ruleId: 'policy-1', enabled: true, agentPattern: agentName, devicePattern: deviceId,
      targetIdentifier: origin, credentialId: secret.credentialId, autoSubmit: false, maxConsecutiveFailures: 2,
    });
  }
  const resolve = vi.fn(async () => secret);
  const { app, control } = await createHubServer({
    db, credentials: { resolve }, consoleOrigins: [consoleOrigin],
    access: {
      operators: [{ operatorId: 'operator', token: operatorToken }, { operatorId: 'other', token: otherOperatorToken }],
      agents: [{ agentName, token: agentToken }],
      sidecars: [{ deviceId, agentName, name: 'Fixture Browser', token: deviceToken }],
    },
  });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  let serverClosing: Promise<void> | undefined;
  const closeServer = () => serverClosing ??= app.close();
  cleanup.push(closeServer);
  const wsBase = base.replace('http:', 'ws:');
  const local = await connect<HubToConsoleMessage>(`${wsBase}/ws/console`, operatorToken);
  const sidecar = await connect<HubToSidecarMessage>(`${wsBase}/ws/sidecar`, deviceToken);
  const keys = generateSidecarKey();
  const send = (message: SidecarToHubMessage) => sidecar.ws.send(JSON.stringify(message));
  const register = {
    type: 'SIDECAR_REGISTER', deviceId, agentName, name: 'Ignored browser name',
    viewport: { width: 800, height: 600 }, publicKeySpkiBase64: keys.publicKeySpkiBase64,
  } as const;
  send(register);
  await waitFor(() => sidecar.messages.find((message) => message.type === 'SET_AGENT_PAUSE' && message.paused === paused));
  const form = (formToken: string, verifiedTopLevelOrigin = origin) => send({
    type: 'LOGIN_FORM_DETECTED', deviceId, formToken, verifiedTopLevelOrigin,
    pageUrl: verifiedTopLevelOrigin, fields: [
      { kind: 'username', selector: 'input:0', bounds: { x: 1, y: 2, width: 200, height: 16 } },
      { kind: 'password', selector: 'input:1', bounds: { x: 1, y: 20, width: 200, height: 16 } },
    ],
  });
  const nextEnvelope = (index = 0) => waitFor(() =>
    sidecar.messages.filter((message) => message.type === 'BLIND_SECRET_INJECT')[index]);
  const post = async (path: string, body: unknown, auth = operatorToken) => app.inject({
    method: 'POST', url: path, headers: { authorization: `Bearer ${auth}` }, payload: body as object,
  });
  const close = async () => {
    await closeServer();
    closeDb();
  };
  return { app, db, control, base, wsBase, local, sidecar, resolve, keys, send, form, nextEnvelope, post, close };
}

it('delivers encrypted credentials after a policy match and strips all frames during the mask', async () => {
  const hub = await setup(true);
  hub.form('form-1');
  const message = await hub.nextEnvelope();
  expect(JSON.stringify(message)).not.toContain(secret.password);
  expect(openBrowserSecret(hub.keys.privateKey, deviceId, message)).toEqual({
    username: secret.username, password: secret.password,
  });
  hub.send({
    type: 'SCREENCAST_FRAME', deviceId, timestamp: Date.now(), dataBase64: secret.password,
    format: 'jpeg', topLevelOrigin: origin, pageTitle: secret.password, masked: true,
  });
  await waitFor(() => hub.local.messages.filter((item) => item.type === 'SCREENCAST_FRAME').length >= 2 ? true : undefined);
  expect(hub.local.messages.filter((item) => item.type === 'SCREENCAST_FRAME').every((frame) => frame.masked && frame.dataBase64 === ''))
    .toBe(true);
  hub.send({ type: 'BLIND_INJECT_ACK', deviceId, requestId: message.requestId, success: true });
  hub.send({ type: 'LOGIN_FORM_CLEARED', deviceId, formToken: 'form-1' });
  await waitFor(() => hub.db.listAudit().find((audit) => audit.outcome === 'succeeded'));
  expect(hub.db.listPendingAuthAttempts()).toEqual([]);
  expect(hub.db.recentAuthFailureAt(deviceId, origin)).toBeUndefined();
  expect(hub.control.sessions.getDevice(deviceId)?.state).toBe('AGENT_ACTIVE');
  expect(JSON.stringify([hub.local.messages, hub.db.listAudit()])).not.toContain(secret.password);
});

it('waits in MCP until an acknowledged human lease is explicitly handed back', async () => {
  const hub = await setup(false);
  hub.form('unknown-form', 'https://unknown.example');
  await waitFor(() => hub.local.messages.find((message) => message.type === 'INTERVENTION'));
  expect(hub.resolve).not.toHaveBeenCalled();
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', hub.base), {
    requestInit: { headers: { Authorization: `Bearer ${agentToken}` } },
  });
  const client = new Client({ name: 'fixture', version: '1.0.0' });
  await client.connect(transport);
  cleanup.push(() => client.close());
  const listed = await client.listTools();
  expect(listed.tools.map((tool) => tool.name)).toEqual(['request_human_takeover']);
  const returned = vi.fn();
  const waiting = client.callTool({
    name: 'request_human_takeover',
    arguments: { deviceId, reason: 'fixture-agent-reason', targetIdentifier: 'https://unknown.example' },
  }).then((result) => { returned(); return result; });

  const route = `/api/devices/${deviceId}/lease`;
  const acquired = await hub.post(route, { reason: 'auth_prompt', ttlMs: 10_000 });
  expect(acquired.statusCode).toBe(201);
  const { lease } = acquired.json<{ lease: TakeoverLease }>();
  expect((await hub.post(route, { ttlMs: 1_000 }, otherOperatorToken)).statusCode).toBe(409);
  const input = (kind: 'mousePressed' | 'mouseReleased') => JSON.stringify({
    type: 'HUMAN_INPUT_EVENT', deviceId, leaseId: lease.leaseId, event: { kind, x: 12, y: 21 },
  });
  hub.local.ws.send(input('mousePressed'));
  await setTimeout(25);
  expect(hub.sidecar.messages.some((item) => item.type === 'HUMAN_INPUT_EVENT')).toBe(false);
  hub.send({ type: 'AGENT_PAUSE_ACK', deviceId, leaseId: lease.leaseId });
  await waitFor(() => hub.local.messages.find((item) => item.type === 'LEASE_READY'));
  hub.local.ws.send(input('mousePressed'));
  hub.local.ws.send(input('mouseReleased'));
  await waitFor(() => hub.sidecar.messages.filter((item) => item.type === 'HUMAN_INPUT_EVENT').length === 2 ? true : undefined);
  expect(returned).not.toHaveBeenCalled();
  expect((await hub.post(`${route}/release`, { leaseId: lease.leaseId, resumeAgent: true }, otherOperatorToken)).statusCode).toBe(409);
  expect((await hub.post(`${route}/release`, { leaseId: lease.leaseId, resumeAgent: true })).statusCode).toBe(200);
  await expect(waiting).resolves.toMatchObject({
    isError: false, content: [{ type: 'text', text: 'Agent may resume.' }],
  });
  expect(hub.db.listInterventions().every((event) => event.resolvedAt)).toBe(true);
  expect(JSON.stringify(hub.db.listInterventions())).not.toContain('fixture-agent-reason');
});

it('trips and persists an intervention after attempts repeatedly stay in the verified login form', async () => {
  const hub = await setup(true);
  hub.form('form-1');
  const first = await hub.nextEnvelope();
  hub.send({ type: 'BLIND_INJECT_ACK', deviceId, requestId: first.requestId, success: true });
  hub.form('form-2');
  const second = await hub.nextEnvelope(1);
  hub.send({ type: 'BLIND_INJECT_ACK', deviceId, requestId: second.requestId, success: true });
  hub.form('form-3');
  const intervention = await waitFor(() => hub.db.listInterventions().find((event) => event.reason === 'circuit_breaker_tripped'));
  expect(intervention.targetIdentifier).toBe(origin);
  expect(hub.control.sessions.getDevice(deviceId)?.state).toBe('CIRCUIT_BROKEN');
  expect(hub.resolve).toHaveBeenCalledTimes(2);
  expect((await hub.post(`/api/devices/${deviceId}/circuit/reset`, { targetIdentifier: origin })).statusCode).toBe(200);
  expect(hub.control.sessions.getDevice(deviceId)?.state).toBe('NEED_HUMAN_TAKEOVER');
});

it('counts a failure from before a Hub restart and restores the resulting open circuit', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'omni-circuit-restart-'));
  const file = join(folder, 'metadata.sqlite');
  cleanup.push(() => {
    rmSync(file, { force: true });
    rmdirSync(folder);
  });
  const first = await setup(true, file);
  first.form('first-boot-form');
  const firstRequest = await first.nextEnvelope();
  first.send({ type: 'BLIND_INJECT_ACK', deviceId, requestId: firstRequest.requestId, success: false });
  await waitFor(() => first.db.listAudit().find((audit) => audit.outcome === 'failed'));
  expect(first.db.listInterventions()).toEqual([]);
  await first.close();

  const second = await setup(false, file);
  second.form('second-boot-form');
  const secondRequest = await second.nextEnvelope();
  second.send({ type: 'BLIND_INJECT_ACK', deviceId, requestId: secondRequest.requestId, success: false });
  const event = await waitFor(() => second.local.messages.find((message) => message.type === 'INTERVENTION'));
  expect(event).toMatchObject({ event: { reason: 'circuit_breaker_tripped', targetIdentifier: origin } });
  expect(second.resolve).toHaveBeenCalledTimes(1);
  expect(second.db.recentAuthFailureAt(deviceId, origin)).toBeUndefined();
  await second.close();
  expect(readFileSync(file).includes(Buffer.from(secret.password))).toBe(false);

  const third = await setup(false, file, true);
  expect(third.control.sessions.getDevice(deviceId)?.state).toBe('CIRCUIT_BROKEN');
  expect((await third.post(`/api/devices/${deviceId}/circuit/reset`, { targetIdentifier: origin })).statusCode).toBe(200);
  expect(third.control.sessions.getDevice(deviceId)?.state).toBe('NEED_HUMAN_TAKEOVER');
});

it('recovers an interrupted request from the database state before its acknowledgement', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'omni-pending-auth-'));
  const liveFile = join(folder, 'live.sqlite');
  const snapshotFile = join(folder, 'interrupted.sqlite');
  cleanup.push(() => {
    rmSync(liveFile, { force: true });
    rmSync(snapshotFile, { force: true });
    rmdirSync(folder);
  });
  const first = await setup(true, liveFile);
  first.form('completed-failure');
  const completed = await first.nextEnvelope();
  first.send({ type: 'BLIND_INJECT_ACK', deviceId, requestId: completed.requestId, success: false });
  await waitFor(() => first.db.listAudit().find((audit) => audit.outcome === 'failed'));
  first.form('interrupted-attempt');
  await first.nextEnvelope(1);
  expect(first.db.listPendingAuthAttempts()).toMatchObject([{ deviceId, targetIdentifier: origin, limit: 2 }]);
  expect(first.db.listAudit()).toHaveLength(1);

  // Capture exactly what is durable while the second request is waiting for its acknowledgement.
  const reader = new DatabaseSync(liveFile, { readOnly: true });
  try {
    reader.prepare('VACUUM INTO ?').run(snapshotFile);
  } finally {
    reader.close();
  }
  await first.close();

  const recovered = await setup(false, snapshotFile, true);
  expect(recovered.control.sessions.getDevice(deviceId)?.state).toBe('CIRCUIT_BROKEN');
  expect(recovered.db.listInterventions()).toMatchObject([{ reason: 'circuit_breaker_tripped', targetIdentifier: origin }]);
  expect(recovered.db.listPendingAuthAttempts()).toEqual([]);
  expect(recovered.db.listAudit()).toHaveLength(2);
  expect(recovered.resolve).not.toHaveBeenCalled();
  expect(readFileSync(snapshotFile).includes(Buffer.from(secret.password))).toBe(false);
});

it('pauses and retains the pending attempt when the outcome cannot be recorded', async () => {
  const hub = await setup(true);
  vi.spyOn(hub.db, 'commitAuthOutcome').mockImplementationOnce(() => { throw new Error('Fixture storage failure'); });
  hub.form('storage-error-form');
  const request = await hub.nextEnvelope();
  hub.send({ type: 'BLIND_INJECT_ACK', deviceId, requestId: request.requestId, success: false });
  await waitFor(() => hub.sidecar.messages.find((message) => message.type === 'SET_AGENT_PAUSE' && message.paused));
  expect(hub.control.sessions.getDevice(deviceId)?.state).toBe('NEED_HUMAN_TAKEOVER');
  expect(hub.db.listPendingAuthAttempts()).toHaveLength(1);
  expect(hub.resolve).toHaveBeenCalledTimes(1);
});

it('pauses before dispatch when the pending attempt cannot be recorded', async () => {
  const hub = await setup(true);
  vi.spyOn(hub.db, 'beginAuthAttempt').mockImplementationOnce(() => { throw new Error('Fixture storage failure'); });
  hub.form('pending-write-error');
  await waitFor(() => hub.sidecar.messages.find((message) => message.type === 'SET_AGENT_PAUSE' && message.paused));
  expect(hub.control.sessions.getDevice(deviceId)?.state).toBe('NEED_HUMAN_TAKEOVER');
  expect(hub.sidecar.messages.some((message) => message.type === 'BLIND_SECRET_INJECT')).toBe(false);
});

it('enforces role separation and single-use origin-bound browser tickets', async () => {
  const hub = await setup(false);
  const denied = await hub.app.inject({ method: 'GET', url: '/api/credentials', headers: { authorization: `Bearer ${agentToken}` } });
  expect(denied.statusCode).toBe(401);
  const ticket = await hub.app.inject({
    method: 'POST', url: '/api/console-ticket', headers: { authorization: `Bearer ${operatorToken}`, origin: consoleOrigin },
  });
  expect(ticket.statusCode).toBe(200);
  const protocols = [consoleWebSocketProtocol, `ticket.${ticket.json<{ ticket: string }>().ticket}`];
  const url = `${hub.wsBase}/ws/console`;
  function browserSocket(origin: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, protocols, { origin });
      cleanup.push(() => socket.terminate());
      socket.once('open', () => resolve(socket));
      socket.on('error', reject);
    });
  }
  await expect(browserSocket('https://invalid.example')).rejects.toThrow();
  const authorized = await browserSocket(consoleOrigin);
  expect(authorized.protocol).toBe(consoleWebSocketProtocol);
  await expect(browserSocket(consoleOrigin)).rejects.toThrow();
});

it('permits operator autofill only through the acknowledged lease and configured target', async () => {
  const hub = await setup(true);
  const route = `/api/devices/${deviceId}`;
  const acquired = await hub.post(`${route}/lease`, { ttlMs: 10_000 });
  const { lease } = acquired.json<{ lease: TakeoverLease }>();
  hub.form('operator-form');
  await waitFor(() => hub.local.messages.find((item) =>
    item.type === 'DEVICE_UPDATED' && item.device.currentContext?.detectedAuthFields?.length));
  expect((await hub.post(`${route}/autofill`, { leaseId: lease.leaseId })).statusCode).toBe(409);
  hub.send({ type: 'AGENT_PAUSE_ACK', deviceId, leaseId: lease.leaseId });
  await waitFor(() => hub.local.messages.find((item) => item.type === 'LEASE_READY'));
  expect((await hub.post(`${route}/autofill`, { leaseId: lease.leaseId }, otherOperatorToken)).statusCode).toBe(409);
  const request = hub.post(`${route}/autofill`, { leaseId: lease.leaseId });
  const envelope = await hub.nextEnvelope();
  expect(envelope.operatorLeaseId).toBe(lease.leaseId);
  expect(openBrowserSecret(hub.keys.privateKey, deviceId, envelope).password).toBe(secret.password);
  hub.send({ type: 'BLIND_INJECT_ACK', deviceId, requestId: envelope.requestId, success: true });
  hub.send({ type: 'LOGIN_FORM_CLEARED', deviceId, formToken: 'operator-form' });
  expect((await request).statusCode).toBe(200);
  expect(hub.control.sessions.getDevice(deviceId)?.state).toBe('HUMAN_TAKEOVER');
});

it('routes authorized Android video, local control and masked autofill through the same registry', async () => {
  const hub = await setup(false);
  const slowMessages: HubToConsoleMessage[] = [];
  const slowConsole = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    bufferedAmount: 1_500_000,
    send: (payload: string) => slowMessages.push(JSON.parse(payload) as HubToConsoleMessage),
    terminate() { this.emit('close'); },
  });
  hub.control.acceptConsole(slowConsole as unknown as WebSocket, 'operator');
  const mobileId = 'fixture-android';
  const appId = 'com.example.fixture';
  hub.db.saveCredentialMetadata({
    credentialId: secret.credentialId, source: '1password-service-account', label: 'Fixture Android',
    allowedOrigins: [], allowedAppIds: [appId], usernameHint: '***', hasTotp: false, updatedAt: new Date(0).toISOString(),
  });
  hub.db.savePolicy({
    ruleId: 'mobile-policy', enabled: true, agentPattern: agentName, devicePattern: mobileId,
    targetIdentifier: appId, credentialId: secret.credentialId, autoSubmit: false, maxConsecutiveFailures: 2,
  });
  let observed = 0;
  const sendText = vi.fn(async (_text: string) => {});
  const touch = vi.fn(async () => {});
  const viewport = { width: 720, height: 1280 };
  const driver = new AndroidScrcpyDriver({
    deviceId: mobileId, allowedApps: [appId],
    probe: { observe: async () => ({ appId: observed < 2 ? appId : 'com.example.home', passwordFocused: observed++ < 2 }) },
    openTransport: async () => ({
      viewport, touch, sendText, key: async () => {}, launch: async () => {},
      close: async () => {}, screenshotJpeg: async () => Buffer.from('fixture'),
      watch(onPacket) {
        onPacket({ type: 'configuration', data: Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 0x80]) });
        onPacket({ type: 'data', keyframe: true, pts: 10n, data: Buffer.from([0, 0, 1, 0x65, 1]) });
      },
    }),
  });
  await driver.connect();
  cleanup.push(() => driver.disconnect());
  hub.control.attachAndroid({ deviceId: mobileId, agentName, name: 'Fixture Android' }, driver, () => {});
  await waitFor(() => hub.local.messages.find((item) => item.type === 'ANDROID_VIDEO' && item.deviceId === mobileId));
  const masked = await waitFor(() => hub.local.messages.find((item) =>
    item.type === 'SCREENCAST_FRAME' && item.deviceId === mobileId && item.masked));
  expect(masked.dataBase64).toBe('');
  expect(slowMessages).not.toContainEqual(expect.objectContaining({ type: 'ANDROID_VIDEO' }));
  expect(slowMessages).toContainEqual(expect.objectContaining({
    type: 'SCREENCAST_FRAME', deviceId: mobileId, masked: true, dataBase64: '',
  }));
  await waitFor(() => hub.db.listAudit().find((row) => row.deviceId === mobileId && row.action === 'autofill'));
  expect(sendText).toHaveBeenCalledExactlyOnceWith(secret.password);
  expect(hub.resolve).toHaveBeenCalledWith(expect.objectContaining({ credentialId: secret.credentialId }), { kind: 'mobile', appId }, false);
  expect(JSON.stringify(hub.local.messages)).not.toContain(secret.password);
  const route = `/api/devices/${mobileId}/lease`;
  const response = await hub.post(route, { ttlMs: 10_000 });
  expect(response.statusCode).toBe(201);
  const { lease } = response.json<{ lease: TakeoverLease }>();
  await waitFor(() => hub.local.messages.find((item) => item.type === 'LEASE_READY' && item.lease.leaseId === lease.leaseId));
  for (const kind of ['mousePressed', 'mouseReleased']) {
    hub.local.ws.send(JSON.stringify({ type: 'HUMAN_INPUT_EVENT', deviceId: mobileId, leaseId: lease.leaseId, event: { kind, x: 200, y: 300 } }));
  }
  await waitFor(() => touch.mock.calls.length === 2 ? true : undefined);
  expect(touch.mock.calls).toEqual([['down', { x: 200, y: 300 }], ['up', { x: 200, y: 300 }]]);
  hub.control.detachAndroid(mobileId);
  expect(hub.control.sessions.getDevice(mobileId)?.state).toBe('OFFLINE');
});

it.each(['uvc-capture', 'airplay-uxplay'] as const)('publishes operator-only %s preview without control actions', async (transport) => {
  const hub = await setup(false);
  const previewId = 'fixture-preview';
  const preview = hub.control.attachLocalPreview({ deviceId: previewId, name: 'Fixture preview', width: 640, height: 480, transport });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  expect(hub.control.sessions.getDevice(previewId)?.state).toBe('OFFLINE');
  preview.publish(jpeg);
  const frame = await waitFor(() => hub.local.messages.find((message) =>
    message.type === 'SCREENCAST_FRAME' && message.deviceId === previewId));
  expect(frame).toMatchObject({ dataBase64: jpeg.toString('base64'), viewport: { width: 640, height: 480 } });
  expect(hub.control.sessions.getDevice(previewId)).toMatchObject({ state: 'PREVIEW_ONLY', streamInfo: { transport } });
  expect((await hub.post(`/api/devices/${previewId}/lease`, {})).statusCode).toBe(409);
  expect(await hub.control.requestHuman(previewId, agentName, origin)).toBe(false);
  expect(hub.resolve).not.toHaveBeenCalled();
  preview.offline();
  expect(hub.control.sessions.getDevice(previewId)?.state).toBe('OFFLINE');
  preview.publish(jpeg);
  expect(hub.control.sessions.getDevice(previewId)?.state).toBe('PREVIEW_ONLY');
});
