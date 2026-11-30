import type { HubToSidecarMessage, SidecarToHubMessage } from './cdp-sidecar.js';
import type { DeviceDescriptor, InterventionEvent, TakeoverLease } from './device.js';

export type ConsoleToHubMessage = Extract<HubToSidecarMessage, { type: 'HUMAN_INPUT_EVENT' }> & { deviceId: string };

export type HubToConsoleMessage =
  | { type: 'DEVICES_SNAPSHOT'; devices: DeviceDescriptor[] }
  | { type: 'DEVICE_UPDATED'; device: DeviceDescriptor }
  | { type: 'INTERVENTION'; event: InterventionEvent }
  | { type: 'LEASE_READY'; lease: TakeoverLease }
  | { type: 'LEASE_ENDED'; deviceId: string; leaseId: string }
  | AndroidVideoPacket
  | Extract<SidecarToHubMessage, { type: 'SCREENCAST_FRAME' }>;

export interface AndroidVideoPacket {
  type: 'ANDROID_VIDEO';
  deviceId: string;
  timestampUs: number;
  viewport: { width: number; height: number };
  codec: string;
  keyframe: boolean;
  dataBase64: string;
}

export const consoleWebSocketProtocol = 'omni-console-v1';

export interface AuditEntry {
  deviceId: string;
  action: 'autofill' | 'takeover_acquire' | 'takeover_release';
  outcome: 'succeeded' | 'denied' | 'failed' | 'expired';
}

export interface AuditRecord extends AuditEntry {
  auditId: number;
  createdAt: string;
}
