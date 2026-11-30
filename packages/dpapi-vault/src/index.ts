import type { CredentialMetadata, VaultSecretPayload } from '@omni-hub/shared-types';

/**
 * Stub interface for TASK-02:
 * Windows 11 DPAPI hardware-bound vault & Apple Passwords CSV offline importer.
 */
export interface DpapiVaultStore {
  listMetadata(): Promise<CredentialMetadata[]>;
  importApplePasswordsCsv(csvFilePath: string, shredAfterImport?: boolean): Promise<number>;
  resolveSecret(credentialId: string): Promise<VaultSecretPayload | null>;
}
