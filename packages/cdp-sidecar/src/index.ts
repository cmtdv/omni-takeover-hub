import type { HubToSidecarMessage, SidecarToHubMessage } from '@omni-hub/shared-types';

/**
 * Stub entry for TASK-04:
 * Outbound CDP probe for Grok Bot / GPT Bot cloud browsers.
 */
export interface CdpSidecarOptions {
  hubWsUrl: string;
  cdpHttpOrWsEndpoint: string;
  deviceId: string;
  agentName: string;
}

export type { HubToSidecarMessage, SidecarToHubMessage };
