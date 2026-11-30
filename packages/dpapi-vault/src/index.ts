import type { CredentialMetadata, VaultSecretPayload } from '@omni-hub/shared-types';

/** Local Windows DPAPI store. Secret lookup is for the in-process vault consumer only. */
export interface DpapiVaultStore {
  listMetadata(): Promise<CredentialMetadata[]>;
  importApplePasswordsCsv(csvFilePath: string, shredAfterImport?: boolean): Promise<number>;
  resolveSecret(credentialId: string, options?: { includeTotp?: boolean; allowedOrigin?: string }): Promise<VaultSecretPayload | null>;
}

export { EncryptedDpapiVaultStore, selectWindowsVaultProtector, type WindowsVaultProtectorMode } from './store.js';
export { WindowsDpapiProtector, type VaultProtector } from './windows-dpapi.js';
export { WindowsTpmDpapiProtector } from './windows-tpm-dpapi.js';
export { generateVaultTotp } from './totp.js';
export { chooseAppleExport } from './operator-file-picker.js';
