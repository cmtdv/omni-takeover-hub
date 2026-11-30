import { expect, it } from 'vitest';
import type { AutofillPolicyRule, VerifiedAuthTarget } from '@omni-hub/shared-types';
import { AutofillPolicyEngine } from '../src/policy/autofill-policy-engine.js';
import { CircuitBreaker } from '../src/policy/circuit-breaker.js';

const rule: AutofillPolicyRule = {
  ruleId: 'rule-1',
  enabled: true,
  agentPattern: 'agent-1',
  devicePattern: '*',
  targetIdentifier: 'https://example.com',
  credentialId: 'credential-1',
  autoSubmit: false,
  maxConsecutiveFailures: 2,
};
const deviceId = 'device-1';
const context = (verifiedTarget: VerifiedAuthTarget) => ({ deviceId, agentName: 'agent-1', verifiedTarget });
const web = (origin: string) => context({ kind: 'web', origin });

it('accepts an exact origin and rejects deceptive domains, ports, URLs and HTTP downgrade', () => {
  const policy = new AutofillPolicyEngine(() => [rule]);
  expect(policy.evaluate(web(rule.targetIdentifier))).toEqual({
    status: 'allowed', rule, targetIdentifier: rule.targetIdentifier,
  });
  for (const origin of [
    'https://example.com.attacker.invalid', 'https://login.example.com', 'https://example.com:8443',
    'https://example.com@attacker.invalid', 'https://example.com/login', 'http://example.com', 'null',
  ]) {
    expect(policy.evaluate(web(origin))).toEqual({ status: 'denied_by_policy' });
  }
  const explicitHttp = new AutofillPolicyEngine(() => [{ ...rule, targetIdentifier: 'http://example.com' }]);
  expect(explicitHttp.evaluate(web('http://example.com')).status).toBe('allowed');
});

it('matches exact app and agent identifiers and fails closed on ambiguous matching rules', () => {
  const mobileRule = { ...rule, targetIdentifier: 'com.example.app' };
  const duplicate = { ...mobileRule, ruleId: 'rule-2', credentialId: 'credential-2' };
  const disabledRule = { ...duplicate, enabled: false };
  const mobile = context({ kind: 'mobile', appId: mobileRule.targetIdentifier });
  expect(new AutofillPolicyEngine(() => [mobileRule, disabledRule]).evaluate(mobile).status).toBe('allowed');
  expect(new AutofillPolicyEngine(() => [mobileRule, duplicate]).evaluate(mobile).status).toBe('denied_by_policy');
  const specific = { ...duplicate, devicePattern: deviceId };
  const policy = new AutofillPolicyEngine(() => [mobileRule, specific]);
  expect(policy.evaluate(mobile)).toMatchObject({ status: 'allowed', rule: specific });
  expect(policy.evaluate({ ...mobile, agentName: 'agent-2' }).status).toBe('denied_by_policy');
  expect(policy.evaluate(context({ kind: 'mobile', appId: 'com.example.app.fake' })).status).toBe('denied_by_policy');
});

it('trips on the second consecutive failure and stays open until manual reset', () => {
  let time = Date.parse('2026-01-01T00:00:00Z');
  const breaker = new CircuitBreaker(() => time);
  const target = rule.targetIdentifier;
  const policy = new AutofillPolicyEngine(() => [rule], breaker);
  expect(breaker.recordOutcome(deviceId, target, 'still_in_login')).toBeNull();
  expect(breaker.status(deviceId, target)).toMatchObject({ tripped: false, consecutiveFailures: 1 });
  time += 599_999;
  expect(breaker.recordOutcome(deviceId, target, 'still_in_login', 99)).toMatchObject({
    deviceId, targetIdentifier: target, severity: 'critical', reason: 'circuit_breaker_tripped',
  });
  expect(policy.evaluate(web(target)).status).toBe('circuit_open');
  time += 600_001;
  expect(breaker.recordOutcome(deviceId, target, 'left_login')).toBeNull();
  expect(policy.evaluate(web(target)).status).toBe('circuit_open');
  expect(breaker.status('other', target).tripped).toBe(false);
  expect(breaker.reset(deviceId, target)).toBe(true);
  expect(policy.evaluate(web(target)).status).toBe('allowed');
});

it('discards out-of-window failures, clears on success and isolates targets', () => {
  let now = 0;
  const breaker = new CircuitBreaker(() => now);
  const target = rule.targetIdentifier;
  breaker.recordOutcome(deviceId, target, 'still_in_login');
  now += 600_001;
  expect(breaker.recordOutcome(deviceId, target, 'still_in_login')).toBeNull();
  expect(breaker.status(deviceId, target).consecutiveFailures).toBe(1);
  const other = 'com.example.app';
  expect(breaker.recordOutcome(deviceId, other, 'still_in_login', 1)).toMatchObject({ targetIdentifier: other });
  expect(breaker.status(deviceId, target).tripped).toBe(false);
  breaker.recordOutcome(deviceId, target, 'left_login');
  expect(breaker.status(deviceId, target).consecutiveFailures).toBe(0);
});
