import type { DeviceDescriptor, MobileDeviceDriver } from '@omni-hub/shared-types';

/**
 * Hub Server Entrypoint Stub (Implemented across TASK-01, TASK-03, TASK-05, TASK-07, TASK-08)
 */
export interface HubServerBootstrap {
  port: number;
  listDevices(): DeviceDescriptor[];
  registerMobileDriver(driver: MobileDeviceDriver): void;
}
