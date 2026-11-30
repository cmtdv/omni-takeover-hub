import type { AndroidVideoPacket } from '@omni-hub/shared-types';
import type { ScrcpyMediaStreamPacket } from '@yume-chan/scrcpy';

interface Viewport { width: number; height: number }

function annexBCodec(data: Uint8Array): string | null {
  for (let index = 0; index < data.length - 6; index++) {
    if (data[index] !== 0 || data[index + 1] !== 0) continue;
    const start = data[index + 2] === 1 ? index + 3
      : data[index + 2] === 0 && data[index + 3] === 1 ? index + 4 : -1;
    if (start !== -1 && (data[start] & 31) === 7 && start + 3 < data.length) {
      return `avc1.${Buffer.from(data.subarray(start + 1, start + 4)).toString('hex')}`;
    }
  }
  return null;
}

export class AndroidVideoFramer {
  #config?: { codec: string; data: Buffer };
  #lastTimestamp: number | undefined;

  constructor(private readonly deviceId: string) {}

  accept(packet: ScrcpyMediaStreamPacket, viewport: Viewport): AndroidVideoPacket | null {
    if (packet.type === 'configuration') {
      const codec = packet.data.length <= 16_384 && annexBCodec(packet.data);
      this.#config = codec ? { codec, data: Buffer.from(packet.data) } : undefined;
      return null;
    }
    if (!this.#config || !packet.data.length || packet.data.length > 2_000_000 ||
        !validDimension(viewport.width) || !validDimension(viewport.height)) {
      return null;
    }
    const current = Number(packet.pts);
    const timestampUs = Number.isSafeInteger(current) && current >= 0
      ? Math.max(current, (this.#lastTimestamp ?? -1) + 1)
      : (this.#lastTimestamp ?? 0) + 33_333;
    this.#lastTimestamp = timestampUs;
    const bytes = packet.keyframe
      ? Buffer.concat([this.#config.data, packet.data])
      : Buffer.from(packet.data.buffer, packet.data.byteOffset, packet.data.byteLength);
    return {
      type: 'ANDROID_VIDEO', deviceId: this.deviceId, codec: this.#config.codec, timestampUs,
      keyframe: packet.keyframe === true, dataBase64: bytes.toString('base64'), viewport,
    };
  }
}

function validDimension(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 8_192;
}
