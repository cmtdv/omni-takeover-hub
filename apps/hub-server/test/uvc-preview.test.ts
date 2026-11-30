import { expect, it } from 'vitest';
import { MjpegCaptureDecoder, uvcArguments } from '../src/bridges/ios-preview/uvc-preview.js';

function framePart(frame: Buffer): Buffer {
  const header = `--omni-uvc-preview\r\nContent-type: image/jpeg\r\nContent-length: ${frame.length}\r\n\r\n`;
  return Buffer.concat([Buffer.from(header), frame, Buffer.from('\r\n')]);
}

it('handles frame boundaries split over pipe reads and multiple frames in one read', () => {
  const first = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
  const second = Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]);
  const source = Buffer.concat([framePart(first), framePart(second)]);
  const decoder = new MjpegCaptureDecoder();
  expect(decoder.push(source.subarray(0, 1))).toEqual([]);
  expect(decoder.push(source.subarray(1, 70))).toEqual([]);
  expect(decoder.push(source.subarray(70))).toEqual([first, second]);
});

it('drops oversized or invalid frames without surfacing their content', () => {
  const header = '--omni-uvc-preview\r\nContent-type: image/jpeg\r\nContent-length: 2000001\r\n\r\n';
  expect(() => new MjpegCaptureDecoder().push(Buffer.from(header))).toThrow(/^Invalid UVC frame length$/);
  expect(() => new MjpegCaptureDecoder().push(framePart(Buffer.from('fixture text'))))
    .toThrow(/^Invalid UVC JPEG frame$/);
});

it('restricts capture arguments to the configured DirectShow video device', () => {
  const options = { captureDevice: 'Fixture USB Video', deviceNumber: 1, width: 1280, height: 720 };
  const args = uvcArguments(options);
  expect(args.slice(args.indexOf('-f'), args.indexOf('-i') + 2)).toEqual([
    '-f', 'dshow', '-video_device_number', '1', '-i', 'video=Fixture USB Video',
  ]);
  expect(args).toContain('-an');
  expect(args.at(-1)).toBe('pipe:1');
  expect(() => uvcArguments({ ...options, captureDevice: 'Fixture:audio=Other' })).toThrow('Invalid local UVC');
});
