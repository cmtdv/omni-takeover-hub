import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AdbServerClient } from '@yume-chan/adb';
import { AdbScrcpyClient, AdbScrcpyOptions3_3_3 } from '@yume-chan/adb-scrcpy';
import { AndroidKeyEventAction, AndroidMotionEventAction, ScrcpyCodecOptions } from '@yume-chan/scrcpy';
import { ReadableStream, WritableStream } from '@yume-chan/stream-extra';
import type { AndroidTransport } from './android-driver.js';
import { hostEnvironment } from '../host-environment.js';

const remoteServer = '/data/local/tmp/omni-scrcpy-server.jar';
const scrcpyVersion = '3.3.3';
const touchAction = {
  down: AndroidMotionEventAction.Down, move: AndroidMotionEventAction.Move,
  up: AndroidMotionEventAction.Up, cancel: AndroidMotionEventAction.Cancel,
};
const keyCodes = {
  Enter: 66, Backspace: 67, Delete: 112, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
  Escape: 111, Tab: 61, Home: 122, End: 123,
} as const;

export async function readScrcpyServer(path: string, expectedSha256: string): Promise<Buffer> {
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) throw new Error('A scrcpy server SHA-256 is required');
  try {
    const bundle = await readFile(path);
    if (bundle.length > 4_000_000 || createHash('sha256').update(bundle).digest('hex') !== expectedSha256.toLowerCase()) {
      throw new Error();
    }
    return bundle;
  } catch {
    throw new Error('The pinned scrcpy server could not be verified');
  }
}

export async function openScrcpyTransport(
  adbServer: AdbServerClient, transportId: bigint, bundle: Uint8Array, ffmpegPath: string,
): Promise<AndroidTransport> {
  const adb = await adbServer.createAdb({ transportId });
  let client: AdbScrcpyClient<AdbScrcpyOptions3_3_3<true>> | undefined;
  try {
    const upload = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bundle); controller.close(); },
    });
    await AdbScrcpyClient.pushServer(adb, upload, remoteServer);
    client = await AdbScrcpyClient.start(adb, remoteServer, new AdbScrcpyOptions3_3_3({
      video: true, audio: false, control: true, videoCodec: 'h264', maxFps: 30, maxSize: 1_280,
      videoBitRate: 3_000_000, videoCodecOptions: new ScrcpyCodecOptions({ iFrameInterval: 1 }),
      clipboardAutosync: false, logLevel: 'error', tunnelForward: true,
    }, { version: scrcpyVersion }));
    const active = client;
    const video = await active.videoStream;
    const control = active.controller;
    if (!control || !video) throw new Error();
    void active.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});
    let watched = false;
    return {
      get viewport() { return { width: video.width || 1, height: video.height || 1 }; },
      async close() {
        await active.close().catch(() => {});
        await adb.close().catch(() => {});
      },
      watch(onPacket, onClosed) {
        if (watched) throw new Error('An Android video reader is already attached');
        watched = true;
        const drain = video.stream.pipeTo(new WritableStream({ write: onPacket }));
        void Promise.race([drain, active.exited, adb.disconnected]).then(onClosed, onClosed);
      },
      async touch(action, point) {
        await control.injectTouch({
          action: touchAction[action], pointerId: 0n, pointerX: point.x, pointerY: point.y,
          videoWidth: video.width, videoHeight: video.height,
          pressure: action === 'up' || action === 'cancel' ? 0 : 1, actionButton: 0, buttons: 0,
        });
      },
      async key(key, down) {
        if (Object.hasOwn(keyCodes, key)) {
          await control.injectKeyCode({
            action: down ? AndroidKeyEventAction.Down : AndroidKeyEventAction.Up,
            keyCode: keyCodes[key as keyof typeof keyCodes], repeat: 0, metaState: 0,
          });
        }
      },
      launch: (appId) => control.startApp(appId),
      sendText: (text) => control.injectText(text),
      async screenshotJpeg() {
        const png = await adb.subprocess.noneProtocol.spawnWait(['screencap', '-p']);
        return convertScreenshot(ffmpegPath, png);
      },
    };
  } catch {
    await client?.close().catch(() => {});
    await adb.close().catch(() => {});
    throw new Error('Android scrcpy transport failed');
  }
}

function convertScreenshot(ffmpegPath: string, png: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!png.length || png.length > 24_000_000) {
      reject(new Error('Android screenshot could not be converted'));
      return;
    }
    const process = spawn(ffmpegPath, [
      '-loglevel', 'error', '-f', 'image2pipe', '-vcodec', 'png', '-i', 'pipe:0',
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
    ], { windowsHide: true, timeout: 3_000, stdio: ['pipe', 'pipe', 'ignore'], env: hostEnvironment() });
    const chunks: Buffer[] = [];
    let length = 0;
    let failed = false;
    process.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length <= 5_000_000) chunks.push(chunk);
      else process.kill();
    });
    process.on('error', () => { failed = true; });
    process.stdin.on('error', () => { failed = true; });
    process.on('close', (code) => {
      if (failed || code !== 0 || !length || length > 5_000_000) reject(new Error('Android screenshot could not be converted'));
      else resolve(Buffer.concat(chunks, length));
    });
    process.stdin.end(png);
  });
}
