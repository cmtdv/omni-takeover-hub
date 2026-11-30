import { expect, it } from 'vitest';
import type { DeviceDescriptor, TakeoverLease } from '@omni-hub/shared-types';
import { listCompanionCandidates, reduceLeases, sortDevices, toViewportPoint } from '../src/console-state';

function tile(state: DeviceDescriptor['state'], name = state): DeviceDescriptor {
  return {
    deviceId: name, name, kind: 'cloud-browser', tags: [], state, lastSeenAt: new Date(0).toISOString(),
    streamInfo: { width: 1280, height: 720, fps: 1, transport: 'cdp-screencast' },
  };
}

it('sorts circuit and intervention states first and leaves the input untouched', () => {
  const original = [
    tile('OFFLINE'), tile('AGENT_ACTIVE'), tile('NEED_HUMAN_TAKEOVER'), tile('CIRCUIT_BROKEN'), tile('HUMAN_TAKEOVER'),
  ];
  expect(sortDevices(original).map(({ state }) => state)).toEqual([
    'CIRCUIT_BROKEN', 'NEED_HUMAN_TAKEOVER', 'HUMAN_TAKEOVER', 'AGENT_ACTIVE', 'OFFLINE',
  ]);
  expect(original[0].state).toBe('OFFLINE');
});

it('maps to the remote viewport and excludes the letterbox for landscape and portrait', () => {
  expect(toViewportPoint(450, 250, { width: 900, height: 500 }, { width: 1080, height: 1920 })).toEqual({
    x: 540, y: expect.closeTo(960),
  });
  expect(toViewportPoint(10, 250, { width: 900, height: 500 }, { width: 1080, height: 1920 })).toBeNull();
  expect(toViewportPoint(500, 250, { width: 1000, height: 500 }, { width: 1600, height: 900 })).toEqual({
    x: expect.closeTo(800), y: expect.closeTo(450),
  });
});

it('enables only acknowledged leases and ignores an end event for an earlier lease', () => {
  const lease: TakeoverLease = {
    deviceId: 'device-1', leaseId: 'lease-1', operatorId: 'operator', reason: 'manual',
    acquiredAt: new Date(1).toISOString(), expiresAt: new Date(10_000).toISOString(),
  };
  const waiting = reduceLeases({}, { type: 'granted', lease });
  expect(waiting[lease.deviceId].ready).toBe(false);
  const ready = reduceLeases(waiting, { type: 'ready', lease });
  expect(ready[lease.deviceId].ready).toBe(true);
  expect(reduceLeases(ready, { type: 'granted', lease })[lease.deviceId].ready).toBe(true);
  expect(reduceLeases(ready, { type: 'ended', deviceId: lease.deviceId, leaseId: 'old' })).toBe(ready);
  expect(reduceLeases(ready, { type: 'ended', deviceId: lease.deviceId, leaseId: lease.leaseId })).toEqual({});
  expect(reduceLeases(ready, { type: 'disconnected' })).toEqual({});
});

it('lists online companion viewports prioritizing phones and excluding primary/offline devices', () => {
  const devices: DeviceDescriptor[] = [
    { ...tile('HUMAN_TAKEOVER', 'primary-browser'), deviceId: 'b1', kind: 'cloud-browser' },
    { ...tile('OFFLINE', 'offline-phone'), deviceId: 'p0', kind: 'ios-phone' },
    { ...tile('AGENT_ACTIVE', 'other-browser'), deviceId: 'b2', kind: 'cloud-browser' },
    { ...tile('PREVIEW_ONLY', 'airplay-iphone'), deviceId: 'p1', kind: 'ios-phone' },
    { ...tile('AGENT_ACTIVE', 'pixel-android'), deviceId: 'p2', kind: 'android-phone' },
  ];
  expect(listCompanionCandidates(devices, 'b1').map((d) => d.deviceId)).toEqual(['p2', 'p1', 'b2']);
});
