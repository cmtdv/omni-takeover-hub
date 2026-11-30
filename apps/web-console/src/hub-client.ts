'use client';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ConsoleToHubMessage, DeviceDescriptor, HubToConsoleMessage, InterventionEvent } from '@omni-hub/shared-types';
import { consoleWebSocketProtocol } from '@omni-hub/shared-types';
import { reduceLeases, type LeaseAction } from './console-state';

const configuredHub = process.env.NEXT_PUBLIC_HUB_URL ?? 'http://127.0.0.1:4780';
export type Connection = 'signed-out' | 'connecting' | 'connected' | 'retrying';
type Frame = Extract<HubToConsoleMessage, { type: 'SCREENCAST_FRAME' | 'ANDROID_VIDEO' }>;
type FrameListener = (frame?: Frame) => void;

export class FrameStore {
  readonly #frames = new Map<string, Frame>();
  readonly #subscribers = new Map<string, Set<FrameListener>>();

  subscribe(deviceId: string, listener: FrameListener): () => void {
    const listeners = this.#subscribers.get(deviceId) ?? new Set<FrameListener>();
    listeners.add(listener);
    this.#subscribers.set(deviceId, listeners);
    listener(this.#frames.get(deviceId));
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        this.#subscribers.delete(deviceId);
      }
    };
  }

  publish(frame: Frame): void {
    const safe = frame.type === 'SCREENCAST_FRAME' && frame.masked ? { ...frame, dataBase64: '' } : frame;
    if (safe.type === 'SCREENCAST_FRAME' || safe.keyframe) this.#frames.set(safe.deviceId, safe);
    for (const listener of this.#subscribers.get(frame.deviceId) ?? []) {
      listener(safe);
    }
  }

  clear(deviceId?: string): void {
    const keys = deviceId ? [deviceId] : Array.from(this.#frames.keys());
    for (const key of keys) {
      this.#frames.delete(key);
      for (const listener of this.#subscribers.get(key) ?? []) {
        listener();
      }
    }
  }
}

export class HubRequestError extends Error {
  constructor(readonly status: number) {
    super(status === 401 ? '操作员令牌无效。' : status === 409 ? '当前设备状态不允许这项操作。' : 'Hub 请求失败。');
  }
}

function hubBase(): URL {
  const url = new URL(configuredHub);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new Error('Hub 地址需要 HTTPS 或回环 HTTP。');
  }
  return url;
}

async function request<T>(token: string, pathname: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(new URL(pathname, hubBase()), {
    method, signal, cache: 'no-store', redirect: 'error',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new HubRequestError(response.status);
  }
  return response.json() as Promise<T>;
}

export function useHub() {
  const token = useRef('');
  const socket = useRef<WebSocket | null>(null);
  const [version, setVersion] = useState(0);
  const [connection, setConnection] = useState<Connection>('signed-out');
  const [signInError, setSignInError] = useState('');
  const [devices, setDevices] = useState<DeviceDescriptor[]>([]);
  const [interventions, setInterventions] = useState<InterventionEvent[]>([]);
  const [leases, leaseDispatch] = useReducer(reduceLeases, {});
  const frames = useMemo(() => new FrameStore(), []);

  const api = useCallback(<T,>(path: string, method = 'GET', body?: unknown) => {
    if (!token.current) {
      return Promise.reject(new HubRequestError(401));
    }
    return request<T>(token.current, path, method, body);
  }, []);

  const signIn = useCallback((value: string) => {
    token.current = value.trim();
    setSignInError('');
    setConnection('connecting');
    setVersion((current) => current + 1);
  }, []);

  const signOut = useCallback(() => {
    token.current = '';
    socket.current?.close();
    setVersion((current) => current + 1);
  }, []);

  const send = useCallback((message: ConsoleToHubMessage): boolean => {
    const peer = socket.current;
    if (!peer || peer.readyState !== WebSocket.OPEN || peer.bufferedAmount > 64_000) {
      return false;
    }
    peer.send(JSON.stringify(message));
    return true;
  }, []);

  const onLease = useCallback((action: LeaseAction) => leaseDispatch(action), []);
  useEffect(() => {
    const access = token.current;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    if (!access) {
      setConnection('signed-out');
      setInterventions([]);
      setDevices([]);
      return;
    }
    const reconnect = () => {
      if (!disposed) {
        leaseDispatch({ type: 'disconnected' });
        frames.clear();
        setConnection('retrying');
        clearTimeout(retry);
        retry = setTimeout(() => void connect(), 1_500);
      }
    };
    function receive(message: HubToConsoleMessage) {
      if (disposed) return;
      switch (message.type) {
        case 'DEVICES_SNAPSHOT':
          setDevices(message.devices);
          break;
        case 'DEVICE_UPDATED':
          if (message.device.state === 'OFFLINE') frames.clear(message.device.deviceId);
          setDevices((current) => [...current.filter((device) => device.deviceId !== message.device.deviceId), message.device]);
          break;
        case 'INTERVENTION':
          setInterventions((current) => [message.event, ...current.filter((event) => event.eventId !== message.event.eventId)]);
          break;
        case 'LEASE_READY': leaseDispatch({ type: 'ready', lease: message.lease }); break;
        case 'LEASE_ENDED': leaseDispatch({ type: 'ended', deviceId: message.deviceId, leaseId: message.leaseId }); break;
        case 'SCREENCAST_FRAME':
        case 'ANDROID_VIDEO': frames.publish(message); break;
      }
    }
    async function connect() {
      try {
        const { ticket } = await request<{ ticket: string }>(access, '/api/console-ticket', 'POST', undefined, abort.signal);
        if (disposed) return;
        const url = new URL('/ws/console', hubBase());
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const peer = new WebSocket(url, [consoleWebSocketProtocol, `ticket.${ticket}`]);
        socket.current = peer;
        peer.onopen = () => {
          if (disposed) return;
          setConnection('connected');
          void request<{ interventions: InterventionEvent[] }>(access, '/api/interventions', 'GET', undefined, abort.signal)
            .then(({ interventions: existing }) => {
              if (!disposed) setInterventions((current) => [
                ...current.filter((event) => !existing.some((stored) => stored.eventId === event.eventId)), ...existing,
              ]);
            }).catch(() => {});
        };
        peer.onmessage = (event) => {
          try { receive(JSON.parse(event.data as string) as HubToConsoleMessage); } catch {}
        };
        peer.onclose = reconnect;
      } catch (error) {
        if (disposed) return;
        if (error instanceof HubRequestError && (error.status === 401 || error.status === 403)) {
          token.current = '';
          setSignInError(error.status === 403 ? 'Hub 未允许当前控制台地址。' : error.message);
          setConnection('signed-out');
        } else {
          reconnect();
        }
      }
    }
    void connect();
    return () => {
      disposed = true;
      abort.abort();
      clearTimeout(retry);
      socket.current?.close();
      socket.current = null;
      leaseDispatch({ type: 'disconnected' });
      frames.clear();
    };
  }, [version, frames]);

  return { api, connection, devices, frames, interventions, leases, onLease, send, signIn, signInError, signOut };
}

export type HubClient = ReturnType<typeof useHub>;
