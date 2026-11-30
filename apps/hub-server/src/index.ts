import type { DeviceDescriptor, MobileDeviceDriver } from '@omni-hub/shared-types';

export * from './db/index.js';
export * from './sessions/session-registry.js';
export * from './sessions/takeover-lease-manager.js';
export * from './policy/autofill-policy-engine.js';
export * from './policy/circuit-breaker.js';
export * from './vault/one-password-service-account.js';
export * from './gateway/server.js';
export { AndroidScrcpyDriver } from './bridges/android/android-driver.js';
export { AndroidDiscovery } from './bridges/android/discovery.js';
export {
  assertValidComPort,
  Esp32KvmChannel,
  IosEsp32KvmDriver,
  openWindowsComTransport,
  pixelToNormalized,
  type Esp32SerialLineTransport,
} from './bridges/ios-kvm/esp32-kvm-driver.js';
export { IosWdaUsbDriver, type WdaForegroundObservation, type WdaSessionOptions } from './bridges/ios-wda/wda-driver.js';

/**
 * Hub Server Entrypoint Stub (Implemented across TASK-01, TASK-03, TASK-05, TASK-07, TASK-08)
 */
export interface HubServerBootstrap {
  port: number;
  listDevices(): DeviceDescriptor[];
  registerMobileDriver(driver: MobileDeviceDriver): void;
}
