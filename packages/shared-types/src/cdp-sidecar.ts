import type { BoundingBox } from './device.js';

export type BrowserAuthFieldKind = 'username' | 'password' | 'totp';

/** Internal format, permitted only inside the authenticated encrypted envelope. */
export type BrowserSecretFields = Partial<Record<BrowserAuthFieldKind, string>>;

/**
 * Outbound WebSocket Protocol between Cloud Bot `@omni-hub/cdp-sidecar` and `hub-server`
 */

export type SidecarToHubMessage =
  | {
      type: 'SIDECAR_REGISTER';
      deviceId: string;
      name: string;
      agentName: string;
      viewport: { width: number; height: number };
      publicKeySpkiBase64: string; // Ephemeral X25519/ECDH or RSA-OAEP key for E2EE secret delivery
    }
  | {
      type: 'SCREENCAST_FRAME';
      deviceId: string;
      timestamp: number;
      format: 'jpeg' | 'webp';
      dataBase64: string;
      topLevelOrigin: string;
      pageTitle: string;
      masked: boolean;
      /** Source viewport geometry, independent of the encoded image dimensions. */
      viewport?: { width: number; height: number };
    }
  | {
      type: 'LOGIN_FORM_DETECTED';
      deviceId: string;
      verifiedTopLevelOrigin: string;
      pageUrl: string;
      formToken: string;
      fields: Array<{
        kind: BrowserAuthFieldKind;
        selector: string;
        bounds: BoundingBox;
      }>;
    }
  | {
      type: 'BLIND_INJECT_ACK';
      requestId: string;
      deviceId: string;
      success: boolean;
      errorCode?: string;
    }
  | {
      type: 'AGENT_PAUSE_ACK';
      deviceId: string;
      leaseId: string;
    }
  | {
      type: 'LOGIN_FORM_CLEARED';
      deviceId: string;
      formToken: string;
    };

export type HubToSidecarMessage =
  | {
      type: 'SET_STREAM_PROFILE';
      fps: number;
      quality: number;
    }
  | {
      type: 'SET_AGENT_PAUSE';
      paused: boolean;
      leaseId?: string;
      expiresAt?: string;
      reason?: string;
    }
  | {
      type: 'HUMAN_INPUT_EVENT';
      leaseId: string;
      event:
        | { kind: 'mouseMoved' | 'mousePressed' | 'mouseReleased'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
        | { kind: 'mouseWheel'; x: number; y: number; deltaX: number; deltaY: number }
        | { kind: 'keyDown' | 'keyUp' | 'char'; key: string; code?: string; text?: string; modifiers?: number };
    }
  | {
      type: 'BLIND_SECRET_INJECT';
      requestId: string;
      expectedTopLevelOrigin: string;
      formToken: string;
      /** Present for an operator-initiated autofill under an acknowledged lease. */
      operatorLeaseId?: string;
      senderPublicKeySpkiBase64: string;
      /** AES-256-GCM ciphertext followed by its 16-byte authentication tag. */
      encryptedPayloadBase64: string;
      ivBase64: string;
      autoSubmit: boolean;
      maskDurationMs: number;
    };
