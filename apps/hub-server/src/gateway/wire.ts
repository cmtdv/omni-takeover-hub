import { z } from 'zod';
import type { ConsoleToHubMessage, SidecarToHubMessage } from '@omni-hub/shared-types';
import { verifiedTargetIdentifier } from '../policy/auth-target.js';

export const identifier = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
export const webOrigin = z.string().max(512)
  .refine((origin) => verifiedTargetIdentifier({ kind: 'web', origin }) === origin);
export const authTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('web'), origin: webOrigin }),
  z.object({ kind: z.literal('mobile'), appId: z.string().max(256)
    .refine((appId) => verifiedTargetIdentifier({ kind: 'mobile', appId }) === appId) }),
]);
const authField = z.enum(['username', 'password', 'totp']);
const dimension = z.number().positive().max(8_192);
const coordinate = z.number().min(-8_192).max(8_192);
const viewport = z.object({ width: dimension, height: dimension });
const bounds = z.object({ x: coordinate, y: coordinate, ...viewport.shape });

export const sidecarWire = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('SIDECAR_REGISTER'), deviceId: identifier, agentName: identifier,
    name: z.string().max(128), viewport, publicKeySpkiBase64: z.string().max(128),
  }),
  z.object({
    type: z.literal('SCREENCAST_FRAME'), deviceId: identifier, timestamp: z.number(),
    format: z.enum(['jpeg', 'webp']), dataBase64: z.string().max(3_000_000),
    topLevelOrigin: webOrigin, pageTitle: z.string().max(512), masked: z.boolean(), viewport: viewport.optional(),
  }),
  z.object({
    type: z.literal('LOGIN_FORM_DETECTED'), deviceId: identifier, verifiedTopLevelOrigin: webOrigin,
    formToken: identifier, pageUrl: z.string().max(1_024),
    fields: z.array(z.object({
      kind: authField, selector: z.string().regex(/^input:\d{1,4}$/), bounds,
    })).min(1).max(3),
  }),
  z.object({ type: z.literal('LOGIN_FORM_CLEARED'), deviceId: identifier, formToken: identifier }),
  z.object({ type: z.literal('AGENT_PAUSE_ACK'), deviceId: identifier, leaseId: identifier }),
  z.object({
    type: z.literal('BLIND_INJECT_ACK'), deviceId: identifier, requestId: identifier, success: z.boolean(),
    errorCode: identifier.optional(),
  }),
]) satisfies z.ZodType<SidecarToHubMessage>;

const inputEvent = z.union([
  z.object({
    kind: z.enum(['mouseMoved', 'mousePressed', 'mouseReleased']), x: coordinate, y: coordinate,
    button: z.enum(['left', 'right', 'middle']).optional(), clickCount: z.number().int().min(1).max(2).optional(),
  }),
  z.object({
    kind: z.literal('mouseWheel'), x: coordinate, y: coordinate,
    deltaX: z.number().min(-10_000).max(10_000), deltaY: z.number().min(-10_000).max(10_000),
  }),
  z.object({
    kind: z.enum(['keyDown', 'keyUp', 'char']), key: z.string().min(1).max(64),
    code: z.string().max(64).optional(), text: z.string().max(32).optional(),
    modifiers: z.number().int().min(0).max(15).optional(),
  }),
]);
export const consoleWire = z.object({
  type: z.literal('HUMAN_INPUT_EVENT'), deviceId: identifier, leaseId: identifier, event: inputEvent,
}) satisfies z.ZodType<ConsoleToHubMessage>;

export function decodeWire<T>(wire: z.ZodType<T>, raw: string): T | null {
  try {
    const result = wire.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
