import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { VaultProtector } from '../src/index.js';

/** Test-only format. Its key exists only in this test process. */
export class TestOnlyAesGcmProtector implements VaultProtector {
  readonly format = 'test-only-aes-gcm';
  readonly #key = randomBytes(32);

  async protect(plain: Buffer): Promise<Buffer> {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  }

  async unprotect(encrypted: Buffer): Promise<Buffer> {
    const nonce = encrypted.subarray(0, 12);
    const authTag = encrypted.subarray(12, 28);
    const decipher = createDecipheriv('aes-256-gcm', this.#key, nonce);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]);
  }
}
