import type { AutofillPolicyRule, VerifiedAuthTarget } from '@omni-hub/shared-types';
import { verifiedTargetIdentifier } from './auth-target.js';
import { CircuitBreaker } from './circuit-breaker.js';

interface PolicyContext {
  deviceId: string;
  agentName?: string;
  verifiedTarget: VerifiedAuthTarget;
}

export type PolicyDecision =
  | { status: 'allowed'; rule: AutofillPolicyRule; targetIdentifier: string }
  | { status: 'denied_by_policy' | 'circuit_open' };

export class AutofillPolicyEngine {
  constructor(
    private readonly listRules: () => AutofillPolicyRule[],
    readonly circuitBreaker = new CircuitBreaker(),
  ) {}

  evaluate(context: PolicyContext): PolicyDecision {
    const targetIdentifier = verifiedTargetIdentifier(context.verifiedTarget);
    if (!targetIdentifier) {
      return { status: 'denied_by_policy' };
    }
    if (this.circuitBreaker.status(context.deviceId, targetIdentifier).tripped) {
      return { status: 'circuit_open' };
    }

    let selected: AutofillPolicyRule | undefined;
    let specificity = -1;
    let ambiguous = false;
    for (const rule of this.listRules()) {
      if (!rule.enabled || rule.targetIdentifier !== targetIdentifier ||
          (rule.agentPattern !== '*' && rule.agentPattern !== context.agentName) ||
          (rule.devicePattern !== '*' && rule.devicePattern !== context.deviceId)) {
        continue;
      }
      const score = Number(rule.agentPattern !== '*') + Number(rule.devicePattern !== '*');
      if (score > specificity) {
        selected = rule;
        specificity = score;
        ambiguous = false;
      } else if (score === specificity) {
        ambiguous = true;
      }
    }
    if (!selected || ambiguous) {
      return { status: 'denied_by_policy' };
    }
    return { status: 'allowed', rule: { ...selected }, targetIdentifier };
  }
}
