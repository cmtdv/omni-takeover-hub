/**
 * Unified Device & Mutual-Exclusion Session State Contracts
 */

export type DeviceKind = 'cloud-browser' | 'android-phone' | 'ios-phone';

export type SessionControlState =
  | 'OFFLINE'
  | 'PREVIEW_ONLY'        // Operator-visible stream with no control or credential actions
  | 'AGENT_ACTIVE'        // Bot is actively driving the browser or phone
  | 'AUTOFILL_IN_FLIGHT'  // Blind credential injection in progress (screenshots masked)
  | 'NEED_HUMAN_TAKEOVER' // Waiting for human operator (captcha, unknown login, 2FA prompt)
  | 'HUMAN_TAKEOVER'      // Human holds exclusive lease lock; bot commands are paused
  | 'CIRCUIT_BROKEN';     // >= 2 consecutive unattended auth failures; auto-retry halted

/** Lease release restores the pre-acquisition state. HUMAN_TAKEOVER is lease-managed. */
export const sessionControlTransitions = {
  OFFLINE: ['AGENT_ACTIVE', 'NEED_HUMAN_TAKEOVER', 'CIRCUIT_BROKEN', 'PREVIEW_ONLY'],
  PREVIEW_ONLY: ['OFFLINE'],
  AGENT_ACTIVE: ['OFFLINE', 'AUTOFILL_IN_FLIGHT', 'NEED_HUMAN_TAKEOVER', 'HUMAN_TAKEOVER', 'CIRCUIT_BROKEN'],
  AUTOFILL_IN_FLIGHT: ['OFFLINE', 'AGENT_ACTIVE', 'NEED_HUMAN_TAKEOVER', 'CIRCUIT_BROKEN'],
  NEED_HUMAN_TAKEOVER: ['OFFLINE', 'AGENT_ACTIVE', 'HUMAN_TAKEOVER', 'CIRCUIT_BROKEN'],
  HUMAN_TAKEOVER: ['OFFLINE', 'AGENT_ACTIVE', 'NEED_HUMAN_TAKEOVER', 'CIRCUIT_BROKEN'],
  CIRCUIT_BROKEN: ['OFFLINE', 'AGENT_ACTIVE', 'NEED_HUMAN_TAKEOVER', 'HUMAN_TAKEOVER'],
} as const satisfies Record<SessionControlState, readonly SessionControlState[]>;

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DeviceDescriptor {
  deviceId: string;
  name: string;
  kind: DeviceKind;
  agentName?: string;
  tags: string[];
  state: SessionControlState;
  currentContext?: {
    /** Verified top-level Origin for web (e.g. "https://x.com") or App package/bundle ID */
    targetIdentifier: string;
    title?: string;
    detectedAuthFields?: Array<'username' | 'password' | 'totp'>;
    maskedRegions?: BoundingBox[];
  };
  streamInfo: {
    width: number;
    height: number;
    fps: number;
    transport: 'cdp-screencast' | 'scrcpy-h264' | 'airplay-uxplay' | 'uvc-capture' | 'wda-mjpeg';
  };
  lastSeenAt: string;
}

export interface TakeoverLease {
  leaseId: string;
  deviceId: string;
  operatorId: string;
  reason: 'manual' | 'auth_prompt' | 'captcha' | 'circuit_breaker' | 'risk_check';
  acquiredAt: string;
  expiresAt: string;
}

export interface InterventionEvent {
  eventId: string;
  deviceId: string;
  severity: 'info' | 'warning' | 'critical';
  reason: 'unknown_credential' | 'circuit_breaker_tripped' | 'captcha_detected' | 'agent_requested';
  targetIdentifier: string;
  message: string;
  createdAt: string;
  resolvedAt?: string;
}
