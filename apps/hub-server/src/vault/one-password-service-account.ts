import { createClient, AutofillBehavior, ItemCategory, ItemFieldType, ItemState } from '@1password/sdk';
import type { Client, Item, ItemOverview, Website } from '@1password/sdk';
import { generateVaultTotp } from '@omni-hub/dpapi-vault';
import type { CredentialMetadata, VaultSecretPayload, VerifiedAuthTarget } from '@omni-hub/shared-types';
import { verifiedTargetIdentifier } from '../policy/auth-target.js';

type VaultClient = {
  vaults: Pick<Client['vaults'], 'list'>;
  items: Pick<Client['items'], 'list' | 'get'>;
};

interface ProviderOptions {
  vaultName?: string;
  clientFactory?: () => Promise<VaultClient>;
}

function websiteOrigins(websites: Website[]): string[] {
  const allowed = new Set<string>();
  const denied = new Set<string>();
  for (const website of websites) {
    try {
      const url = new URL(website.url);
      if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
        const origins = website.autofillBehavior === AutofillBehavior.Never ? denied : allowed;
        origins.add(url.origin);
      }
    } catch {
      // Invalid item metadata grants no access.
    }
  }
  return Array.from(allowed).filter((origin) => !denied.has(origin)).sort();
}

function itemAppIds(tags: string[]): string[] {
  const ids = new Set<string>();
  for (const tag of tags) {
    if (tag.startsWith('app:')) {
      const id = verifiedTargetIdentifier({ kind: 'mobile', appId: tag.slice(4) });
      if (id) {
        ids.add(id);
      }
    }
  }
  return Array.from(ids).sort();
}

function hasBinding(item: ItemOverview | Item, target: VerifiedAuthTarget, expected: string): boolean {
  if (item.category !== ItemCategory.Login && item.category !== ItemCategory.Password) {
    return false;
  }
  return target.kind === 'web' ? websiteOrigins(item.websites).includes(expected) : itemAppIds(item.tags).includes(expected);
}

async function environmentClient(): Promise<VaultClient> {
  const auth = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  if (!auth?.trim()) {
    throw new Error('A 1Password service account is required');
  }
  return createClient({ auth, integrationName: 'OmniTakeover Hub', integrationVersion: '0.1.0' });
}

export class OnePasswordServiceAccountProvider {
  readonly #vaultName: string;
  readonly #clientFactory: () => Promise<VaultClient>;
  #connection?: Promise<{ client: VaultClient; vaultId: string }>;

  constructor(options: ProviderOptions = {}) {
    this.#vaultName = options.vaultName ?? (process.env.OP_DEFAULT_VAULT_NAME || 'Agent-Unattended');
    this.#clientFactory = options.clientFactory ?? environmentClient;
  }

  async getMetadata(credentialId: string, target: VerifiedAuthTarget): Promise<CredentialMetadata | null> {
    return this.#read(credentialId, target, (item) => ({
      credentialId: item.id,
      source: '1password-service-account',
      label: item.title,
      allowedOrigins: websiteOrigins(item.websites),
      allowedAppIds: itemAppIds(item.tags),
      usernameHint: item.fields.some((field) => field.id === 'username' && field.value) ? '***' : '',
      hasTotp: item.fields.some((field) => field.fieldType === ItemFieldType.Totp && field.value),
      updatedAt: item.updatedAt.toISOString(),
    }));
  }

  async resolveSecret(
    credentialId: string,
    target: VerifiedAuthTarget,
    options?: { includeTotp?: boolean },
  ): Promise<VaultSecretPayload | null> {
    return this.#read(credentialId, target, async (item) => {
      const username = item.fields.find((field) => field.id === 'username')?.value ?? '';
      const password = item.fields.find((field) => field.id === 'password' && field.fieldType === ItemFieldType.Concealed)?.value;
      if (!password) {
        return null;
      }
      if (!options?.includeTotp) {
        return { credentialId, username, password };
      }
      const candidates = item.fields.filter((field) => field.fieldType === ItemFieldType.Totp && field.value);
      if (candidates.length !== 1) {
        return null;
      }
      const totpCode = await generateVaultTotp(candidates[0].value);
      return { credentialId, username, password, totpCode };
    });
  }

  async #read<T>(
    credentialId: string,
    target: VerifiedAuthTarget,
    project: (item: Item) => T | Promise<T>,
  ): Promise<T | null> {
    const expected = verifiedTargetIdentifier(target);
    if (!credentialId || !expected) {
      return null;
    }
    try {
      const { client, vaultId } = await this.#connect();
      const overviews = await client.items.list(vaultId, { type: 'ByState', content: { active: true, archived: false } });
      const candidates = overviews.filter((item) => item.id === credentialId && item.vaultId === vaultId &&
        item.state === ItemState.Active && hasBinding(item, target, expected));
      if (candidates.length !== 1) {
        return null;
      }
      const item = await client.items.get(vaultId, credentialId);
      return item.id === credentialId && item.vaultId === vaultId && hasBinding(item, target, expected)
        ? await project(item)
        : null;
    } catch {
      throw new Error('1Password credential lookup failed');
    }
  }

  #connect(): Promise<{ client: VaultClient; vaultId: string }> {
    this.#connection ??= this.#clientFactory().then(async (client) => {
      const vaults = await client.vaults.list({ decryptDetails: true });
      const matches = vaults.filter((vault) => vault.title === this.#vaultName);
      if (matches.length !== 1) {
        throw new Error('Dedicated 1Password vault was not identified');
      }
      return { client, vaultId: matches[0].id };
    }).catch(() => {
      this.#connection = undefined;
      throw new Error('Dedicated 1Password vault could not be opened');
    });
    return this.#connection;
  }
}
