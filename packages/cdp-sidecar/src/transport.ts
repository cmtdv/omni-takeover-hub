import WebSocket from 'ws';
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js';

const loopback = new Set(['127.0.0.1', '[::1]']);
const pageEndpoint = /^\/devtools\/page\/[a-zA-Z0-9_-]+$/;

export function hubUrl(value: string): URL {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback.has(url.hostname)))) {
      throw new Error();
    }
    return url;
  } catch {
    throw new Error('The Hub endpoint requires WSS or a loopback WebSocket');
  }
}

export async function cdpPageUrl(value: string, targetId?: string): Promise<URL> {
  try {
    const url = new URL(value);
    if (!loopback.has(url.hostname) || url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    if (url.protocol === 'ws:' && pageEndpoint.test(url.pathname)) {
      if (!targetId || url.pathname === `/devtools/page/${targetId}`) {
        return url;
      }
      throw new Error();
    }
    if (url.protocol !== 'http:' || url.pathname !== '/') {
      throw new Error();
    }
    const response = await fetch(new URL('/json/list', url), {
      redirect: 'error', signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) {
      throw new Error();
    }
    const targets = await response.json() as Array<{ type: string; id: string; webSocketDebuggerUrl: string }>;
    const pages = targets.filter((target) => target.type === 'page' && (!targetId || target.id === targetId));
    if (pages.length !== 1) {
      throw new Error();
    }
    const page = new URL(pages[0].webSocketDebuggerUrl);
    if (page.protocol !== 'ws:' || page.host !== url.host ||
        page.username || page.password || page.search || page.hash || !pageEndpoint.test(page.pathname)) {
      throw new Error();
    }
    return page;
  } catch {
    throw new Error('A unique loopback Chromium page endpoint is required');
  }
}

export async function openSocket(url: URL, options: { token?: string; maxPayload: number }): Promise<WebSocket> {
  try {
    const socket = new WebSocket(url, {
      headers: options.token ? { Authorization: `Bearer ${options.token}` } : undefined,
      handshakeTimeout: 4_000,
      maxPayload: options.maxPayload,
      perMessageDeflate: false,
    });
    socket.on('error', () => {}); // The close path rejects pending operations without upstream details.
    await new Promise<void>((resolve, reject) => {
      const failed = () => reject(new Error());
      socket.once('error', failed);
      socket.once('close', failed);
      socket.once('open', () => {
        socket.off('error', failed);
        socket.off('close', failed);
        resolve();
      });
    });
    return socket;
  } catch {
    throw new Error('WebSocket connection failed');
  }
}

type Commands = ProtocolMapping.Commands;
type Events = ProtocolMapping.Events;
type Handler = (event: unknown) => void;

interface PendingCommand {
  resolve(result: never): void;
  reject(): void;
}

export class CdpConnection {
  #nextId = 0;
  readonly #pending = new Map<number, PendingCommand>();
  readonly #events = new Map<keyof Events, Set<Handler>>();

  constructor(private readonly socket: WebSocket) {
    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        return;
      }
      try {
        const message = JSON.parse(raw.toString()) as {
          id?: number; error?: unknown; result?: never; method?: keyof Events; params?: unknown;
        };
        if (message.id !== undefined) {
          const pending = this.#pending.get(message.id);
          if (message.error || message.result === undefined) {
            pending?.reject();
          } else {
            pending?.resolve(message.result);
          }
        } else if (message.method) {
          for (const handler of this.#events.get(message.method) ?? []) {
            handler(message.params);
          }
        }
      } catch {
        // CDP traffic is kept out of audit output.
      }
    });
    socket.on('close', () => {
      for (const pending of this.#pending.values()) {
        pending.reject();
      }
      this.#events.clear();
    });
  }

  on<Event extends keyof Events>(event: Event, handler: (...args: Events[Event]) => void): void {
    const handlers = this.#events.get(event) ?? new Set<Handler>();
    handlers.add(handler as Handler);
    this.#events.set(event, handlers);
  }

  send<Method extends keyof Commands>(
    method: Method,
    ...parameters: Commands[Method]['paramsType']
  ): Promise<Commands[Method]['returnType']> {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.#pending.delete(id);
      };
      const fail = () => {
        cleanup();
        reject(new Error('Chromium command failed'));
      };
      const timer = setTimeout(fail, 4_000);
      this.#pending.set(id, { resolve: (value) => { cleanup(); resolve(value); }, reject: fail });
      try {
        this.socket.send(JSON.stringify({ id, method, params: parameters[0] }), (error) => {
          if (error) {
            fail();
          }
        });
      } catch {
        fail();
      }
    });
  }
}
