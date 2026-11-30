import { expect, it } from 'vitest';
import { sessionControlTransitions, type HubToSidecarMessage } from '../src/index.js';

it('enumerates valid state transitions and requires an eligible state for takeover', () => {
  const states = Object.keys(sessionControlTransitions);
  expect(states).toHaveLength(7);
  expect(sessionControlTransitions.PREVIEW_ONLY).toEqual(['OFFLINE']);
  for (const destinations of Object.values(sessionControlTransitions)) {
    expect(destinations.every((state) => states.includes(state))).toBe(true);
  }
  expect(Object.entries(sessionControlTransitions)
    .filter(([, destinations]) => destinations.some((state) => state === 'HUMAN_TAKEOVER'))
    .map(([state]) => state)).toEqual(['AGENT_ACTIVE', 'NEED_HUMAN_TAKEOVER', 'CIRCUIT_BROKEN']);
});

it('preserves the takeover pause message through JSON serialization', () => {
  const message = { type: 'SET_AGENT_PAUSE', paused: true, leaseId: 'lease-1' } satisfies HubToSidecarMessage;
  expect(JSON.parse(JSON.stringify(message))).toEqual(message);
});
