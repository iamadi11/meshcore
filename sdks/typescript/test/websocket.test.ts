/**
 * End-to-end over real WebSockets: the node's `connect()` (global WebSocket client) and
 * `join()` reconnect loop against a minimal RFC 6455 server written for this test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import type { MeshNode } from '../src/node.ts';
import { PipeBase, type MessagePipe } from '../src/pipe.ts';
import { newNode, waitFor } from './helpers.ts';

class ServerPipe extends PipeBase implements MessagePipe {
  readonly #sock: Socket;
  #buf = Buffer.alloc(0);
  #frag: Buffer[] = [];
  constructor(sock: Socket) {
    super();
    this.#sock = sock;
    sock.on('data', (d: Buffer) => this.#onData(d));
    sock.on('close', () => this.markClosed('socket closed'));
    sock.on('error', () => this.markClosed('socket error'));
  }
  #onData(d: Buffer): void {
    this.#buf = Buffer.concat([this.#buf, d]);
    for (;;) {
      const b = this.#buf;
      if (b.length < 2) return;
      const fin = (b[0]! & 0x80) !== 0;
      const opcode = b[0]! & 0x0f;
      let len = b[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2));
        off = 10;
      }
      const masked = (b[1]! & 0x80) !== 0;
      const maskOff = off;
      if (masked) off += 4;
      if (b.length < off + len) return;
      const payload = Buffer.from(b.subarray(off, off + len));
      if (masked) for (let i = 0; i < len; i++) payload[i]! ^= b[maskOff + (i % 4)]!;
      this.#buf = b.subarray(off + len);
      if (opcode === 8) {
        this.close();
        return;
      }
      if (opcode === 9) {
        this.#frame(0x8a, payload);
        continue;
      }
      if (opcode === 2 || opcode === 0) {
        this.#frag.push(payload);
        if (fin) {
          const msg = Buffer.concat(this.#frag);
          this.#frag = [];
          this.deliver(new Uint8Array(msg));
        }
      }
    }
  }
  #frame(first: number, payload: Uint8Array): void {
    const len = payload.length;
    const hdr = len < 126 ? Buffer.from([first, len]) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    if (len >= 126 && len < 65536) {
      hdr[0] = first;
      hdr[1] = 126;
      hdr.writeUInt16BE(len, 2);
    } else if (len >= 65536) {
      hdr[0] = first;
      hdr[1] = 127;
      hdr.writeBigUInt64BE(BigInt(len), 2);
    }
    this.#sock.write(Buffer.concat([hdr, payload]));
  }
  send(data: Uint8Array): void {
    this.#frame(0x82, data);
  }
  close(reason?: string): void {
    if (!this.closed) {
      this.markClosed(reason);
      try {
        this.#sock.end(Buffer.from([0x88, 0]));
      } catch {
        /* ignore */
      }
    }
  }
}

function wsServer(node: MeshNode): Promise<{ server: Server; url: string; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>();
  const server = createServer((_req, res) => res.writeHead(400).end());
  server.on('upgrade', (req, sock: Socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    void node.accept(new ServerPipe(sock), { addr: 'ws-client' }).catch(() => {});
  });
  return new Promise((res) =>
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      res({ server, url: `ws://127.0.0.1:${port}`, sockets });
    }),
  );
}

test('connect() over a real WebSocket; join() reconnects with backoff after a drop', async () => {
  const server = await newNode(21);
  const { server: http, url, sockets } = await wsServer(server);
  const client = await newNode(22, { reconnectInitialMs: 50, reconnectMaxMs: 200 });
  try {
    // Plain connect with expected peer; wrong expected peer is refused.
    assert.deepEqual(await client.connect(url, server.peerIdHex), { peer: server.peerIdHex });
    await assert.rejects(client.connect(url, '00'.repeat(32)), /unexpected peer identity|handshake/);
    client.close();

    const c2 = await newNode(23, { reconnectInitialMs: 50, reconnectMaxMs: 200 });
    const { ws } = await server.createWorkspace('over-ws');
    await server.textInsert(ws, 'p', 'home', 'body', 0, 'x'.repeat(100_000)); // multi-frame records
    const srvNoAddr = (await server.invite(ws, c2.peerIdHex, 'writer')).ticket;
    // Re-issue the ticket with the server's address (server nodes would advertise it).
    const { decodeTicket, encodeTicket } = await import('../src/proto.ts');
    const t = decodeTicket(srvNoAddr);
    const ticket = encodeTicket({ ...t, addrs: [url, 'tcp://127.0.0.1:1'] });
    await c2.join(ticket);
    await waitFor(() => c2.text(ws, 'p', 'home', 'body').text?.length === 100_000, 5000, 'sync over ws');
    // Drop every socket server-side: the join dialer reconnects and live sync resumes.
    for (const s of sockets) s.destroy();
    await waitFor(() => c2.connectedPeers().length === 0, 5000, 'drop noticed');
    await server.put(ws, 'c', 'r', { v: 'after drop' });
    await waitFor(() => c2.get(ws, 'c', 'r') !== null, 5000, 'reconnect + resync');
    await c2.put(ws, 'c', 'r2', { v: 'from client' });
    await waitFor(() => server.get(ws, 'c', 'r2') !== null, 5000, 'client → server live');
    c2.close();
  } finally {
    client.close();
    server.close();
    for (const s of sockets) s.destroy();
    await new Promise((r) => http.close(r));
  }
});
