/**
 * Noise_XX_25519_ChaChaPoly_BLAKE2s (Noise Protocol Framework rev. 34) — handshake and
 * cipher states, built only from audited @noble primitives.
 *
 * HASHLEN 32, BLOCKLEN 64, HMAC-BLAKE2s HKDF; the protocol name is 33 bytes (> HASHLEN) so
 * h = HASH(name); ChaChaPoly nonce = 4 zero bytes ‖ 8-byte little-endian counter.
 *   XX:  -> e
 *        <- e, ee, s, es
 *        -> s, se
 */
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { blake2s } from '@noble/hashes/blake2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { concat, utf8Encode } from './bytes.ts';
import { randomBytes } from './crypto.ts';

export const PROTOCOL_NAME = 'Noise_XX_25519_ChaChaPoly_BLAKE2s';
/** MeshCore prologue (wire spec §4.2). */
export const MESHCORE_PROLOGUE = utf8Encode('meshcore/1');
export const DHLEN = 32;
export const TAGLEN = 16;
/** Maximum Noise message size (bytes). */
export const MAX_NOISE_MESSAGE = 65535;

export class NoiseError extends Error {
  constructor(msg: string) {
    super(`noise: ${msg}`);
    this.name = 'NoiseError';
  }
}

function nonceBytes(n: number): Uint8Array {
  const b = new Uint8Array(12);
  let lo = n >>> 0;
  let hi = Math.floor(n / 0x100000000);
  for (let i = 0; i < 4; i++) {
    b[4 + i] = lo & 0xff;
    lo >>>= 8;
    b[8 + i] = hi & 0xff;
    hi >>>= 8;
  }
  return b;
}

const hash = (data: Uint8Array): Uint8Array => blake2s(data);
const hmacHash = (key: Uint8Array, data: Uint8Array): Uint8Array => hmac(blake2s, key, data);

function hkdf(ck: Uint8Array, ikm: Uint8Array, n: 2 | 3): Uint8Array[] {
  const temp = hmacHash(ck, ikm);
  const o1 = hmacHash(temp, Uint8Array.of(1));
  const o2 = hmacHash(temp, concat(o1, Uint8Array.of(2)));
  if (n === 2) return [o1, o2];
  return [o1, o2, hmacHash(temp, concat(o2, Uint8Array.of(3)))];
}

