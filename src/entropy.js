// Entropy extraction, estimation and conditioning for lavarand-browser.
//
// This module is pure: it depends only on WebCrypto (globalThis.crypto), so it
// runs unchanged in browsers and in Node >= 20 and is unit-tested under Node.
//
// Pipeline (see README for the rationale):
//   camera frame (RGBA) ──extractNoise──▶ raw noise bytes
//                                          │
//                                          ├─estimateEntropy─▶ min-entropy estimate ─creditBits─▶ bits credited
//                                          │
//                                          └─EntropyPool.absorb─▶ SHA-256 chained pool state
//   EntropyPool.generate ─▶ SHA-256 counter-mode output + ratchet (forward secrecy)

const te = new TextEncoder();
const D_ABSORB = te.encode('lavarand-browser/v1/absorb');
const D_MIX = te.encode('lavarand-browser/v1/mix-os');
const D_OUT = te.encode('lavarand-browser/v1/output');
const D_RATCHET = te.encode('lavarand-browser/v1/ratchet');

function getSubtle(subtle) {
  const s = subtle ?? globalThis.crypto?.subtle;
  if (!s) throw new Error('WebCrypto (crypto.subtle) is not available in this environment');
  return s;
}

export function concat(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function u32be(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
}

export async function sha256(data, subtle) {
  return new Uint8Array(await getSubtle(subtle).digest('SHA-256', data));
}

export function toHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/**
 * Extract the noisy low-order bits from a frame.
 *
 * Image sensor noise (shot noise, read noise, thermal noise) lives in the least
 * significant bits of each colour channel. XOR-ing against the previous frame
 * removes the static scene content so what is left is dominated by the
 * frame-to-frame noise rather than by what the camera is pointed at.
 *
 * @param {Uint8ClampedArray|Uint8Array} curr RGBA pixels of the current frame
 * @param {Uint8ClampedArray|Uint8Array|null} prev RGBA pixels of the previous frame (same size) or null
 * @param {{bitsPerChannel?: number}} opts how many low bits of each R, G, B value to keep (1..8)
 * @returns {Uint8Array} packed bits, MSB first
 */
export function extractNoise(curr, prev = null, { bitsPerChannel = 1 } = {}) {
  if (!Number.isInteger(bitsPerChannel) || bitsPerChannel < 1 || bitsPerChannel > 8) {
    throw new RangeError('bitsPerChannel must be an integer in 1..8');
  }
  if (prev && prev.length !== curr.length) throw new RangeError('prev and curr must be the same size');
  const mask = (1 << bitsPerChannel) - 1;
  const pixels = curr.length >>> 2;
  const totalBits = pixels * 3 * bitsPerChannel;
  const out = new Uint8Array(totalBits >>> 3);
  let acc = 0;
  let nbits = 0;
  let o = 0;
  for (let i = 0; i < pixels; i++) {
    const p = i << 2;
    for (let c = 0; c < 3; c++) {
      let v = curr[p + c];
      if (prev) v ^= prev[p + c];
      acc = (acc << bitsPerChannel) | (v & mask);
      nbits += bitsPerChannel;
      while (nbits >= 8) {
        nbits -= 8;
        out[o++] = (acc >>> nbits) & 0xff;
      }
      acc &= 0xffff;
    }
  }
  return out;
}

/**
 * Byte-histogram entropy estimates for a block of raw noise.
 *
 * `minEntropy` follows the "most common value" estimator from NIST SP 800-90B
 * section 6.3.1: the 99% upper confidence bound of the most frequent byte's
 * probability is used, so small samples are credited conservatively.
 *
 * @param {Uint8Array} bytes
 * @returns {{length:number, shannon:number, minEntropy:number, mcv:number, distinct:number}}
 *   entropies are per byte, in bits
 */
export function estimateEntropy(bytes) {
  const n = bytes.length;
  if (n === 0) return { length: 0, shannon: 0, minEntropy: 0, mcv: 0, distinct: 0 };
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[bytes[i]]++;
  let shannon = 0;
  let max = 0;
  let distinct = 0;
  for (let i = 0; i < 256; i++) {
    const c = hist[i];
    if (c === 0) continue;
    distinct++;
    const p = c / n;
    shannon -= p * Math.log2(p);
    if (c > max) max = c;
  }
  const pHat = max / n;
  const pUpper = n > 1 ? Math.min(1, pHat + 2.576 * Math.sqrt((pHat * (1 - pHat)) / (n - 1))) : 1;
  const minEntropy = -Math.log2(pUpper);
  return { length: n, shannon: shannon + 0, minEntropy: minEntropy + 0, mcv: pHat, distinct };
}

/**
 * Decide how many bits to credit the pool for a block of raw noise.
 *
 * The histogram estimator only sees first-order byte statistics; it cannot see
 * spatial correlation (demosaicing, denoising, compression) between neighbouring
 * sensor values. `safetyFactor` discounts the estimate for that, and blocks whose
 * estimate is below `floorBitsPerByte` (lens covered, frozen frame, saturated
 * image) are credited nothing at all.
 */
export function creditBits(stats, { safetyFactor = 0.25, floorBitsPerByte = 1 } = {}) {
  if (!stats || stats.length === 0 || !(stats.minEntropy >= floorBitsPerByte)) return 0;
  return Math.floor(stats.minEntropy * stats.length * safetyFactor);
}

/**
 * SHA-256 based entropy pool and output generator.
 *
 * Absorb: state = H(D_ABSORB || state || len(raw) || raw)
 * Generate:
 *   key   = mixOs ? H(D_MIX || state || os_random_32) : state
 *   out_i = H(D_OUT || key || i) for i = 0, 1, ...
 *   state = H(D_RATCHET || key)       (forward secrecy: old outputs cannot be
 *                                      recovered from a later state)
 *
 * Two accounting modes:
 *   'drbg'  (default) once `seedThresholdBits` have been credited across at
 *           least `minAbsorbs` frames the pool is seeded and may produce any
 *           amount of output; output security is computational (SHA-256), and
 *           every further frame reseeds it.
 *   'spend' every output byte consumes 8 credited bits. Output is refused when
 *           the balance is too low. Closer to the "one-time" spirit of a true
 *           RNG, at the cost of throughput.
 */
export class EntropyPool {
  #state = new Uint8Array(32);
  #credited = 0;
  #absorbs = 0;
  #absorbedBytes = 0;
  #outputs = 0;
  #outputBytes = 0;
  #seeded = false;
  #subtle;
  #getRandomValues;

  constructor({
    subtle,
    getRandomValues,
    mixOs = true,
    mode = 'drbg',
    seedThresholdBits = 2048,
    minAbsorbs = 24,
  } = {}) {
    this.#subtle = getSubtle(subtle);
    this.#getRandomValues =
      getRandomValues ?? (globalThis.crypto ? (a) => globalThis.crypto.getRandomValues(a) : null);
    if (mixOs && !this.#getRandomValues) throw new Error('mixOs requires crypto.getRandomValues');
    if (mode !== 'drbg' && mode !== 'spend') throw new RangeError("mode must be 'drbg' or 'spend'");
    this.mixOs = mixOs;
    this.mode = mode;
    this.seedThresholdBits = seedThresholdBits;
    this.minAbsorbs = minAbsorbs;
  }

  get creditedBits() {
    return this.#credited;
  }
  get absorbs() {
    return this.#absorbs;
  }
  get absorbedBytes() {
    return this.#absorbedBytes;
  }
  get outputs() {
    return this.#outputs;
  }
  get outputBytes() {
    return this.#outputBytes;
  }
  /**
   * Seeding latches: once enough entropy has been credited across enough frames
   * the pool stays seeded, even in spend mode where the balance later drops.
   */
  get seeded() {
    if (!this.#seeded && this.#credited >= this.seedThresholdBits && this.#absorbs >= this.minAbsorbs) {
      this.#seeded = true;
    }
    return this.#seeded;
  }

  /** Bits available to spend on output. In drbg mode this is unbounded once seeded. */
  canGenerate(nBytes) {
    if (!this.seeded) return false;
    if (this.mode === 'spend') return this.#credited >= nBytes * 8;
    return true;
  }

  /** Mix raw noise into the pool and credit it with `creditedBits` bits of entropy. */
  async absorb(raw, creditedBits = 0) {
    if (!(raw instanceof Uint8Array)) raw = new Uint8Array(raw.buffer ?? raw);
    this.#state = await sha256(concat(D_ABSORB, this.#state, u32be(raw.length), raw), this.#subtle);
    this.#credited += Math.max(0, Math.floor(creditedBits));
    this.#absorbs++;
    this.#absorbedBytes += raw.length;
  }

  /** Produce `nBytes` of output. Throws if the pool is not ready. */
  async generate(nBytes) {
    if (!Number.isInteger(nBytes) || nBytes < 1) throw new RangeError('nBytes must be a positive integer');
    if (!this.seeded) throw new Error('Entropy pool is not seeded yet');
    if (!this.canGenerate(nBytes)) throw new Error('Not enough credited entropy to spend');
    let key = this.#state;
    if (this.mixOs) {
      const os = new Uint8Array(32);
      this.#getRandomValues(os);
      key = await sha256(concat(D_MIX, key, os), this.#subtle);
    }
    const out = new Uint8Array(nBytes);
    for (let ctr = 0, off = 0; off < nBytes; ctr++, off += 32) {
      const block = await sha256(concat(D_OUT, key, u32be(ctr)), this.#subtle);
      out.set(block.subarray(0, Math.min(32, nBytes - off)), off);
    }
    this.#state = await sha256(concat(D_RATCHET, key), this.#subtle);
    if (this.mode === 'spend') this.#credited -= nBytes * 8;
    this.#outputs++;
    this.#outputBytes += nBytes;
    return out;
  }
}

/**
 * Uniform integer in [min, max] (inclusive) by rejection sampling, so there is
 * no modulo bias. `generate(nBytes)` must return (a promise of) nBytes random bytes.
 */
export async function uniformInt(generate, min, max) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) throw new RangeError('bounds must be safe integers');
  if (max < min) throw new RangeError('max must be >= min');
  const range = BigInt(max) - BigInt(min) + 1n;
  if (range === 1n) return min;
  const nBytes = Math.ceil((range - 1n).toString(2).length / 8);
  const space = 1n << BigInt(nBytes * 8);
  const limit = space - (space % range);
  for (;;) {
    const bytes = await generate(nBytes);
    let v = 0n;
    for (const b of bytes) v = (v << 8n) | BigInt(b);
    if (v < limit) return Number(BigInt(min) + (v % range));
  }
}

/** RFC 9562 version 4 UUID from 16 generated bytes. */
export async function uuidv4(generate) {
  const b = await generate(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = toHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
