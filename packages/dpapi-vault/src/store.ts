import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import type { CredentialMetadata, VaultSecretPayload } from '@omni-hub/shared-types';
import { normalizeWebOrigins, parseApplePasswordsCsv, type AppleCredential } from './apple-csv.js';
import { withAppleCsv } from './import-file.js';
import type { DpapiVaultStore } from './index.js';
import { captureConfirmedClipboard } from './operator-clipboard.js';
import { generateVaultTotp } from './totp.js';
import { maxVaultBytes, WindowsDpapiProtector, type VaultProtector } from './windows-dpapi.js';
import { WindowsTpmDpapiProtector } from './windows-tpm-dpapi.js';

interface StoredCredential extends AppleCredential {
  credentialId: string;
  updatedAt: string;
}

function errno(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function vaultHeader(format: VaultProtector['format']): Buffer {
  return Buffer.from(`omni-vault/1/${format}\0`);
}

export type WindowsVaultProtectorMode = 'auto' | 'tpm' | 'current-user';

async function fileStartsWithHeader(filePath: string, expected: Buffer): Promise<boolean> {
  const handle = await open(resolve(filePath), 'r').catch((error: unknown) => {
    if (errno(error, 'ENOENT')) return null;
    throw new Error('Encrypted vault could not be read');
  });
  if (!handle) return false;
  try {
    const buf = Buffer.alloc(expected.length);
    const { bytesRead } = await handle.read(buf, { position: 0, length: expected.length });
    return bytesRead === expected.length && buf.equals(expected);
  } finally {
    await handle.close();
  }
}

/**
 * Selects the strongest usable Windows DPAPI protector for the host while preventing
 * silent downgrade of an existing TPM-bound vault file.
 */
export async function selectWindowsVaultProtector(
  vaultFilePath: string,
  mode: WindowsVaultProtectorMode = 'auto',
  probeTpm: () => Promise<VaultProtector> = async () => {
    const tpm = new WindowsTpmDpapiProtector();
    const probe = await tpm.protect(Buffer.from([0]));
    const roundTrip = await tpm.unprotect(probe);
    roundTrip.fill(0);
    return tpm;
  },
): Promise<VaultProtector> {
  if (mode === 'tpm') {
    return new WindowsTpmDpapiProtector();
  }
  const hasTpmVault = await fileStartsWithHeader(vaultFilePath, vaultHeader('windows-dpapi-current-user-tpm'));
  if (mode === 'current-user') {
    if (hasTpmVault) {
      throw new Error('Existing vault is TPM-bound and cannot be opened in current-user mode');
    }
    return new WindowsDpapiProtector();
  }
  if (hasTpmVault) {
    return new WindowsTpmDpapiProtector();
  }
  try {
    return await probeTpm();
  } catch {
    return new WindowsDpapiProtector();
  }
}

export class EncryptedDpapiVaultStore implements DpapiVaultStore {
  readonly #path: string;
  readonly #header: Buffer;

  constructor(filePath: string, private readonly protector: VaultProtector = new WindowsTpmDpapiProtector()) {
    this.#path = resolve(filePath);
    this.#header = vaultHeader(protector.format);
  }

  async migrateCurrentUserVault(): Promise<boolean> {
    if (this.protector.format !== 'windows-dpapi-current-user-tpm') return false;
    const previousHeader = vaultHeader('windows-dpapi-current-user');
    if (!await this.#hasHeader(previousHeader)) return false;
    return this.#withWriteLock(async () => {
      if (!await this.#hasHeader(previousHeader)) return false;
      await this.#write(await this.#read(new WindowsDpapiProtector()));
      return true;
    });
  }

  async listMetadata(): Promise<CredentialMetadata[]> {
    const records = await this.#read();
    return records.map((record) => ({
      credentialId: record.credentialId,
      source: 'apple-passwords-dpapi',
      label: record.label,
      allowedOrigins: record.origins,
      allowedAppIds: [],
      usernameHint: record.username ? '***' : '',
      hasTotp: record.otpAuth !== undefined,
      updatedAt: record.updatedAt,
    }));
  }

  async resolveSecret(
    credentialId: string,
    options?: { includeTotp?: boolean; allowedOrigin?: string },
  ): Promise<VaultSecretPayload | null> {
    const record = (await this.#read()).find((item) => item.credentialId === credentialId);
    if (!record || (options?.allowedOrigin !== undefined && !record.origins.includes(options.allowedOrigin))) {
      return null;
    }
    const payload = { credentialId, username: record.username, password: record.password };
    if (options?.includeTotp && record.otpAuth) {
      return { ...payload, totpCode: await generateVaultTotp(record.otpAuth) };
    }
    return payload;
  }

  async importApplePasswordsCsv(csvFilePath: string, shredAfterImport = false): Promise<number> {
    if (resolve(csvFilePath).toLowerCase() === this.#path.toLowerCase()) {
      throw new Error('Apple Passwords CSV and vault paths must differ');
    }
    return this.#withWriteLock(() => withAppleCsv(csvFilePath, shredAfterImport, async (csv) => {
      const imported = parseApplePasswordsCsv(csv);
      if (imported.length > 0) {
        await this.#saveCredentials(imported);
      }
      return imported.length;
    }));
  }

  /** Start only from a local operator action. Returns no clipboard content. */
  async importOperatorClipboard(input: { url: string; username: string; label?: string }): Promise<void> {
    if (this.protector.format === 'test-only-aes-gcm') {
      throw new Error('Operator clipboard import requires Windows current-user DPAPI');
    }
    const origins = normalizeWebOrigins(input.url);
    if (origins.length !== 1) {
      throw new Error('Operator clipboard import requires one origin');
    }
    await this.#withWriteLock(async () => {
      if (this.protector.format === 'windows-dpapi-current-user-tpm') {
        // Verify the new store is usable before the operator confirms clearing the clipboard.
        await this.#read();
        await this.protector.protect(Buffer.alloc(1));
      }
      const encrypted = await captureConfirmedClipboard(origins[0]);
      const plain = await new WindowsDpapiProtector().unprotect(encrypted);
      try {
        const password = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(plain);
        await this.#saveCredentials([{
          origins,
          label: input.label || origins[0],
          username: input.username,
          password,
        }], true);
      } catch {
        throw new Error('Confirmed clipboard credential could not be imported');
      } finally {
        plain.fill(0);
      }
    });
  }

  async #saveCredentials(credentials: AppleCredential[], keepExistingOtp = false): Promise<void> {
    const records = await this.#read();
    const keyOf = (record: AppleCredential) => JSON.stringify([record.origins, record.username]);
    const byKey = new Map(records.map((record) => [keyOf(record), record]));
    const updatedAt = new Date().toISOString();
    for (const record of credentials) {
      const key = keyOf(record);
      const previous = byKey.get(key);
      byKey.set(key, {
        ...record,
        otpAuth: keepExistingOtp ? previous?.otpAuth : record.otpAuth,
        credentialId: previous?.credentialId ?? randomUUID(),
        updatedAt,
      });
    }
    await this.#write(Array.from(byKey.values()));
  }

  async #withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    const lockPath = `${this.#path}.lock.dpapi`;
    let lock: DatabaseSync;
    try {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      lock = new DatabaseSync(lockPath);
    } catch {
      throw new Error('Encrypted vault could not be opened for writing');
    }
    const deadline = performance.now() + 5_000;
    try {
      while (true) {
        try {
          // Reserve the writer slot without storing anything in this lock file.
          lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
          break;
        } catch (error) {
          if (!(error instanceof Error) || !('errcode' in error) || error.errcode !== 5) { // SQLITE_BUSY
            throw new Error('Encrypted vault could not be opened for writing');
          }
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new Error('Encrypted vault is locked for writing');
        }
        await setTimeout(Math.min(50, remaining));
      }
      return await operation();
    } finally {
      lock.close();
    }
  }

  async #open() {
    return open(this.#path, 'r').catch((error: unknown) => {
      if (errno(error, 'ENOENT')) {
        return null;
      }
      throw new Error('Encrypted vault could not be read');
    });
  }

  async #hasHeader(expected: Buffer): Promise<boolean> {
    const file = await this.#open();
    if (!file) return false;
    try {
      const header = Buffer.alloc(expected.length);
      const { bytesRead } = await file.read(header, { position: 0, length: header.length });
      return bytesRead === header.length && header.equals(expected);
    } catch {
      throw new Error('Encrypted vault could not be read');
    } finally {
      await file.close();
    }
  }

  async #read(protector = this.protector): Promise<StoredCredential[]> {
    const file = await this.#open();
    if (!file) {
      return [];
    }

    let plaintext: Buffer | undefined;
    try {
      const header = vaultHeader(protector.format);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size <= header.length || stat.size > maxVaultBytes) {
        throw new Error();
      }
      const data = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(data, { position: 0, length: data.length });
      if (bytesRead !== data.length || !data.subarray(0, header.length).equals(header)) {
        throw new Error();
      }
      plaintext = await protector.unprotect(data.subarray(header.length));
      return JSON.parse(plaintext.toString('utf8')) as StoredCredential[];
    } catch {
      throw new Error('Encrypted vault could not be read');
    } finally {
      plaintext?.fill(0);
      await file.close();
    }
  }

  async #write(records: StoredCredential[]): Promise<void> {
    const plain = Buffer.from(JSON.stringify(records), 'utf8');
    const tempPath = `${this.#path}.${randomUUID()}.tmp.dpapi`;
    let tempCreated = false;
    try {
      const ciphertext = await this.protector.protect(plain);
      if (!ciphertext.length || ciphertext.length + this.#header.length > maxVaultBytes) {
        throw new Error();
      }
      const file = await open(tempPath, 'wx', 0o600);
      tempCreated = true;
      try {
        await file.writeFile(Buffer.concat([this.#header, ciphertext]));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tempPath, this.#path);
      tempCreated = false;
    } catch {
      throw new Error('Encrypted vault could not be written');
    } finally {
      plain.fill(0);
      if (tempCreated) {
        await unlink(tempPath).catch(() => {});
      }
    }
  }
}
