import type { HubToSidecarMessage, SidecarToHubMessage } from '@omni-hub/shared-types';
import type { AgentPauseGate } from './agent-pause-gate.js';

export interface CdpSidecarOptions {
  hubWsUrl: string;
  hubAuthToken: string;
  cdpHttpOrWsEndpoint: string;
  targetId?: string;
  deviceId: string;
  agentName: string;
  name?: string;
  allowedOrigins: readonly string[];
  agentGate: AgentPauseGate;
}

export type { HubToSidecarMessage, SidecarToHubMessage };
export { AgentPauseGate } from './agent-pause-gate.js';
export { CdpSidecar } from './cdp-sidecar.js';
export { generateSidecarKey, openBrowserSecret, sealBrowserSecret } from './secret-envelope.js';
