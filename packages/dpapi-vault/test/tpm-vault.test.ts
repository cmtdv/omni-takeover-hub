import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import {
  EncryptedDpapiVaultStore,
  selectWindowsVaultProtector,
  WindowsDpapiProtector,
  WindowsTpmDpapiProtector,
} from '../src/index.js';
import { runWindowsHelper } from '../src/windows-dpapi.js';

const fixture = vi.hoisted(() => ({ keyName: `OmniTakeoverHarness-${crypto.randomUUID()}` }));

// The software provider exercises the same Windows wrapping and DPAPI calls on hosts without a TPM.
// Production code has no provider switch and requires the Platform Crypto Provider.
vi.mock('../src/windows-dpapi.js', async (load) => {
  const actual = await load<typeof import('../src/windows-dpapi.js')>();
  return {
    ...actual,
    runWindowsHelper: (script: string, input: Buffer, timeout?: number) => actual.runWindowsHelper(
      script.replace('Microsoft Platform Crypto Provider', 'Microsoft Software Key Storage Provider')
        .replace('OmniTakeoverHub.Vault.Tpm.v1', fixture.keyName),
      input, timeout,
    ),
  };
});

afterAll(async () => {
  if (process.platform !== 'win32') return;
  await runWindowsHelper(`
    $ErrorActionPreference = 'Stop'
    $provider = [System.Security.Cryptography.CngProvider]::new('Microsoft Software Key Storage Provider')
    $name = '${fixture.keyName}'
    if ([System.Security.Cryptography.CngKey]::Exists($name, $provider)) {
      $key = [System.Security.Cryptography.CngKey]::Open($name, $provider)
      try { $key.Delete() } finally { $key.Dispose() }
    }
    [Console]::OpenStandardOutput().WriteByte(1)
  `, Buffer.alloc(0));
});

it.skipIf(process.platform !== 'win32')('verifies the DPAPI and RSA wrapper and preserves legacy data if migration fails', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'omni-tpm-format-'));
  const csv = join(folder, 'sample.csv');
  const vault = join(folder, 'stored.dpapi');
  const password = 'synthetic-win-protector-fixture';
  try {
    await writeFile(csv, `Title,URL,Username,Password,OTPAuth\nFixture,https://example.test,fixture-user,${password},\n`);
    const previous = new EncryptedDpapiVaultStore(vault, new WindowsDpapiProtector());
    expect(await previous.importApplePasswordsCsv(csv)).toBe(1);
    const oldCiphertext = await readFile(vault);
    const [before] = await previous.listMetadata();
    const protector = new WindowsTpmDpapiProtector();
    const upgraded = new EncryptedDpapiVaultStore(vault, protector);
    vi.spyOn(protector, 'protect').mockRejectedValueOnce(new Error('Fixture provider error'));
    await expect(upgraded.migrateCurrentUserVault()).rejects.toThrow(/^Encrypted vault could not be written$/);
    expect(await readFile(vault)).toEqual(oldCiphertext);

    await expect(upgraded.migrateCurrentUserVault()).resolves.toBe(true);
    await expect(upgraded.migrateCurrentUserVault()).resolves.toBe(false);
    const reopened = new EncryptedDpapiVaultStore(vault);
    expect(await reopened.listMetadata()).toEqual([before]);
    expect(await reopened.resolveSecret(before.credentialId)).toMatchObject({ password });
    const ciphertext = await readFile(vault);
    const header = Buffer.from('omni-vault/1/windows-dpapi-current-user-tpm\0');
    expect(ciphertext.subarray(0, header.length)).toEqual(header);
    expect(ciphertext.includes(Buffer.from(password))).toBe(false);
    ciphertext[header.length] ^= 1;
    await writeFile(vault, ciphertext);
    await expect(reopened.listMetadata()).rejects.toThrow(/^Encrypted vault could not be read$/);
  } finally {
    await rm(csv, { force: true });
    await rm(vault, { force: true });
    await rm(`${vault}.lock.dpapi`, { force: true });
    await rmdir(folder);
  }
}, 30_000);

it.skipIf(process.platform !== 'win32')('falls back to CurrentUser DPAPI in auto mode when TPM probe fails and blocks downgrading an existing TPM vault', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'omni-tpm-select-'));
  const vault = join(folder, 'selected.dpapi');
  try {
    const fallback = await selectWindowsVaultProtector(vault, 'auto', async () => {
      throw new Error('Platform Crypto Provider unavailable');
    });
    expect(fallback.format).toBe('windows-dpapi-current-user');

    const tpmStore = new EncryptedDpapiVaultStore(vault, new WindowsTpmDpapiProtector());
    const csv = join(folder, 'one.csv');
    await writeFile(csv, 'Title,URL,Username,Password,OTPAuth\nOne,https://one.test,u,p,\n');
    expect(await tpmStore.importApplePasswordsCsv(csv)).toBe(1);
    await rm(csv, { force: true });

    await expect(selectWindowsVaultProtector(vault, 'current-user')).rejects.toThrow(/TPM-bound/);
    const preserved = await selectWindowsVaultProtector(vault, 'auto', async () => {
      throw new Error('Should not probe when TPM header already exists');
    });
    expect(preserved.format).toBe('windows-dpapi-current-user-tpm');
  } finally {
    await rm(vault, { force: true });
    await rm(`${vault}.lock.dpapi`, { force: true });
    await rmdir(folder);
  }
}, 30_000);
