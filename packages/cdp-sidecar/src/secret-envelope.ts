import {
  createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
  type KeyObject,
} from 'node:crypto';
import type { BrowserSecretFields, HubToSidecarMessage } from '@omni-hub/shared-types';

type SecretMessage = Extract<HubToSidecarMessage, { type: 'BLIND_SECRET_INJECT' }>;
type SecretRequest = Pick<SecretMessage, 'requestId' | 'formToken' | 'expectedTopLevelOrigin' | 'autoSubmit' | 'maskDurationMs' | 'operatorLeaseId'>;

const maxPlaintextBytes = 32 * 1024;

export function generateSidecarKey() {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return { privateKey, publicKeySpkiBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

export function sealBrowserSecret(
  recipientSpki: string,
  deviceId: string,
  request: SecretRequest,
  source: BrowserSecretFields,
): SecretMessage {
  let plaintext: Buffer | undefined;
  let key: Buffer | undefined;
  try {
    const sender = generateSidecarKey();
    const iv = randomBytes(12);
    key = deriveKey(sender.privateKey, recipientSpki, iv);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad(deviceId, request));
    plaintext = Buffer.from(JSON.stringify(projectFields(source)), 'utf8');
    if (plaintext.length > maxPlaintextBytes) {
      throw new Error();
    }
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return {
      type: 'BLIND_SECRET_INJECT',
      requestId: request.requestId,
      expectedTopLevelOrigin: request.expectedTopLevelOrigin,
      formToken: request.formToken,
      operatorLeaseId: request.operatorLeaseId,
      senderPublicKeySpkiBase64: sender.publicKeySpkiBase64,
      encryptedPayloadBase64: encrypted.toString('base64'),
      ivBase64: iv.toString('base64'),
      autoSubmit: request.autoSubmit,
      maskDurationMs: request.maskDurationMs,
    };
  } catch {
    throw new Error('Browser secret envelope could not be sealed');
  } finally {
    plaintext?.fill(0);
    key?.fill(0);
  }
}

export function openBrowserSecret(privateKey: KeyObject, deviceId: string, message: SecretMessage): BrowserSecretFields {
  let key: Buffer | undefined;
  let pending: Buffer | undefined;
  let plaintext: Buffer | undefined;
  let tail: Buffer | undefined;
  try {
    const encrypted = Buffer.from(message.encryptedPayloadBase64, 'base64');
    const iv = Buffer.from(message.ivBase64, 'base64');
    if (iv.length !== 12 || encrypted.length <= 16 || encrypted.length > maxPlaintextBytes + 16) {
      throw new Error();
    }
    key = deriveKey(privateKey, message.senderPublicKeySpkiBase64, iv);
    const cipher = createDecipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad(deviceId, message));
    cipher.setAuthTag(encrypted.subarray(-16));
    pending = cipher.update(encrypted.subarray(0, -16));
    tail = cipher.final();
    plaintext = Buffer.concat([pending, tail]);
    return projectFields(JSON.parse(plaintext.toString('utf8')) as BrowserSecretFields);
  } catch {
    throw new Error('Browser secret envelope could not be opened');
  } finally {
    key?.fill(0);
    pending?.fill(0);
    tail?.fill(0);
    plaintext?.fill(0);
  }
}

function projectFields(fields: BrowserSecretFields): BrowserSecretFields {
  const result: BrowserSecretFields = {};
  for (const kind of ['username', 'password', 'totp'] as const) {
    const value = fields[kind];
    if (value !== undefined) {
      if (typeof value !== 'string' || value.length === 0 || value.length > 8_192 ||
          (kind === 'totp' && !/^\d{6}$/.test(value))) {
        throw new Error();
      }
      result[kind] = value;
    }
  }
  if (!Object.keys(result).length) {
    throw new Error();
  }
  return result;
}

function deriveKey(privateKey: KeyObject, peerSpki: string, iv: Buffer): Buffer {
  if (peerSpki.length > 128) {
    throw new Error();
  }
  const publicKey = createPublicKey({ key: Buffer.from(peerSpki, 'base64'), type: 'spki', format: 'der' });
  if (publicKey.asymmetricKeyType !== 'x25519') {
    throw new Error();
  }
  const secret = diffieHellman({ privateKey, publicKey });
  try {
    return Buffer.from(hkdfSync('sha256', secret, iv, 'omni-hub browser autofill v1', 32));
  } finally {
    secret.fill(0);
  }
}

function aad(deviceId: string, request: SecretRequest): Buffer {
  return Buffer.from(JSON.stringify([
    'omni-hub browser autofill v1', deviceId, request.requestId, request.formToken,
    request.expectedTopLevelOrigin, request.autoSubmit, request.maskDurationMs, request.operatorLeaseId ?? null,
  ]), 'utf8');
}
