/** Shared test helpers. */
import { MeshNode, type MeshNodeOptions } from '../src/node.ts';
import { memoryPipePair } from '../src/pipe.ts';
import type { PeerConnection } from '../src/session.ts';
import { MemoryStore } from '../src/store.ts';

export async function waitFor(cond: () => boolean, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function seed(n: number): Uint8Array {
  return new Uint8Array(32).fill(n);
}

export async function newNode(n: number, opts: MeshNodeOptions = {}): Promise<MeshNode> {
  return MeshNode.create({ store: new MemoryStore(), seed: seed(n), autoConnect: false, ...opts });
}

/** Connect `a` (initiator) to `b` (responder) over an in-memory pipe. */
export async function link(a: MeshNode, b: MeshNode): Promise<[PeerConnection, PeerConnection]> {
  const [pa, pb] = memoryPipePair();
  const accepted = b.accept(pb, { addr: 'mem:a' });
  const dialled = a.connectPipe(pa, { addr: 'mem:b', expectedPeer: b.peerIdHex });
  return [await dialled, await accepted];
}

/** Deterministic PRNG (mulberry32). */
export function prng(seedValue: number): () => number {
  let s = seedValue >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
