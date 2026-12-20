import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractNoise,
  estimateEntropy,
  creditBits,
  EntropyPool,
  uniformInt,
  uuidv4,
  toHex,
} from '../src/entropy.js';

const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

function rgba(pixels) {
  // pixels: array of [r,g,b]
  const out = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach(([r, g, b], i) => out.set([r, g, b, 255], i * 4));
  return out;
}

test('extractNoise packs one LSB per channel, MSB first', () => {
  // 8 channel values -> 1 byte. Pixels: (1,0,1) (0,1,1) (0,1,x)
  const frame = rgba([
    [1, 0, 1],
    [0, 1, 1],
    [0, 1, 0],
  ]);
  const out = extractNoise(frame, null);
  assert.equal(out.length, 1); // 9 bits -> 1 full byte, 1 bit dropped
  assert.equal(out[0], 0b10101101);
});

test('extractNoise XORs with the previous frame', () => {
  const a = rgba([[255, 254, 3], [128, 129, 130], [7, 8, 9]]);
  const b = rgba([[255, 255, 3], [128, 128, 131], [6, 8, 9]]);
  const out = extractNoise(a, b);
  // XOR LSBs: (0,1,0) (0,1,1) (1,0,0) -> first 8 bits 01001110
  assert.equal(out[0], 0b01001110);
  assert.deepEqual(extractNoise(a, a), new Uint8Array([0]));
});

test('extractNoise supports 2 bits per channel', () => {
  const frame = rgba([[3, 2, 1], [0, 3, 3]]); // 11 10 01 00 | 11 11 -> 0xE4, then 4 bits dropped
  const out = extractNoise(frame, null, { bitsPerChannel: 2 });
  assert.equal(out.length, 1);
  assert.equal(out[0], 0b11100100);
  assert.throws(() => extractNoise(frame, null, { bitsPerChannel: 0 }), RangeError);
  assert.throws(() => extractNoise(frame, rgba([[0, 0, 0]])), RangeError);
});

test('extractNoise output length scales with frame size', () => {
  const w = 160, h = 120;
  const frame = new Uint8ClampedArray(w * h * 4);
  assert.equal(extractNoise(frame).length, Math.floor((w * h * 3) / 8));
});

test('estimateEntropy: constant input has zero entropy', () => {
  const s = estimateEntropy(new Uint8Array(4096).fill(0x5a));
  assert.equal(s.shannon, 0);
  assert.equal(s.minEntropy, 0);
  assert.equal(s.distinct, 1);
  assert.equal(creditBits(s), 0);
});

test('estimateEntropy: uniform random input is close to 8 bits/byte', () => {
  const s = estimateEntropy(rand(1 << 16));
  assert.ok(s.shannon > 7.95, `shannon ${s.shannon}`);
  assert.ok(s.minEntropy > 7.3 && s.minEntropy <= 8, `minEntropy ${s.minEntropy}`);
  assert.equal(s.distinct, 256);
});

test('estimateEntropy: confidence bound penalises small samples', () => {
  const big = estimateEntropy(rand(1 << 16)).minEntropy;
  const small = estimateEntropy(rand(256)).minEntropy;
  assert.ok(small < big, `small ${small} should be below big ${big}`);
});

test('estimateEntropy: empty input', () => {
  assert.deepEqual(estimateEntropy(new Uint8Array(0)), { length: 0, shannon: 0, minEntropy: 0, mcv: 0, distinct: 0 });
});

test('creditBits applies the safety factor and floor', () => {
  const stats = { length: 1000, minEntropy: 6 };
  assert.equal(creditBits(stats), Math.floor(6 * 1000 * 0.25));
  assert.equal(creditBits(stats, { safetyFactor: 1 }), 6000);
  assert.equal(creditBits({ length: 1000, minEntropy: 0.5 }), 0);
  assert.equal(creditBits(null), 0);
});

test('EntropyPool refuses output until seeded', async () => {
  const pool = new EntropyPool({ mixOs: false, seedThresholdBits: 256, minAbsorbs: 2 });
  assert.equal(pool.seeded, false);
  await assert.rejects(() => pool.generate(16), /not seeded/);
  await pool.absorb(rand(64), 300);
  assert.equal(pool.seeded, false, 'needs minAbsorbs frames too');
  await pool.absorb(rand(64), 0);
  assert.equal(pool.seeded, true);
  const out = await pool.generate(16);
  assert.equal(out.length, 16);
  assert.equal(pool.outputs, 1);
  assert.equal(pool.outputBytes, 16);
});

