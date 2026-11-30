import type { DeviceDescriptor, MobileDeviceDriver } from '@omni-hub/shared-types';

export * from './db/index.js';
export * from './sessions/session-registry.js';
export * from './sessions/takeover-lease-manager.js';

/**
 * Hub Server Entrypoint Stub (Implemented across TASK-01, TASK-03, TASK-05, TASK-07, TASK-08)
 */
export interface HubServerBootstrap {
  port: number;
  listDevices(): DeviceDescriptor[];
  registerMobileDriver(driver: MobileDeviceDriver): void;
}
