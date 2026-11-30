import { spawn } from 'node:child_process';
import { hostEnvironment } from '../host-environment.js';

const boundary = 'omni-local-preview';
const headerEnd = Buffer.from('\r\n\r\n');
const maxJpegBytes = 2_000_000;
const maxHeaderBytes = 512;
const lineBreak = Buffer.from('\r\n');

/** Fixed-boundary multipart output from the local FFmpeg process. */
export class MjpegCaptureDecoder {
  #pending = Buffer.alloc(0);
  #size: number | undefined;
  #expectSeparator = false;

  push(chunk: Buffer): Buffer[] {
    this.#pending = Buffer.concat([this.#pending, chunk]);
    const frames: Buffer[] = [];
    while (this.#pending.length) {
      if (this.#expectSeparator) {
        if (this.#pending.length < lineBreak.length) break;
        if (!this.#pending.subarray(0, lineBreak.length).equals(lineBreak)) {
          throw new Error('Invalid preview frame separator');
        }
        this.#pending = this.#pending.subarray(lineBreak.length);
        this.#expectSeparator = false;
      }
      if (this.#size === undefined) {
        const end = this.#pending.indexOf(headerEnd);
        if (end === -1) {
          if (this.#pending.length > maxHeaderBytes) throw new Error('Invalid preview frame header');
          break;
        }
        if (end > maxHeaderBytes) throw new Error('Invalid preview frame header');
        const header = this.#pending.subarray(0, end).toString('ascii');
        const size = /^--omni-local-preview\r\nContent-Type: image\/jpeg\r\nContent-Length: ([0-9]+)$/i.exec(header)?.[1];
        const length = Number(size);
        if (!Number.isSafeInteger(length) || length < 4 || length > maxJpegBytes) {
          throw new Error('Invalid preview frame length');
        }
        this.#size = length;
        this.#pending = this.#pending.subarray(end + headerEnd.length);
      }
      if (this.#pending.length < this.#size) break;
      const frame = this.#pending.subarray(0, this.#size);
      if (frame.readUInt16BE(0) !== 0xffd8 || frame.readUInt16BE(frame.length - 2) !== 0xffd9) {
        throw new Error('Invalid preview JPEG frame');
      }
      frames.push(frame);
      this.#pending = this.#pending.subarray(this.#size);
      this.#size = undefined;
      this.#expectSeparator = true;
    }
    return frames;
  }
}

interface PreviewSize {
  width: number;
  height: number;
}

export interface UvcPreviewOptions extends PreviewSize {
  captureDevice: string;
  deviceNumber: number;
}

interface AirplayPreviewOptions extends PreviewSize {
  rtpPort: number;
}

type PreviewSource = UvcPreviewOptions | AirplayPreviewOptions;

const commonArguments = ['-hide_banner', '-loglevel', 'error', '-nostdin'];

function mjpegArguments({ width, height }: PreviewSize): string[] {
  if (!Number.isInteger(width) || width < 16 || width > 1920 ||
      !Number.isInteger(height) || height < 16 || height > 1920 || width % 2 || height % 2) {
    throw new Error('Invalid local preview dimensions');
  }
  return [
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `fps=1,scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    '-c:v', 'mjpeg', '-q:v', '5', '-f', 'mpjpeg', '-boundary_tag', boundary, '-flush_packets', '1', 'pipe:1',
  ];
}

export function uvcArguments(options: UvcPreviewOptions): string[] {
  const { captureDevice, deviceNumber } = options;
  if (!captureDevice.trim() || captureDevice.length > 256 || /[\u0000-\u001f:]/.test(captureDevice) ||
      !Number.isInteger(deviceNumber) || deviceNumber < 0 || deviceNumber > 99) {
    throw new Error('Invalid local UVC preview options');
  }
  return [
    ...commonArguments, '-f', 'dshow', '-video_device_number', String(deviceNumber),
    '-i', `video=${captureDevice}`, ...mjpegArguments(options),
  ];
}

export function airplayInput(options: AirplayPreviewOptions): { args: string[]; sdp: string } {
  const { rtpPort } = options;
  // FFmpeg also binds the next port for RTCP.
  if (!Number.isInteger(rtpPort) || rtpPort < 1024 || rtpPort > 65_534) {
    throw new Error('Invalid local AirPlay RTP port');
  }
  return {
    args: [
      ...commonArguments, '-protocol_whitelist', 'pipe,udp,rtp', '-localaddr', '127.0.0.1',
      '-allowed_media_types', 'video', '-listen_timeout', '5',
      '-c:v', 'h264', '-max_pixels', '9216000', '-analyzeduration', '1000000', '-f', 'sdp', '-i', 'pipe:0',
      ...mjpegArguments(options),
    ],
    sdp: [
      'v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=Local AirPlay preview', 'c=IN IP4 127.0.0.1',
      't=0 0', `m=video ${rtpPort} RTP/AVP 96`, 'a=rtpmap:96 H264/90000', '',
    ].join('\r\n'),
  };
}

export function startLocalPreview(
  executable: string,
  source: PreviewSource,
  onFrame: (frame: Buffer) => void,
  onOffline: () => void,
): () => Promise<void> {
  const { args, sdp } = 'rtpPort' in source ? airplayInput(source) : { args: uvcArguments(source), sdp: undefined };
  let shuttingDown = false;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let active: { stop: () => void; closed: Promise<void> } | undefined;

  function start(): void {
    const decoder = new MjpegCaptureDecoder();
    const child = spawn(executable, args, {
      env: hostEnvironment(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    let stopped = false;
    let online = false;
    let watchdog: ReturnType<typeof setTimeout>;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(watchdog);
      child.kill();
      if (online) onOffline();
    };
    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(stop, 10_000);
      watchdog.unref();
    };
    const closed = new Promise<void>((resolve) => {
      child.once('close', () => {
        stop();
        active = undefined;
        if (sdp && !shuttingDown) {
          restart = setTimeout(start, 1000);
          restart.unref();
        }
        resolve();
      });
    });
    active = { stop, closed };
    child.once('error', stop);
    child.stdin.once('error', stop);
    child.stdout.once('error', stop);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopped) return;
      try {
        for (const frame of decoder.push(chunk)) {
          if (stopped) break;
          online = true;
          onFrame(frame);
          if (!stopped) armWatchdog();
        }
      } catch {
        stop();
      }
    });
    armWatchdog();
    child.stdin.end(sdp);
  }

  start();
  return async () => {
    shuttingDown = true;
    clearTimeout(restart);
    const capture = active;
    capture?.stop();
    await capture?.closed;
  };
}
