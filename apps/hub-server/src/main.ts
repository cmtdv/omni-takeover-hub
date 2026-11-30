import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  chooseAppleExport,
  EncryptedDpapiVaultStore,
  selectWindowsVaultProtector,
  type WindowsVaultProtectorMode,
} from '@omni-hub/dpapi-vault';
import { AndroidDiscovery } from './bridges/android/discovery.js';
import { assertValidComPort, IosEsp32KvmDriver, openWindowsComTransport } from './bridges/ios-kvm/esp32-kvm-driver.js';
import { airplayInput, startLocalPreview, uvcArguments } from './bridges/ios-preview/local-preview.js';
import { HubDatabase } from './db/index.js';
import { createHubServer } from './gateway/server.js';
import type { HubCredentialSource } from './gateway/hub-control.js';
import { identifier } from './gateway/wire.js';
import { OnePasswordServiceAccountProvider } from './vault/one-password-service-account.js';

const accessConfig = z.object({
  operators: z.array(z.object({ operatorId: z.string(), token: z.string() })).min(1),
  agents: z.array(z.object({ agentName: z.string(), token: z.string() })).default([]),
  sidecars: z.array(z.object({
    deviceId: z.string(), agentName: z.string(), name: z.string(), token: z.string(),
  })).default([]),
});
const androidConfig = z.object({
  bindings: z.array(z.object({
    serial: z.string().regex(/^[\w.:\[\]-]{1,192}$/),
    deviceId: identifier, agentName: identifier, name: z.string().min(1).max(128),
    allowedApps: z.array(z.string().regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/)).default([]),
    uiAutomator2: z.object({ endpoint: z.string().min(1), sessionId: z.string().min(1) }).optional(),
  })).min(1),
  scrcpyServerPath: z.string().min(1),
  scrcpyServerSha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
});
const previewConfig = z.object({
  deviceId: identifier,
  name: z.string().min(1).max(128),
  width: z.number().int().default(1280),
  height: z.number().int().default(720),
});
const uvcPreviewConfig = previewConfig.extend({
  captureDevice: z.string().min(1).max(256),
  deviceNumber: z.number().int().min(0).max(99).default(0),
});
const airplayPreviewConfig = previewConfig.extend({ rtpPort: z.number().int().min(1024).max(65_534) });
const iosKvmConfig = previewConfig.extend({
  comPort: z.string().min(4).max(8),
  baudRate: z.number().int().default(921_600),
  agentName: identifier.optional(),
  videoSource: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('uxplay-airplay'), rtpPort: z.number().int().min(1024).max(65_534) }),
    z.object({
      kind: z.literal('uvc-capture-card'),
      captureDevice: z.string().min(1).max(256),
      deviceNumber: z.number().int().min(0).max(99).default(0),
    }),
  ]),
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
  const android = process.env.HUB_ANDROID_JSON ? androidConfig.parse(JSON.parse(process.env.HUB_ANDROID_JSON)) : undefined;
  const uvc = process.env.HUB_UVC_PREVIEW_JSON ? uvcPreviewConfig.parse(JSON.parse(process.env.HUB_UVC_PREVIEW_JSON)) : undefined;
  const airplay = process.env.HUB_AIRPLAY_PREVIEW_JSON
    ? airplayPreviewConfig.parse(JSON.parse(process.env.HUB_AIRPLAY_PREVIEW_JSON)) : undefined;
  const iosKvm = process.env.HUB_IOS_KVM_JSON
    ? iosKvmConfig.parse(JSON.parse(process.env.HUB_IOS_KVM_JSON)) : undefined;
  if (uvc) {
    if (process.platform !== 'win32') throw new Error('UVC preview requires Windows DirectShow');
    uvcArguments(uvc);
  }
  if (airplay) airplayInput(airplay);
  if (iosKvm) {
    if (process.platform !== 'win32') throw new Error('iOS ESP32 KVM COM transport requires Windows');
    assertValidComPort(iosKvm.comPort, iosKvm.baudRate);
    if (iosKvm.videoSource.kind === 'uvc-capture-card') {
      uvcArguments({ ...iosKvm.videoSource, width: iosKvm.width, height: iosKvm.height });
    } else {
      airplayInput({ rtpPort: iosKvm.videoSource.rtpPort, width: iosKvm.width, height: iosKvm.height });
    }
  }
  const previews = [uvc, airplay].filter((preview) => preview !== undefined);
  const devices = [
    ...access.sidecars.map(({ deviceId }) => deviceId),
    ...(android?.bindings.map(({ deviceId }) => deviceId) ?? []),
    ...previews.map(({ deviceId }) => deviceId),
    ...(iosKvm ? [iosKvm.deviceId] : []),
  ];
  if (new Set(devices).size !== devices.length ||
      (android && new Set(android.bindings.map(({ serial }) => serial)).size !== android.bindings.length)) {
    throw new Error('Device bindings must be unique');
  }
  const port = Number(process.env.HUB_PORT ?? 4780);
  const host = process.env.HUB_HOST ?? '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || (host !== '127.0.0.1' && host !== '::1')) {
    throw new Error('Hub requires a valid loopback listen address and port');
  }
  const path = resolve(root, process.env.HUB_SQLITE_PATH ?? './data/omni-hub.sqlite');
  await mkdir(dirname(path), { recursive: true });
  const db = new HubDatabase(path);
  const protectorMode = z.enum(['auto', 'tpm', 'current-user']).default('auto')
    .parse(process.env.DPAPI_PROTECTOR_MODE ?? 'auto') as WindowsVaultProtectorMode;
  const vaultPath = resolve(root, process.env.DPAPI_VAULT_PATH ?? './data/apple-passwords.dpapi');
  let apple: EncryptedDpapiVaultStore | undefined;
  try {
    if (process.platform === 'win32') {
      const protector = await selectWindowsVaultProtector(vaultPath, protectorMode);
      apple = new EncryptedDpapiVaultStore(vaultPath, protector);
    }
  } catch (error) {
    db.close();
    throw error;
  }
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
    await apple?.migrateCurrentUserVault();
    await refreshAppleMetadata();
    const { app, control } = await createHubServer({
      db, credentials: sources, access,
      consoleOrigins: (process.env.HUB_CONSOLE_ORIGINS ?? 'http://localhost:3000,http://127.0.0.1:3000')
        .split(',').map((origin) => origin.trim()).filter(Boolean),
    });
    const discovery = android && new AndroidDiscovery({
      ...android, scrcpyServerPath: resolve(root, android.scrcpyServerPath),
      adbPath: process.env.ADB_PATH ?? 'adb', ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
    }, (binding, driver, lost) => control.attachAndroid(binding, driver, lost), (deviceId) => control.detachAndroid(deviceId));
    const iosKvmDriver = iosKvm
      ? new IosEsp32KvmDriver(
          iosKvm.deviceId,
          { width: iosKvm.width, height: iosKvm.height },
          () => openWindowsComTransport(iosKvm.comPort, iosKvm.baudRate),
        )
      : undefined;
    const stopPreviews: Array<() => Promise<void>> = [];
    app.addHook('onClose', async () => {
      await Promise.all(stopPreviews.map((stop) => stop()));
      await iosKvmDriver?.disconnect();
      await discovery?.close();
    });
    try {
      await discovery?.start();
      await iosKvmDriver?.connect();
      await app.listen({ host, port });
      for (const preview of previews) {
        const destination = control.attachLocalPreview({
          ...preview, transport: 'rtpPort' in preview ? 'airplay-uxplay' : 'uvc-capture',
        });
        stopPreviews.push(startLocalPreview(process.env.FFMPEG_PATH ?? 'ffmpeg', preview, destination.publish, destination.offline));
      }
      if (iosKvm && iosKvmDriver) {
        const transport = iosKvm.videoSource.kind === 'uxplay-airplay' ? 'airplay-uxplay' : 'uvc-capture';
        const destination = control.attachIosKvm({
          deviceId: iosKvm.deviceId,
          name: iosKvm.name,
          width: iosKvm.width,
          height: iosKvm.height,
          transport,
          agentName: iosKvm.agentName,
        }, iosKvmDriver);
        const videoSource = iosKvm.videoSource.kind === 'uxplay-airplay'
          ? { rtpPort: iosKvm.videoSource.rtpPort, width: iosKvm.width, height: iosKvm.height }
          : {
              captureDevice: iosKvm.videoSource.captureDevice,
              deviceNumber: iosKvm.videoSource.deviceNumber,
              width: iosKvm.width,
              height: iosKvm.height,
            };
        stopPreviews.push(startLocalPreview(process.env.FFMPEG_PATH ?? 'ffmpeg', videoSource, destination.publish, destination.offline));
      }
    } catch (error) {
      await app.close().catch(() => {});
      throw error;
    }
    process.stdout.write('OmniTakeover Hub is listening on loopback.\n');
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        void app.close().then(() => db.close()).catch(() => { process.exitCode = 1; });
      });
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
