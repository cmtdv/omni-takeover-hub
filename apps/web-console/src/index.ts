import type { DeviceDescriptor } from '@omni-hub/shared-types';

/**
 * Web Console Stub (Implemented in TASK-06 & TASK-10)
 */
export type OperatorViewportTile = Pick<DeviceDescriptor, 'deviceId' | 'name' | 'kind' | 'state' | 'streamInfo'>;