/** Noise CipherState (k, n). */
export class CipherState {
  #k: Uint8Array | null = null;
  #n = 0;
  constructor(k: Uint8Array | null = null) {
    this.#k = k;
  }
  hasKey(): boolean {
    return this.#k !== null;
  }
  get nonce(): number {
    return this.#n;
  }
  encryptWithAd(ad: Uint8Array, pt: Uint8Array): Uint8Array {
    if (this.#k === null) return pt;
    if (this.#n >= Number.MAX_SAFE_INTEGER) throw new NoiseError('nonce exhausted');
    const ct = chacha20poly1305(this.#k, nonceBytes(this.#n), ad).encrypt(pt);
    this.#n++;
    return ct;
  }
  decryptWithAd(ad: Uint8Array, ct: Uint8Array): Uint8Array {
    if (this.#k === null) return ct;
    if (this.#n >= Number.MAX_SAFE_INTEGER) throw new NoiseError('nonce exhausted');
    let pt: Uint8Array;
    try {
      pt = chacha20poly1305(this.#k, nonceBytes(this.#n), ad).decrypt(ct);
    } catch {
      throw new NoiseError('decryption failed');
    }
    this.#n++;
    return pt;
  }
  /** Transport encryption (empty associated data). */
  encrypt(pt: Uint8Array): Uint8Array {
    if (pt.length + TAGLEN > MAX_NOISE_MESSAGE) throw new NoiseError('message too large');
    return this.encryptWithAd(new Uint8Array(0), pt);
  }
  decrypt(ct: Uint8Array): Uint8Array {
    if (ct.length > MAX_NOISE_MESSAGE) throw new NoiseError('message too large');
    if (ct.length < TAGLEN) throw new NoiseError('message too short');
    return this.decryptWithAd(new Uint8Array(0), ct);
  }
}

class SymmetricState {
  ck: Uint8Array;
  h: Uint8Array;
  cs = new CipherState();
  constructor(protocolName: string) {
    const name = utf8Encode(protocolName);
    if (name.length <= 32) {
      this.h = new Uint8Array(32);
      this.h.set(name);
    } else {
      this.h = hash(name);
    }
    this.ck = this.h.slice();
  }
  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf(this.ck, ikm, 2);
    this.ck = ck!;
    this.cs = new CipherState(k!.slice(0, 32));
  }
  mixHash(data: Uint8Array): void {
    this.h = hash(concat(this.h, data));
  }
  encryptAndHash(pt: Uint8Array): Uint8Array {
    const ct = this.cs.encryptWithAd(this.h, pt);
    this.mixHash(ct);
    return ct;
  }
  decryptAndHash(ct: Uint8Array): Uint8Array {
    const pt = this.cs.decryptWithAd(this.h, ct);
    this.mixHash(ct);
    return pt;
  }
  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf(this.ck, new Uint8Array(0), 2);
    return [new CipherState(k1!.slice(0, 32)), new CipherState(k2!.slice(0, 32))];
  }
}

interface KeyPair {
  secret: Uint8Array;
  public: Uint8Array;
}

function keyPair(secret?: Uint8Array): KeyPair {
  const s = secret ? secret.slice() : randomBytes(32);
  return { secret: s, public: x25519.getPublicKey(s) };
}

function dh(secret: Uint8Array, pub: Uint8Array): Uint8Array {
  try {
    return x25519.getSharedSecret(secret, pub);
  } catch {
    throw new NoiseError('invalid DH public key');
  }
}

export interface HandshakeOptions {
  initiator: boolean;
  /** X25519 static secret; random if omitted (MeshCore uses a fresh static per process/connection). */
  staticSecret?: Uint8Array;
  /** Ephemeral secret (test vectors only); random if omitted. */
  ephemeralSecret?: Uint8Array;
  prologue?: Uint8Array;
}

/** Noise XX handshake state machine. Message order: I→R, R→I, I→R. */
export class XXHandshake {
  readonly initiator: boolean;
  readonly #ss: SymmetricState;
  readonly #s: KeyPair;
  readonly #ephemeralSecret: Uint8Array | undefined;
  #e: KeyPair | null = null;
  #re: Uint8Array | null = null;
  #rs: Uint8Array | null = null;
  #step = 0;

  constructor(opts: HandshakeOptions) {
    this.initiator = opts.initiator;
    this.#s = keyPair(opts.staticSecret);
    this.#ephemeralSecret = opts.ephemeralSecret;
    this.#ss = new SymmetricState(PROTOCOL_NAME);
    this.#ss.mixHash(opts.prologue ?? MESHCORE_PROLOGUE);
  }

  get localStatic(): Uint8Array {
    return this.#s.public;
  }
  get remoteStatic(): Uint8Array | null {
    return this.#rs;
  }
  get handshakeHash(): Uint8Array {
    return this.#ss.h.slice();
  }
  get isFinished(): boolean {
    return this.#step >= 3;
  }
  /** True if the next action for this side is writeMessage. */
  get isMyTurn(): boolean {
    return !this.isFinished && (this.#step % 2 === 0) === this.initiator;
  }

  writeMessage(payload: Uint8Array): Uint8Array {
    if (!this.isMyTurn) throw new NoiseError('not our turn to write');
    const out: Uint8Array[] = [];
    const ss = this.#ss;
    switch (this.#step) {
      case 0: {
        this.#e = keyPair(this.#ephemeralSecret);
        out.push(this.#e.public);
        ss.mixHash(this.#e.public);
        break;
      }
      case 1: {
        this.#e = keyPair(this.#ephemeralSecret);
        out.push(this.#e.public);
        ss.mixHash(this.#e.public);
        ss.mixKey(dh(this.#e.secret, this.#re!)); // ee
        out.push(ss.encryptAndHash(this.#s.public)); // s
        ss.mixKey(dh(this.#s.secret, this.#re!)); // es
        break;
      }
      case 2: {
        out.push(ss.encryptAndHash(this.#s.public)); // s
        ss.mixKey(dh(this.#s.secret, this.#re!)); // se
        break;
      }
    }
    out.push(ss.encryptAndHash(payload));
    this.#step++;
    const msg = concat(...out);
    if (msg.length > MAX_NOISE_MESSAGE) throw new NoiseError('handshake message too large');
    return msg;
  }

  readMessage(msg: Uint8Array): Uint8Array {
    if (this.isFinished || this.isMyTurn) throw new NoiseError('not our turn to read');
    const ss = this.#ss;
    let off = 0;
    const take = (n: number): Uint8Array => {
      if (off + n > msg.length) throw new NoiseError('handshake message too short');
      const b = msg.subarray(off, off + n);
      off += n;
      return b;
    };
    const sLen = DHLEN + TAGLEN; // static key is always encrypted where it appears in XX
    switch (this.#step) {
      case 0: {
        this.#re = take(DHLEN).slice();
        ss.mixHash(this.#re);
        break;
      }
      case 1: {
        this.#re = take(DHLEN).slice();
        ss.mixHash(this.#re);
        ss.mixKey(dh(this.#e!.secret, this.#re)); // ee
        this.#rs = ss.decryptAndHash(take(sLen)).slice(); // s
        ss.mixKey(dh(this.#e!.secret, this.#rs)); // es
        break;
      }
      case 2: {
        this.#rs = ss.decryptAndHash(take(sLen)).slice(); // s
        ss.mixKey(dh(this.#e!.secret, this.#rs)); // se
        break;
      }
    }
    const payload = ss.decryptAndHash(msg.subarray(off));
    this.#step++;
    return payload;
  }

  /** After the handshake: [send, recv] cipher states for this side. */
  split(): { send: CipherState; recv: CipherState } {
    if (!this.isFinished) throw new NoiseError('handshake not finished');
    const [c1, c2] = this.#ss.split();
    return this.initiator ? { send: c1, recv: c2 } : { send: c2, recv: c1 };
  }
}
