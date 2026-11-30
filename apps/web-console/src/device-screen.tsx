'use client';

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { EyeOff, Monitor } from 'lucide-react';
import type { ConsoleToHubMessage, DeviceDescriptor } from '@omni-hub/shared-types';
import { contain, toViewportPoint, type Viewport } from './console-state';
import type { FrameStore } from './hub-client';

type Input = ConsoleToHubMessage['event'];

export function DeviceScreen({ device, frames, input }: {
  device: DeviceDescriptor;
  frames: FrameStore;
  input?: (event: Input) => void;
}) {
  const element = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<Viewport>(device.streamInfo);
  const allowed = useRef(false);
  const pressed = useRef<{ pointerId: number; x: number; y: number; button: 'left' | 'right' | 'middle' } | null>(null);
  const movedAt = useRef(0);
  const [status, setStatus] = useState<'waiting' | 'masked' | 'ready' | 'unsupported'>('waiting');
  const inputRef = useRef(input);
  inputRef.current = input;

  useEffect(() => {
    const canvas = element.current;
    const context = canvas?.getContext('2d', { alpha: false });
    if (!canvas || !context) return;
    let bitmap: ImageBitmap | VideoFrame | undefined;
    let decoder: VideoDecoder | undefined;
    let codec: string | undefined;
    let queued: ReturnType<typeof requestAnimationFrame> | undefined;
    let version = 0;
    let disposed = false;
    viewport.current = device.streamInfo;

    const paint = () => {
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.round(canvas.clientWidth * pixelRatio);
      const height = Math.round(canvas.clientHeight * pixelRatio);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.fillStyle = '#121923';
      context.fillRect(0, 0, width, height);
      if (bitmap) {
        const fit = contain({ width, height }, viewport.current);
        if (fit) context.drawImage(bitmap, fit.x, fit.y, fit.width, fit.height);
      }
    };
    const resize = new ResizeObserver(paint);
    resize.observe(canvas);
    const stopVideo = () => {
      if (decoder && decoder.state !== 'closed') decoder.close();
      decoder = undefined;
      codec = undefined;
    };
    const stop = frames.subscribe(device.deviceId, (frame) => {
      const next = ++version;
      if (queued !== undefined) cancelAnimationFrame(queued);
      if (frame?.type === 'ANDROID_VIDEO') {
        if (typeof VideoDecoder === 'undefined') {
          setStatus('unsupported');
          return;
        }
        if (decoder && (codec !== frame.codec || decoder.state === 'closed' || decoder.decodeQueueSize > 6)) {
          stopVideo();
        }
        if (!decoder && !frame.keyframe) return;
        try {
          if (!decoder) {
            const current = new VideoDecoder({
              output(video) {
                if (disposed || decoder !== current) {
                  video.close();
                  return;
                }
                bitmap?.close();
                bitmap = video;
                allowed.current = true;
                paint();
                setStatus('ready');
              },
              error() {
                if (decoder !== current) return;
                stopVideo();
                allowed.current = false;
                setStatus('unsupported');
              },
            });
            decoder = current;
            codec = frame.codec;
            current.configure({ codec, optimizeForLatency: true });
          }
          viewport.current = frame.viewport;
          decoder.decode(new EncodedVideoChunk({
            type: frame.keyframe ? 'key' : 'delta',
            timestamp: frame.timestampUs,
            data: Uint8Array.from(atob(frame.dataBase64), (character) => character.charCodeAt(0)),
          }));
        } catch {
          stopVideo();
          allowed.current = false;
          setStatus('unsupported');
        }
        return;
      }
      if (decoder) stopVideo();
      if (!frame || frame.masked || !frame.dataBase64) {
        allowed.current = false;
        bitmap?.close();
        bitmap = undefined;
        paint();
        setStatus(frame?.masked ? 'masked' : 'waiting');
        return;
      }
      queued = requestAnimationFrame(() => {
        queued = undefined;
        void (async () => {
          try {
            const decoded = Uint8Array.from(atob(frame.dataBase64), (character) => character.charCodeAt(0));
            const image = await createImageBitmap(new Blob([decoded], { type: `image/${frame.format}` }));
            if (disposed || next !== version) {
              image.close();
              return;
            }
            bitmap?.close();
            bitmap = image;
            viewport.current = frame.viewport ?? device.streamInfo;
            allowed.current = true;
            paint();
            setStatus('ready');
          } catch {
            allowed.current = false;
            bitmap?.close();
            bitmap = undefined;
            paint();
            setStatus('waiting');
          }
        })();
      });
    });
    const wheel = (event: WheelEvent) => {
      if (!allowed.current || !inputRef.current) return;
      const bounds = canvas.getBoundingClientRect();
      const point = toViewportPoint(event.clientX - bounds.left, event.clientY - bounds.top, bounds, viewport.current);
      if (point) {
        event.preventDefault();
        const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
        const bounded = (delta: number) => Math.max(-10_000, Math.min(10_000, delta * scale));
        inputRef.current({
          kind: 'mouseWheel', ...point, deltaX: bounded(event.deltaX), deltaY: bounded(event.deltaY),
        });
      }
    };
    canvas.addEventListener('wheel', wheel, { passive: false });
    return () => {
      disposed = true;
      allowed.current = false;
      if (queued !== undefined) cancelAnimationFrame(queued);
      canvas.removeEventListener('wheel', wheel);
      resize.disconnect();
      stop();
      stopVideo();
      bitmap?.close();
    };
  }, [device.deviceId, device.streamInfo, frames]);

  function point(event: PointerEvent<HTMLCanvasElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return toViewportPoint(event.clientX - bounds.left, event.clientY - bounds.top, bounds, viewport.current);
  }

  function pointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (!input || !allowed.current || pressed.current || !event.isPrimary) return;
    const position = point(event);
    if (!position) return;
    const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left';
    pressed.current = { ...position, pointerId: event.pointerId, button };
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    input({ kind: 'mousePressed', ...position, button, clickCount: event.detail === 2 ? 2 : 1 });
  }

  function pointerMove(event: PointerEvent<HTMLCanvasElement>) {
    if (!input || !allowed.current || !event.isPrimary || performance.now() - movedAt.current < 16) return;
    const position = point(event);
    if (!position) return;
    movedAt.current = performance.now();
    const active = pressed.current;
    if (active?.pointerId === event.pointerId) Object.assign(active, position);
    input({ kind: 'mouseMoved', ...position, button: active?.button });
  }

  function pointerUp(event: PointerEvent<HTMLCanvasElement>) {
    const active = pressed.current;
    if (!active || active.pointerId !== event.pointerId) return;
    pressed.current = null;
    input?.({ kind: 'mouseReleased', ...(point(event) ?? { x: active.x, y: active.y }), button: active.button });
  }

  function keyboard(event: KeyboardEvent<HTMLCanvasElement>, kind: 'keyDown' | 'keyUp') {
    if (!input || event.nativeEvent.isComposing || event.key === 'Escape' || event.key === 'Tab') return;
    event.preventDefault();
    const modifiers = Number(event.altKey) | Number(event.ctrlKey) * 2 | Number(event.metaKey) * 4 | Number(event.shiftKey) * 8;
    const text = kind === 'keyDown' && event.key.length === 1 && !(event.altKey || event.ctrlKey || event.metaKey)
      ? event.key : undefined;
    input({ kind, key: event.key, code: event.code, modifiers, text });
  }

  return <div className={`screen ${input ? 'screen--interactive' : ''}`}>
    <canvas
      ref={element} aria-label={input ? `${device.name} 远程控制画面` : undefined}
      aria-hidden={!input || undefined} tabIndex={input ? 0 : undefined}
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp}
      onPointerCancel={pointerUp} onLostPointerCapture={pointerUp}
      onKeyDown={(event) => keyboard(event, 'keyDown')} onKeyUp={(event) => keyboard(event, 'keyUp')}
      onContextMenu={(event) => { if (input && allowed.current) event.preventDefault(); }}
    />
    {status !== 'ready' && <div className="screen__status">
      {status === 'masked' ? <EyeOff aria-hidden size={21} /> : <Monitor aria-hidden size={21} />}
      <span>{status === 'masked' ? '敏感画面已遮罩' : status === 'unsupported' ? '当前浏览器无法解码此视频'
        : device.state === 'OFFLINE' ? '设备离线' : '等待画面'}</span>
    </div>}
  </div>;
}
