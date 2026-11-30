import { expect, it } from 'vitest';
import { AgentPauseGate, generateSidecarKey, openBrowserSecret, sealBrowserSecret } from '../src/index.js';
import { cdpPageUrl, hubUrl } from '../src/transport.js';

const request = {
  requestId: 'request-1',
  formToken: 'form-1',
  expectedTopLevelOrigin: 'https://example.com',
  autoSubmit: false,
  maskDurationMs: 2_000,
};

it('opens an authenticated envelope only for the bound device, form and origin', () => {
  const recipient = generateSidecarKey();
  const fields = { username: 'fixture-user', password: 'fixture-secret', totp: '314159' };
  const message = sealBrowserSecret(recipient.publicKeySpkiBase64, 'device', request, fields);
  expect(JSON.stringify(message)).not.toContain(fields.password);
  expect(openBrowserSecret(recipient.privateKey, 'device', message)).toEqual(fields);
  for (const changed of [
    { formToken: 'next-form' },
    { autoSubmit: true },
    { expectedTopLevelOrigin: 'https://other.example.com' },
    { maskDurationMs: 1 },
    { encryptedPayloadBase64: Buffer.alloc(32).toString('base64') },
  ]) {
    expect(() => openBrowserSecret(recipient.privateKey, 'device', { ...message, ...changed }))
      .toThrow(/^Browser secret envelope could not be opened$/);
  }
  expect(() => openBrowserSecret(recipient.privateKey, 'other-device', message)).toThrow();
  expect(() => openBrowserSecret(generateSidecarKey().privateKey, 'device', message)).toThrow();
});

it('pauses new work immediately and acknowledges only after prior work drains', async () => {
  const gate = new AgentPauseGate();
  await expect(gate.run(async () => 'fixture')).rejects.toThrow('paused');
  gate.resume();
  const pending = Promise.withResolvers<void>();
  const running = gate.run(() => pending.promise);
  let drained = false;
  const pause = gate.pause().then(() => { drained = true; });
  await expect(gate.run(async () => 'fixture')).rejects.toThrow('paused');
  expect(drained).toBe(false);
  pending.resolve();
  await Promise.all([running, pause]);
  expect(drained).toBe(true);
  gate.resume();
  await expect(gate.run(async () => 'fixture')).resolves.toBe('fixture');
});

it('rejects remote CDP endpoints and cleartext or credential-bearing Hub URLs', async () => {
  await expect(cdpPageUrl('http://example.com:9222')).rejects.toThrow('loopback Chromium');
  await expect(cdpPageUrl('ws://127.0.0.1:9222/devtools/browser/id')).rejects.toThrow('loopback Chromium');
  expect(() => hubUrl('ws://example.com/ws/sidecar')).toThrow('requires WSS');
  expect(() => hubUrl('wss://example.com/ws/sidecar?token=fixture')).toThrow('requires WSS');
  expect(hubUrl('wss://example.com/ws/sidecar').protocol).toBe('wss:');
});
