import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { chooseAppleExport, EncryptedDpapiVaultStore } from '@omni-hub/dpapi-vault';
import { HubDatabase } from './db/index.js';
import { createHubServer } from './gateway/server.js';
import type { HubCredentialSource } from './gateway/hub-control.js';
import { OnePasswordServiceAccountProvider } from './vault/one-password-service-account.js';

const accessConfig = z.object({
  operators: z.array(z.object({ operatorId: z.string(), token: z.string() })).min(1),
  agents: z.array(z.object({ agentName: z.string(), token: z.string() })).default([]),
  sidecars: z.array(z.object({
    deviceId: z.string(), agentName: z.string(), name: z.string(), token: z.string(),
  })).default([]),
});

async function main(): Promise<void> {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  try {
    process.loadEnvFile(resolve(root, '.env'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const access = accessConfig.parse(JSON.parse(process.env.HUB_ACCESS_JSON ?? '{}'));
  const port = Number(process.env.HUB_PORT ?? 4780);
  const host = process.env.HUB_HOST ?? '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || (host !== '127.0.0.1' && host !== '::1')) {
    throw new Error('Hub requires a valid loopback listen address and port');
  }
  const path = resolve(root, process.env.HUB_SQLITE_PATH ?? './data/omni-hub.sqlite');
  await mkdir(dirname(path), { recursive: true });
  const db = new HubDatabase(path);
  const apple = process.platform === 'win32'
    ? new EncryptedDpapiVaultStore(resolve(root, process.env.DPAPI_VAULT_PATH ?? './data/apple-passwords.dpapi'))
    : undefined;
  const onePassword = new OnePasswordServiceAccountProvider();
  const refreshAppleMetadata = async () => {
    for (const metadata of await apple?.listMetadata() ?? []) {
      db.saveCredentialMetadata(metadata);
    }
  };
  let appleDialogOpen = false;
  async function localAppleDialog<T>(action: () => Promise<T>): Promise<T> {
    if (appleDialogOpen) {
      throw new Error('A local Apple Passwords action is already open');
    }
    appleDialogOpen = true;
    try {
      return await action();
    } finally {
      appleDialogOpen = false;
    }
  }
  const sources: HubCredentialSource = {
    resolve: async (metadata, target, includeTotp) => {
      if (metadata.source === '1password-service-account') {
        return onePassword.resolveSecret(metadata.credentialId, target, { includeTotp });
      }
      if (target.kind !== 'web' || !apple) {
        return null;
      }
      return apple.resolveSecret(metadata.credentialId, { includeTotp, allowedOrigin: target.origin });
    },
    addOnePassword: (credentialId, target) => onePassword.getMetadata(credentialId, target),
    chooseAppleImport: apple && (() => localAppleDialog(async () => {
      const selection = await chooseAppleExport();
      if (!selection) return null;
      const imported = await apple.importApplePasswordsCsv(selection);
      await refreshAppleMetadata();
      return imported;
    })),
    importAppleClipboard: apple && ((input) => localAppleDialog(async () => {
      await apple.importOperatorClipboard(input);
      await refreshAppleMetadata();
    })),
  };
  try {
    await refreshAppleMetadata();
    const { app } = await createHubServer({
      db, credentials: sources, access,
      consoleOrigins: (process.env.HUB_CONSOLE_ORIGINS ?? 'http://localhost:3000,http://127.0.0.1:3000')
        .split(',').map((origin) => origin.trim()).filter(Boolean),
    });
    app.addHook('onClose', () => db.close());
    await app.listen({ host, port });
    process.stdout.write('OmniTakeover Hub is listening on loopback.\n');
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => void app.close().catch(() => { process.exitCode = 1; }));
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

void main().catch(() => {
  process.stderr.write('OmniTakeover Hub could not start. Check local configuration.\n');
  process.exitCode = 1;
});
