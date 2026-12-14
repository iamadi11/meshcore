/**
 * Identity keys, domain-separated signatures and BLAKE3 derivations (protocol spec §2).
 * Only audited primitives from @noble are used; nothing here is a custom primitive.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToNumberLE } from '@noble/curves/utils.js';
import { blake3 } from '@noble/hashes/blake3.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { concat, utf8Encode } from './bytes.ts';

export const DOMAIN = {
  WORKSPACE: 'meshcore/ws/v1',
  OP_ID: 'meshcore/op/v1',
  SIG_OP: 'meshcore/sig/op/v1',
  SIG_NOISE: 'meshcore/sig/noise/v1',
  LAN_TAG: 'meshcore/lan/v1',
} as const;

/** BLAKE3-256 of the concatenation of `parts` (strings are UTF-8/ASCII domain strings). */
export function hash(...parts: (Uint8Array | string)[]): Uint8Array {
  const h = blake3.create();
  for (const p of parts) h.update(typeof p === 'string' ? utf8Encode(p) : p);
  return h.digest();
}

/** Cryptographically secure random bytes (WebCrypto `getRandomValues`). */
export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  // getRandomValues is limited to 65536 bytes per call.
  for (let o = 0; o < n; o += 65536) {
    globalThis.crypto.getRandomValues(out.subarray(o, Math.min(n, o + 65536)));
  }
  return out;
}

export function workspaceId(owner: Uint8Array, nonce: Uint8Array): Uint8Array {
  return hash(DOMAIN.WORKSPACE, owner, nonce);
}

export function opId(opBytes: Uint8Array): Uint8Array {
  return hash(DOMAIN.OP_ID, opBytes);
}

export function lanTag(ws: Uint8Array): Uint8Array {
  return hash(DOMAIN.LAN_TAG, ws).slice(0, 8);
}

/** Plain BLAKE3 content hash of a blob (no domain prefix, spec §4.6). */
export function blobHash(data: Uint8Array): Uint8Array {
  return blake3(data);
}

/** An Ed25519 identity. The seed never leaves this object except via `secretSeed()`. */
export class Identity {
  readonly #seed: Uint8Array;
  readonly peerId: Uint8Array;
  constructor(seed: Uint8Array) {
    if (seed.length !== 32) throw new Error('identity seed must be 32 bytes');
    this.#seed = seed.slice();
    this.peerId = ed25519.getPublicKey(this.#seed);
  }
  static generate(): Identity {
    return new Identity(randomBytes(32));
  }
  /** Domain-separated signature over `domain ‖ msg`. */
  sign(domain: string, msg: Uint8Array): Uint8Array {
    return ed25519.sign(concat(utf8Encode(domain), msg), this.#seed);
  }
  /** The 32-byte seed (for persistence only). */
  secretSeed(): Uint8Array {
    return this.#seed.slice();
  }
  toJSON(): string {
    return 'Identity(<redacted>)';
  }
}

const Point = ed25519.Point;
const L = Point.Fn.ORDER;

/**
 * Strict Ed25519 verification of `sig` over `domain ‖ msg` (spec §2):
 * canonical encodings of A and R, S < L, A and R not of small order, and the
 * cofactorless equation [S]B = R + [k]A (matches ed25519-dalek `verify_strict`).
 */
export function verify(peer: Uint8Array, domain: string, msg: Uint8Array, sig: Uint8Array): boolean {
  if (peer.length !== 32 || sig.length !== 64) return false;
  const m = concat(utf8Encode(domain), msg);
  try {
    const A = Point.fromBytes(peer, false);
    const rBytes = sig.subarray(0, 32);
    const R = Point.fromBytes(rBytes, false);
    if (A.isSmallOrder() || R.isSmallOrder()) return false;
    const s = bytesToNumberLE(sig.subarray(32, 64));
    if (s >= L) return false;
    const k = Point.Fn.create(bytesToNumberLE(sha512(concat(rBytes, peer, m))));
    const SB = s === 0n ? Point.ZERO : Point.BASE.multiply(s);
    if (!SB.equals(R.add(A.multiplyUnsafe(k)))) return false;
    // Defence in depth: the library's own strict (non-ZIP215) check must agree.
    return ed25519.verify(sig, m, peer, { zip215: false });
  } catch {
    return false;
  }
}
