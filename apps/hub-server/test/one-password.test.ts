import { AutofillBehavior, ItemCategory, ItemFieldType, ItemState } from '@1password/sdk';
import type { Item, ItemOverview, VaultOverview } from '@1password/sdk';
import { expect, it, vi } from 'vitest';
import { OnePasswordServiceAccountProvider } from '../src/vault/one-password-service-account.js';

const fixtureUsername = 'fixture-user';
const fixturePassword = 'fixture-credential-value';
const fixtureOtp = 'otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP';
const date = new Date(0);
const vault = { id: 'dedicated', title: 'Agent-Unattended' } as VaultOverview;
const origin = { kind: 'web', origin: 'https://example.com' } as const;
const overview = {
  id: 'entry',
  vaultId: vault.id,
  title: 'Example',
  category: ItemCategory.Login,
  state: ItemState.Active,
  websites: [{
    url: 'https://example.com/login',
    label: 'website',
    autofillBehavior: AutofillBehavior.AnywhereOnWebsite,
  }],
  tags: ['app:com.example.app', 'other'],
  updatedAt: date,
  createdAt: date,
} satisfies ItemOverview;
const item = {
  ...overview,
  notes: 'private',
  sections: [],
  files: [],
  version: 1,
  fields: [
    { id: 'username', title: 'username', value: fixtureUsername, fieldType: ItemFieldType.Text },
    { id: 'password', title: 'password', value: fixturePassword, fieldType: ItemFieldType.Concealed },
    { id: 'otp', title: 'otp', value: fixtureOtp, fieldType: ItemFieldType.Totp },
  ],
} satisfies Item;

function fixture() {
  const client = {
    vaults: { list: vi.fn(async () => [vault, { ...vault, id: 'personal', title: 'Personal' }]) },
    items: {
      list: vi.fn(async (_vaultId: string) => [overview] as ItemOverview[]),
      get: vi.fn(async (_vaultId: string, _itemId: string) => item as Item),
    },
  };
  const provider = new OnePasswordServiceAccountProvider({ vaultName: vault.title, clientFactory: async () => client });
  return { client, provider };
}

it('holds the SDK lookup to the dedicated vault and returns only masked metadata', async () => {
  const { client, provider } = fixture();
  const metadata = await provider.getMetadata(item.id, origin);
  expect(metadata).toEqual({
    credentialId: 'entry',
    source: '1password-service-account',
    label: 'Example',
    allowedOrigins: ['https://example.com'],
    allowedAppIds: ['com.example.app'],
    usernameHint: '***',
    hasTotp: true,
    updatedAt: date.toISOString(),
  });
  for (const value of [fixtureUsername, fixturePassword, fixtureOtp]) {
    expect(JSON.stringify(metadata)).not.toContain(value);
  }
  expect(client.items.get).toHaveBeenCalledWith(vault.id, item.id);
  await expect(provider.resolveSecret(item.id, { kind: 'mobile', appId: 'com.example.app' })).resolves.toEqual({
    credentialId: item.id, username: fixtureUsername, password: fixturePassword,
  });
});

it('skips secret reads for unknown, archived or mismatched bindings and verifies the item again', async () => {
  const { client, provider } = fixture();
  await expect(provider.resolveSecret(item.id, { kind: 'web', origin: 'https://sub.example.com' })).resolves.toBeNull();
  await expect(provider.resolveSecret('another', origin)).resolves.toBeNull();
  client.items.list.mockResolvedValueOnce([{ ...overview, state: ItemState.Archived }]);
  await expect(provider.resolveSecret(item.id, origin)).resolves.toBeNull();
  expect(client.items.get).not.toHaveBeenCalled();
  client.items.get.mockResolvedValueOnce({ ...item, websites: [] });
  await expect(provider.resolveSecret(item.id, origin)).resolves.toBeNull();
  client.items.get.mockResolvedValueOnce({ ...item, vaultId: 'elsewhere' });
  await expect(provider.resolveSecret(item.id, origin)).resolves.toBeNull();
});

it('redacts upstream errors and can retry a failed SDK connection', async () => {
  const { client } = fixture();
  const clientFactory = vi.fn()
    .mockRejectedValueOnce(new Error(fixturePassword))
    .mockResolvedValue(client);
  const provider = new OnePasswordServiceAccountProvider({ vaultName: vault.title, clientFactory });
  await expect(provider.resolveSecret(item.id, origin)).rejects.toThrow(/^1Password credential lookup failed$/);
  await expect(provider.resolveSecret(item.id, origin)).resolves.toMatchObject({ credentialId: item.id });
  expect(clientFactory).toHaveBeenCalledTimes(2);
});
