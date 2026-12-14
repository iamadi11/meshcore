/**
 * Transport-agnostic "message pipe": an ordered, reliable channel of discrete binary
 * messages. One Noise message is carried per pipe message, which is exactly the WebSocket
 * framing of wire spec §4.1.
 */

export interface PipeHandlers {
  message(data: Uint8Array): void;
  close(reason?: string): void;
}

export interface MessagePipe {
  send(data: Uint8Array): void;
  close(reason?: string): void;
  /** Bytes queued for sending but not yet transmitted (for flow control); 0 if unknown. */
  bufferedAmount?(): number;
  /** Install handlers; messages received earlier are buffered and delivered now. */
  setHandlers(h: PipeHandlers): void;
}

/** Shared buffering logic for pipe implementations. */
export class PipeBase {
  #handlers: PipeHandlers | null = null;
  #queue: Uint8Array[] = [];
  #closed = false;
  #closeReason: string | undefined;
  #closeDelivered = false;

  setHandlers(h: PipeHandlers): void {
    this.#handlers = h;
    const q = this.#queue;
    this.#queue = [];
    for (const m of q) h.message(m);
    if (this.#closed) this.#deliverClose();
  }
  protected deliver(data: Uint8Array): void {
    if (this.#closed) return;
    if (this.#handlers) this.#handlers.message(data);
    else this.#queue.push(data);
  }
  protected markClosed(reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeReason = reason;
    if (this.#handlers) this.#deliverClose();
  }
  #deliverClose(): void {
    if (this.#closeDelivered) return;
    this.#closeDelivered = true;
    this.#handlers?.close(this.#closeReason);
  }
  get closed(): boolean {
    return this.#closed;
  }
}

class MemoryPipe extends PipeBase implements MessagePipe {
  peer: MemoryPipe | null = null;
  send(data: Uint8Array): void {
    if (this.closed) throw new Error('pipe closed');
    const copy = data.slice();
    const p = this.peer;
    setTimeout(() => p?.receive(copy), 0);
  }
  receive(data: Uint8Array): void {
    this.deliver(data);
  }
  close(reason?: string): void {
    if (this.closed) return;
    this.markClosed(reason);
    const p = this.peer;
    setTimeout(() => p?.remoteClosed(reason), 0);
  }
  remoteClosed(reason?: string): void {
    this.markClosed(reason ?? 'remote closed');
  }
}

/** Two connected in-memory pipes (asynchronous delivery, like a network). */
export function memoryPipePair(): [MessagePipe, MessagePipe] {
  const a = new MemoryPipe();
  const b = new MemoryPipe();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

/** Minimal structural type of the WHATWG WebSocket used here (browser and Node 22). */
interface WebSocketLike {
  binaryType: string;
  readyState: number;
  bufferedAmount?: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: { data?: unknown; reason?: string }) => void): void;
}
type WebSocketCtor = new (url: string) => WebSocketLike;

class WebSocketPipe extends PipeBase implements MessagePipe {
  readonly #ws: WebSocketLike;
  constructor(ws: WebSocketLike) {
    super();
    this.#ws = ws;
    ws.addEventListener('message', (ev) => {
      const d = ev.data;
      if (d instanceof ArrayBuffer) this.deliver(new Uint8Array(d));
      else if (ArrayBuffer.isView(d)) this.deliver(new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice());
      else this.close('non-binary WebSocket message');
    });
    ws.addEventListener('close', (ev) => this.markClosed(ev.reason || 'websocket closed'));
    ws.addEventListener('error', () => this.markClosed('websocket error'));
  }
  send(data: Uint8Array): void {
    if (this.closed) throw new Error('pipe closed');
    this.#ws.send(data);
  }
  bufferedAmount(): number {
    return this.#ws.bufferedAmount ?? 0;
  }
  close(reason?: string): void {
    if (!this.closed) {
      this.markClosed(reason);
      try {
        this.#ws.close(1000);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Open a WebSocket (global `WebSocket`, available in browsers and Node 22) as a pipe.
 * Resolves once the socket is open; rejects on error/timeout.
 */
export function openWebSocketPipe(url: string, opts: { timeoutMs?: number; WebSocket?: unknown } = {}): Promise<MessagePipe> {
  const Ctor = (opts.WebSocket ?? (globalThis as { WebSocket?: unknown }).WebSocket) as WebSocketCtor | undefined;
  if (!Ctor) return Promise.reject(new Error('no WebSocket implementation available'));
  return new Promise((resolve, reject) => {
    let ws: WebSocketLike;
    try {
      ws = new Ctor(url);
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    ws.binaryType = 'arraybuffer';
    const pipe = new WebSocketPipe(ws);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      pipe.close('connect timeout');
      reject(new Error('websocket connect timeout'));
    }, opts.timeoutMs ?? 10_000);
    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(pipe);
    });
    const fail = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('websocket connection failed'));
    };
    ws.addEventListener('error', fail);
    ws.addEventListener('close', fail);
  });
}
