/**
 * Unified Device & Mutual-Exclusion Session State Contracts
 */

export type DeviceKind = 'cloud-browser' | 'android-phone' | 'ios-phone';

export type SessionControlState =
  | 'OFFLINE'
  | 'AGENT_ACTIVE'        // Bot is actively driving the browser or phone
  | 'AUTOFILL_IN_FLIGHT'  // Blind credential injection in progress (screenshots masked)
  | 'NEED_HUMAN_TAKEOVER' // Waiting for human operator (captcha, unknown login, 2FA prompt)
  | 'HUMAN_TAKEOVER'      // Human holds exclusive lease lock; bot commands are paused
  | 'CIRCUIT_BROKEN';     // >= 2 consecutive unattended auth failures; auto-retry halted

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