test('EntropyPool is deterministic without OS mixing and ratchets forward', async () => {
  const seedA = rand(100), seedB = rand(100);
  const mk = async () => {
    const p = new EntropyPool({ mixOs: false, seedThresholdBits: 8, minAbsorbs: 1 });
    await p.absorb(seedA, 100);
    await p.absorb(seedB, 100);
    return p;
  };
  const p1 = await mk(), p2 = await mk();
  const a1 = await p1.generate(40), a2 = await p2.generate(40);
  assert.equal(toHex(a1), toHex(a2));
  const b1 = await p1.generate(40);
  assert.notEqual(toHex(a1), toHex(b1), 'state must change after each output');
  // Output longer than one SHA-256 block must not repeat the first block.
  assert.notEqual(toHex(a1.subarray(0, 8)), toHex(a1.subarray(32, 40)));
});

test('EntropyPool output depends on absorbed data', async () => {
  const p1 = new EntropyPool({ mixOs: false, seedThresholdBits: 8, minAbsorbs: 1 });
  const p2 = new EntropyPool({ mixOs: false, seedThresholdBits: 8, minAbsorbs: 1 });
  await p1.absorb(new Uint8Array([1, 2, 3]), 100);
  await p2.absorb(new Uint8Array([1, 2, 4]), 100);
  assert.notEqual(toHex(await p1.generate(32)), toHex(await p2.generate(32)));
});

test('EntropyPool with OS mixing is non-deterministic', async () => {
  const p1 = new EntropyPool({ mixOs: true, seedThresholdBits: 8, minAbsorbs: 1 });
  const p2 = new EntropyPool({ mixOs: true, seedThresholdBits: 8, minAbsorbs: 1 });
  await p1.absorb(new Uint8Array([1]), 100);
  await p2.absorb(new Uint8Array([1]), 100);
  assert.notEqual(toHex(await p1.generate(32)), toHex(await p2.generate(32)));
});

test('EntropyPool spend mode debits credited bits', async () => {
  const pool = new EntropyPool({ mixOs: false, mode: 'spend', seedThresholdBits: 64, minAbsorbs: 1 });
  await pool.absorb(rand(32), 100);
  assert.equal(pool.canGenerate(8), true);
  assert.equal(pool.canGenerate(13), false);
  await pool.generate(8);
  assert.equal(pool.creditedBits, 36);
  await assert.rejects(() => pool.generate(8), /Not enough credited entropy/);
  // drbg mode never debits
  const d = new EntropyPool({ mixOs: false, seedThresholdBits: 64, minAbsorbs: 1 });
  await d.absorb(rand(32), 100);
  await d.generate(64);
  assert.equal(d.creditedBits, 100);
});

test('EntropyPool validates arguments', async () => {
  assert.throws(() => new EntropyPool({ mode: 'nope' }), RangeError);
  const pool = new EntropyPool({ mixOs: false, seedThresholdBits: 0, minAbsorbs: 0 });
  await assert.rejects(() => pool.generate(0), RangeError);
});

test('uniformInt stays in bounds and covers the range', async () => {
  const gen = async (n) => rand(n);
  const counts = new Map();
  for (let i = 0; i < 3000; i++) {
    const v = await uniformInt(gen, -3, 3);
    assert.ok(v >= -3 && v <= 3, `out of range: ${v}`);
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  assert.equal(counts.size, 7);
  for (const [, c] of counts) assert.ok(c > 300 && c < 560, `skewed bucket count ${c}`);
  assert.equal(await uniformInt(gen, 42, 42), 42);
  const big = await uniformInt(gen, 0, Number.MAX_SAFE_INTEGER);
  assert.ok(Number.isSafeInteger(big) && big >= 0);
  await assert.rejects(() => uniformInt(gen, 5, 4), RangeError);
  await assert.rejects(() => uniformInt(gen, 0.5, 4), RangeError);
});

test('uniformInt rejects values that would introduce modulo bias', async () => {
  // range 6 over 1 byte: limit = 252; feed 255, 253, 252 (rejected) then 7 -> 1
  const feed = [255, 253, 252, 7];
  const gen = async () => new Uint8Array([feed.shift()]);
  assert.equal(await uniformInt(gen, 0, 5), 1);
  assert.equal(feed.length, 0);
});

test('uuidv4 sets version and variant bits', async () => {
  const id = await uuidv4(async (n) => rand(n));
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
