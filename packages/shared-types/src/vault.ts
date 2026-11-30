/**
 * Unattended Vault, Policy Engine & Blind Injection Contracts
 *
 * SECURITY INVARIANT:
 * Plaintext secrets MUST NEVER be serialized into logs, agent tool responses,
 * or UI state payloads. Secrets exist transiently inside `VaultSecretPayload`
 * only within Hub Server memory -> encrypted transport -> Runner injection sink.
 */

export type CredentialSource = '1password-service-account' | 'apple-passwords-dpapi';

export interface CredentialMetadata {
  credentialId: string;
  source: CredentialSource;
  label: string;
  /** Exact allowed web origins, e.g. ["https://x.com", "https://github.com"] */
  allowedOrigins: string[];
  /** Exact allowed mobile package/bundle IDs, e.g. ["com.twitter.android", "com.atebits.Tweetie2"] */
  allowedAppIds: string[];
  usernameHint: string;
  hasTotp: boolean;
  updatedAt: string;
}

/**
 * Internal-only in-memory secret structure. Never log or JSON.stringify to responses.
 */
export interface VaultSecretPayload {
  credentialId: string;
  username: string;
  password: string;
  totpCode?: string;
}

export interface AutofillPolicyRule {
  ruleId: string;
  enabled: boolean;
  /** Allowed agent IDs or "*" */
  agentPattern: string;
  /** Allowed device IDs or "*" */
  devicePattern: string;
  /** Exact web origin or mobile app package/bundle ID */
  targetIdentifier: string;
  credentialId: string;
  autoSubmit: boolean;
  maxConsecutiveFailures: number;
}

export interface CircuitBreakerStatus {
  key: string; // `${deviceId}::${targetIdentifier}`
  consecutiveFailures: number;
  tripped: boolean;
  lastAttemptAt?: string;
  trippedReason?: string;
}

export interface BlindAutofillRequest {
  requestId: string;
  deviceId: string;
  agentName?: string;
  verifiedTargetIdentifier: string;
  requestedFields: Array<'username' | 'password' | 'totp'>;
}

/** Set by the device adapter after verifying the active top-level origin or app. */
export type VerifiedAuthTarget =
  | { kind: 'web'; origin: string }
  | { kind: 'mobile'; appId: string };

export interface BlindAutofillOutcome {
  requestId: string;
  status: 'injected' | 'denied_by_policy' | 'circuit_open' | 'credential_not_found' | 'injection_error';
  fieldsInjected: Array<'username' | 'password' | 'totp'>;
  escalatedToHuman: boolean;
  auditMessage: string;
}
