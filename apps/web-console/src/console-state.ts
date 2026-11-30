import type { DeviceDescriptor, HubToConsoleMessage, SessionControlState, TakeoverLease } from '@omni-hub/shared-types';

export const stateLabels: Record<SessionControlState, string> = {
  OFFLINE: '离线',
  PREVIEW_ONLY: '只读预览',
  AGENT_ACTIVE: 'Agent 运行中',
  AUTOFILL_IN_FLIGHT: '安全填密中',
  NEED_HUMAN_TAKEOVER: '等待人工',
  HUMAN_TAKEOVER: '人工接管中',
  CIRCUIT_BROKEN: '已熔断',
};

export const kindLabels: Record<DeviceDescriptor['kind'], string> = {
  'cloud-browser': '云端浏览器',
  'android-phone': 'Android',
  'ios-phone': 'iPhone',
};

const priorities: Record<SessionControlState, number> = {
  CIRCUIT_BROKEN: 0,
  NEED_HUMAN_TAKEOVER: 1,
  HUMAN_TAKEOVER: 2,
  AUTOFILL_IN_FLIGHT: 3,
  AGENT_ACTIVE: 4,
  PREVIEW_ONLY: 5,
  OFFLINE: 6,
};

export function needsAttention(state: SessionControlState): boolean {
  return state === 'CIRCUIT_BROKEN' || state === 'NEED_HUMAN_TAKEOVER';
}

export function sortDevices(devices: DeviceDescriptor[]): DeviceDescriptor[] {
  return [...devices].sort((a, b) => priorities[a.state] - priorities[b.state] || a.name.localeCompare(b.name, 'zh-CN'));
}

export function listCompanionCandidates(devices: DeviceDescriptor[], primaryDeviceId: string): DeviceDescriptor[] {
  const isPhone = (kind: DeviceDescriptor['kind']) => kind === 'android-phone' || kind === 'ios-phone';
  return devices
    .filter((device) => device.deviceId !== primaryDeviceId && device.state !== 'OFFLINE')
    .sort((a, b) => Number(isPhone(b.kind)) - Number(isPhone(a.kind)) ||
      priorities[a.state] - priorities[b.state] ||
      a.name.localeCompare(b.name, 'zh-CN'));
}

export interface Viewport { width: number; height: number }

export function contain(container: Viewport, viewport: Viewport) {
  if (container.width <= 0 || container.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return null;
  }
  const scale = Math.min(container.width / viewport.width, container.height / viewport.height);
  const width = viewport.width * scale;
  const height = viewport.height * scale;
  return { x: (container.width - width) / 2, y: (container.height - height) / 2, width, height, scale };
}

export function toViewportPoint(x: number, y: number, container: Viewport, viewport: Viewport) {
  const fit = contain(container, viewport);
  if (!fit || x < fit.x || y < fit.y || x >= fit.x + fit.width || y >= fit.y + fit.height) {
    return null;
  }
  return { x: (x - fit.x) / fit.scale, y: (y - fit.y) / fit.scale };
}

export interface ConsoleLease {
  lease: TakeoverLease;
  ready: boolean;
}

type End = Extract<HubToConsoleMessage, { type: 'LEASE_ENDED' }>;
export type LeaseAction =
  | { type: 'granted' | 'ready'; lease: TakeoverLease }
  | { type: 'ended'; deviceId: End['deviceId']; leaseId: End['leaseId'] }
  | { type: 'disconnected' };
type Leases = Record<string, ConsoleLease>;

export function reduceLeases(state: Leases, action: LeaseAction): Leases {
  if (action.type === 'disconnected') {
    return {};
  }
  if (action.type === 'ended') {
    if (state[action.deviceId]?.lease.leaseId !== action.leaseId) {
      return state;
    }
    const next = { ...state };
    delete next[action.deviceId];
    return next;
  }
  const { lease } = action;
  const existing = state[lease.deviceId];
  if (existing && existing.lease.leaseId !== lease.leaseId &&
      Date.parse(existing.lease.acquiredAt) > Date.parse(lease.acquiredAt)) {
    return state;
  }
  const sameLease = existing?.lease.leaseId === lease.leaseId;
  const value = sameLease && Date.parse(existing.lease.expiresAt) > Date.parse(lease.expiresAt) ? existing.lease : lease;
  return {
    ...state,
    [lease.deviceId]: { lease: value, ready: action.type === 'ready' || Boolean(sameLease && existing.ready) },
  };
}
