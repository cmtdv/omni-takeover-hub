import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseApplePasswordsCsv } from '../src/apple-csv.js';
import { EncryptedDpapiVaultStore, WindowsDpapiProtector } from '../src/index.js';
import { TestOnlyAesGcmProtector } from './test-only-aes-gcm.js';

const password = 'unit, test "credential"';
const otpAuth = 'otpauth://totp/Fixture?secret=JBSWY3DPEHPK3PXP';
const header = '\uFEFFTitle,URL,Username,Password,Notes,OTPAuth\r\n';
const csv = header +
  `"Fixture, Inc.","HTTPS://Example.com:443/login?test=1 https://example.org:8443/a",example-user,"unit, test ""credential""","Test\r\nNote",${otpAuth}\r\n`;

describe('Apple Passwords CSV', () => {
  it('parses the official columns, multiline notes and multiple exact origins', () => {
    expect(parseApplePasswordsCsv(Buffer.from(csv))).toEqual([{
      label: 'Fixture, Inc.',
      origins: ['https://example.com', 'https://example.org:8443'],
      username: 'example-user',
      password,
      otpAuth,
    }]);
  });

  it('rejects userinfo URLs, malformed records and unsafe schemes with fixed errors', () => {
    expect(() => parseApplePasswordsCsv(Buffer.from(header + `Example,https://u:secret@example.com,u,${password},,\n`)))
      .toThrow(/^Invalid Apple Passwords CSV format$/);
    for (const address of ['https://user:pass@example.com', 'javascript:alert(1)', 'https:///']) {
      const content = Buffer.from(header + `Example,${address},u,do-not-expose-this,,\n`);
      expect(() => parseApplePasswordsCsv(content)).toThrow(/^Apple Passwords export contains an invalid web URL$/);
    }
  });
});

