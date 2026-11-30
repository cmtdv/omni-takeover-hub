import { setTimeout } from 'node:timers/promises';
import { TOTP, URI } from 'otpauth';

export async function generateVaultTotp(otpAuth: string): Promise<string> {
  try {
    const totp = URI.parse(otpAuth);
    if (!(totp instanceof TOTP) || totp.digits !== 6 ||
        !Number.isSafeInteger(totp.period) || totp.period < 5 || totp.period > 300) {
      throw new Error();
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const timestamp = Date.now();
      const remaining = totp.remaining({ timestamp });
      if (remaining >= 3_000) {
        return totp.generate({ timestamp });
      }
      await setTimeout(remaining);
    }
  } catch {
    throw new Error('Vault TOTP code could not be generated');
  }
  throw new Error('Vault TOTP code could not be generated');
}
