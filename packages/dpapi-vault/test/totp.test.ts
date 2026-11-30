import { afterEach, expect, it, vi } from 'vitest';
import { generateVaultTotp } from '../src/totp.js';

const uri = 'otpauth://totp/Example?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

afterEach(() => vi.useRealTimers());

it('creates a six-digit RFC 6238-derived code with sufficient lifetime', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(57_000);
  await expect(generateVaultTotp(uri)).resolves.toBe('287082');
});

it('waits for the next period when the code is near expiry', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(59_000);
  let resolved = false;
  const result = generateVaultTotp(uri).then((code) => {
    resolved = true;
    return code;
  });
  await vi.advanceTimersByTimeAsync(999);
  expect(resolved).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe('359152');
});

it('redacts invalid OTP input', async () => {
  await expect(generateVaultTotp('bad-configuration')).rejects.toThrow(/^Vault TOTP code could not be generated$/);
  await expect(generateVaultTotp(uri + '&digits=8')).rejects.toThrow(/^Vault TOTP code could not be generated$/);
});