describe('EncryptedDpapiVaultStore', () => {
  let folder: string;
  let csvPath: string;
  let vaultPath: string;
  let protector: TestOnlyAesGcmProtector;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'omni-vault-'));
    csvPath = join(folder, 'export.csv');
    vaultPath = join(folder, 'stored.dpapi');
    protector = new TestOnlyAesGcmProtector();
    await writeFile(csvPath, csv);
  });

  afterEach(async () => {
    await rm(folder, { force: true, recursive: true });
  });

  it('stores authenticated ciphertext and omits secrets from metadata and logs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const store = new EncryptedDpapiVaultStore(vaultPath, protector);
      expect(await store.importApplePasswordsCsv(csvPath)).toBe(1);
      expect(await readFile(csvPath, 'utf8')).toBe(csv);
      const encrypted = await readFile(vaultPath);
      expect(encrypted.toString('utf8')).toContain('test-only-aes-gcm');
      for (const secret of [password, otpAuth, 'example-user']) {
        expect(encrypted.includes(Buffer.from(secret))).toBe(false);
      }
      const reopened = new EncryptedDpapiVaultStore(vaultPath, protector);
      const [metadata] = await reopened.listMetadata();
      expect(metadata).toMatchObject({
        label: 'Fixture, Inc.',
        allowedOrigins: ['https://example.com', 'https://example.org:8443'],
        usernameHint: '***',
        hasTotp: true,
      });
      expect(JSON.stringify(metadata)).not.toContain(password);
      expect(JSON.stringify(metadata)).not.toContain(otpAuth);
      await expect(reopened.resolveSecret(metadata.credentialId)).resolves.toEqual({
        credentialId: metadata.credentialId,
        username: 'example-user',
        password,
      });
      await expect(reopened.resolveSecret('missing')).resolves.toBeNull();

      encrypted[encrypted.length - 1] ^= 1;
      await writeFile(vaultPath, encrypted);
      await expect(reopened.listMetadata()).rejects.toThrow(/^Encrypted vault could not be read$/);
      expect(log).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      consoleError.mockRestore();
    }
  });

  it('only overwrites and deletes the source after successful encrypted persistence', async () => {
    const store = new EncryptedDpapiVaultStore(vaultPath, protector);
    const fail = vi.spyOn(protector, 'protect').mockRejectedValueOnce(new Error(password));
    await expect(store.importApplePasswordsCsv(csvPath, true)).rejects.toThrow(/^Encrypted vault could not be written$/);
    expect(await readFile(csvPath, 'utf8')).toBe(csv);
    expect(await store.listMetadata()).toEqual([]);
    fail.mockRestore();
    await expect(store.importApplePasswordsCsv(csvPath, true)).resolves.toBe(1);
    await expect(readFile(csvPath)).rejects.toHaveProperty('code', 'ENOENT');
    expect(await store.listMetadata()).toHaveLength(1);
  });

  it('serializes concurrent imports and keeps the same ID when an entry is updated', async () => {
    const left = new EncryptedDpapiVaultStore(vaultPath, protector);
    const right = new EncryptedDpapiVaultStore(vaultPath, protector);
    const secondCsv = join(folder, 'export2.csv');
    await writeFile(secondCsv, header + 'Other,https://two.example,user,password-two,,\n');
    await expect(Promise.all([
      left.importApplePasswordsCsv(csvPath),
      right.importApplePasswordsCsv(secondCsv),
    ])).resolves.toEqual([1, 1]);
    const items = await left.listMetadata();
    expect(items).toHaveLength(2);
    const original = items.find((metadata) => metadata.label === 'Fixture, Inc.')!;
    await writeFile(csvPath, csv.replace('unit, test ""credential""', 'updated-fixture'));
    await left.importApplePasswordsCsv(csvPath);
    await expect(right.resolveSecret(original.credentialId)).resolves.toMatchObject({ password: 'updated-fixture' });
  });

  it('reuses an abandoned lock file and resumes writes after a competing process is killed', async () => {
    const lockPath = `${vaultPath}.lock.dpapi`;
    await writeFile(lockPath, Buffer.alloc(0), { flag: 'wx' });
    const store = new EncryptedDpapiVaultStore(vaultPath, protector);
    expect(await store.importApplePasswordsCsv(csvPath)).toBe(1);
    const [original] = await store.listMetadata();
    const secondCsv = join(folder, 'after-crash.csv');
    await writeFile(secondCsv, header + 'Other,https://other.example,user,synthetic-password,,\n');

    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const lock = new DatabaseSync(process.argv[1]);
      lock.exec('BEGIN IMMEDIATE');
      process.stdout.write('ready');
      setInterval(() => {}, 60_000);
    `, lockPath], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const closed = once(holder, 'close');
    let pending: Promise<number> | undefined;
    try {
      await Promise.race([
        once(holder.stdout, 'data'),
        closed.then(() => { throw new Error('Lock fixture exited before holding the vault'); }),
        delay(3000).then(() => { throw new Error('Lock fixture did not become ready'); }),
      ]);
      pending = new EncryptedDpapiVaultStore(vaultPath, protector).importApplePasswordsCsv(secondCsv);
      expect(await Promise.race([pending, delay(200, 'waiting')])).toBe('waiting');
      expect(await store.listMetadata()).toEqual([original]);

      expect(holder.kill('SIGKILL')).toBe(true);
      await closed;
      await expect(pending).resolves.toBe(1);
      expect(await store.listMetadata()).toEqual(expect.arrayContaining([
        original, expect.objectContaining({ allowedOrigins: ['https://other.example'] }),
      ]));
      expect(await readFile(lockPath)).toHaveLength(0);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
      await closed;
      await pending?.catch(() => {});
    }
  }, 15_000);

  it('blocks production clipboard capture when using the test protector', async () => {
    const store = new EncryptedDpapiVaultStore(vaultPath, protector);
    await expect(store.importOperatorClipboard({ url: 'https://example.com', username: 'test' }))
      .rejects.toThrow(/^Operator clipboard import requires Windows current-user DPAPI$/);
  });

  it.skipIf(process.platform !== 'win32')('round-trips through Windows DPAPI using the current user', async () => {
    const store = new EncryptedDpapiVaultStore(vaultPath, new WindowsDpapiProtector());
    await expect(store.importApplePasswordsCsv(csvPath, true)).resolves.toBe(1);
    const [metadata] = await store.listMetadata();
    await expect(store.resolveSecret(metadata.credentialId)).resolves.toMatchObject({ password });
    const bytes = await readFile(vaultPath);
    expect(bytes.toString('utf8')).toContain('windows-dpapi-current-user');
    expect(bytes.includes(Buffer.from(password))).toBe(false);
    expect(bytes.includes(Buffer.from(otpAuth))).toBe(false);
  }, 10_000);

  it.skipIf(process.platform !== 'win32')('will not open test-format files with Windows DPAPI', async () => {
    const store = new EncryptedDpapiVaultStore(vaultPath, protector);
    await store.importApplePasswordsCsv(csvPath);
    const nativeStore = new EncryptedDpapiVaultStore(vaultPath, new WindowsDpapiProtector());
    await expect(nativeStore.listMetadata()).rejects.toThrow(/^Encrypted vault could not be read$/);
  });
});
