import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AdbServerClient } from '@yume-chan/adb';
import { AdbServerNodeTcpConnector } from '@yume-chan/adb-server-node-tcp';
import { AndroidScrcpyDriver } from './android-driver.js';
import { openScrcpyTransport, readScrcpyServer } from './scrcpy-transport.js';
import { UiAutomator2Probe } from './ui-automator.js';
import { hostEnvironment } from '../host-environment.js';

export interface AndroidBinding {
  serial: string;
  deviceId: string;
  name: string;
  agentName: string;
  allowedApps: string[];
  uiAutomator2?: { endpoint: string; sessionId: string };
}

interface DiscoveryOptions {
  bindings: AndroidBinding[];
  adbPath: string;
  scrcpyServerPath: string;
  scrcpyServerSha256: string;
  ffmpegPath: string;
}

export type ConnectedAndroid = Pick<AndroidBinding, 'deviceId' | 'name' | 'agentName'>;

export function parseAdbDevices(output: string): AdbServerClient.Device[] {
  const lines = output.split(/\r?\n/).filter((line) => line.includes('transport_id:'));
  return AdbServerClient.parseDeviceList(lines.join('\n'), ['device', 'offline', 'unauthorized']);
}

export class AndroidDiscovery {
  readonly #adb = new AdbServerClient(new AdbServerNodeTcpConnector({ host: '127.0.0.1', port: 5037 }));
  readonly #attached = new Map<string, { driver: AndroidScrcpyDriver; transportId: bigint }>();
  #observer?: AdbServerClient.DeviceObserver;
  #bundle?: Buffer;
  #stopped = false;
  #tail = Promise.resolve();
  #retry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly options: DiscoveryOptions,
    private readonly connected: (binding: ConnectedAndroid, driver: AndroidScrcpyDriver, lost: () => void) => void,
    private readonly disconnected: (deviceId: string) => void,
  ) {}

  async start(): Promise<void> {
    this.#bundle = await readScrcpyServer(this.options.scrcpyServerPath, this.options.scrcpyServerSha256);
    await this.#startObserver();
  }

  async close(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#retry);
    await this.#observer?.stop();
    await this.#tail;
    await Promise.all(Array.from(this.#attached.values(), ({ driver }) => driver.disconnect()));
    this.#attached.clear();
  }

  async #startObserver(): Promise<void> {
    if (this.#stopped) return;
    try {
      await promisify(execFile)(this.options.adbPath, ['start-server'], {
        timeout: 4_000, windowsHide: true, env: hostEnvironment(),
      });
      const observer = await this.#adb.trackDevices({ includeStates: ['device', 'offline', 'unauthorized'] });
      if (this.#stopped) {
        await observer.stop();
        return;
      }
      this.#observer = observer;
      observer.onListChange((list) => this.#queue(list));
      observer.onError(() => {
        if (this.#observer !== observer) return;
        this.#observer = undefined;
        void Promise.resolve(observer.stop()).catch(() => {});
        this.#queue([]);
        this.#retry = setTimeout(() => void this.#startObserver(), 2_000);
      });
      this.#queue(observer.current);
    } catch {
      if (!this.#stopped) this.#retry = setTimeout(() => void this.#startObserver(), 2_000);
    }
  }

  #queue(list: readonly AdbServerClient.Device[]): void {
    this.#tail = this.#tail.then(() => this.#reconcile(list)).catch(() => {});
  }

  async #reconcile(list: readonly AdbServerClient.Device[]): Promise<void> {
    if (this.#stopped || !this.#bundle) return;
    for (const binding of this.options.bindings) {
      const device = list.find((item) => item.serial === binding.serial && item.state === 'device');
      const existing = this.#attached.get(binding.deviceId);
      if (existing && existing.transportId === device?.transportId) continue;
      if (existing) await this.#drop(binding.deviceId, existing.driver);
      if (!device) continue;

      const bundle = this.#bundle;
      const probe = binding.uiAutomator2 &&
        new UiAutomator2Probe(binding.uiAutomator2.endpoint, binding.uiAutomator2.sessionId, binding.serial);
      const driver = new AndroidScrcpyDriver({
        deviceId: binding.deviceId, allowedApps: binding.allowedApps, probe,
        openTransport: () => openScrcpyTransport(this.#adb, device.transportId, bundle, this.options.ffmpegPath),
      });
      try {
        await driver.connect();
        if (this.#stopped || !this.#observer?.current.some((current) =>
          current.transportId === device.transportId && current.state === 'device')) {
          await driver.disconnect();
          continue;
        }
        this.#attached.set(binding.deviceId, { driver, transportId: device.transportId });
        this.connected({ deviceId: binding.deviceId, name: binding.name, agentName: binding.agentName }, driver, () => {
          void this.#drop(binding.deviceId, driver).then(() => {
            if (this.#observer && !this.#stopped) this.#queue(this.#observer.current);
          });
        });
      } catch {
        this.#attached.delete(binding.deviceId);
        await driver.disconnect();
      }
    }
  }

  async #drop(deviceId: string, driver: AndroidScrcpyDriver): Promise<void> {
    if (this.#attached.get(deviceId)?.driver !== driver) return;
    this.#attached.delete(deviceId);
    this.disconnected(deviceId);
    await driver.disconnect();
  }
}
