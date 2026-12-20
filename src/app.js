import { Camera } from './camera.js';
import { EntropyPool, extractNoise, estimateEntropy, creditBits, uniformInt, uuidv4, toHex } from './entropy.js';

// Sampling geometry. 128×96 × 3 channels × 1 bit = 4608 bytes of raw noise per frame.
const SAMPLE_W = 128;
const SAMPLE_H = 96;
const MIN_FRAME_INTERVAL_MS = 80; // ~12 fps is plenty; keeps the phone cool.
const SEED_THRESHOLD_BITS = 2048;
const MIN_FRAMES = 24;
const HISTORY_MAX = 12;

const $ = (id) => document.getElementById(id);
const els = {
  video: $('video'),
  noise: $('noise'),
  start: $('start'),
  flip: $('flip'),
  status: $('status'),
  meterFill: $('meter-fill'),
  meterLabel: $('meter-label'),
  stFrames: $('st-frames'),
  stFps: $('st-fps'),
  stRaw: $('st-raw'),
  stMinEnt: $('st-minent'),
  stShannon: $('st-shannon'),
  stCredited: $('st-credited'),
  stOutputs: $('st-outputs'),
  health: $('health'),
  kind: $('kind'),
  hexLen: $('hex-len'),
  intMin: $('int-min'),
  intMax: $('int-max'),
  diceSides: $('dice-sides'),
  diceCount: $('dice-count'),
  generate: $('generate'),
  output: $('output'),
  copy: $('copy'),
  history: $('history'),
  mixOs: $('mix-os'),
  spend: $('spend'),
  bitsPerChannel: $('bits-per-channel'),
  reset: $('reset'),
};

const camera = new Camera(els.video);
const noiseCtx = els.noise.getContext('2d');
els.noise.width = SAMPLE_W;
els.noise.height = SAMPLE_H;
const noiseImage = noiseCtx.createImageData(SAMPLE_W, SAMPLE_H);

let pool = makePool();
let running = false;
let rafId = 0;
let prev = null;
let lastTick = 0;
let lowEntropyStreak = 0;
let fpsWindow = [];
const history = [];

function makePool() {
  return new EntropyPool({
    mixOs: els.mixOs.checked,
    mode: els.spend.checked ? 'spend' : 'drbg',
    seedThresholdBits: SEED_THRESHOLD_BITS,
    minAbsorbs: MIN_FRAMES,
  });
}

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.className = `status ${kind}`.trim();
}

function fmtInt(n) {
  return n.toLocaleString();
}

function updateStats(stats, credit) {
  const credited = pool.creditedBits;
  const frames = pool.absorbs;
  const pct = Math.min(100, Math.round((Math.min(credited / SEED_THRESHOLD_BITS, frames / MIN_FRAMES) * 100)));
  els.meterFill.style.width = `${pct}%`;
  els.meterFill.classList.toggle('ready', pool.seeded);
  els.meterLabel.textContent = pool.seeded
    ? `Seeded · ${fmtInt(credited)} bits credited`
    : `Collecting · ${fmtInt(credited)} / ${fmtInt(SEED_THRESHOLD_BITS)} bits · ${frames} / ${MIN_FRAMES} frames`;
  els.stFrames.textContent = fmtInt(frames);
  els.stCredited.textContent = fmtInt(credited);
  els.stOutputs.textContent = fmtInt(pool.outputs);
  if (stats) {
    els.stRaw.textContent = fmtInt(stats.length);
    els.stMinEnt.textContent = stats.minEntropy.toFixed(2);
    els.stShannon.textContent = stats.shannon.toFixed(2);
  }
  const now = performance.now();
  fpsWindow = fpsWindow.filter((t) => now - t < 2000);
  els.stFps.textContent = (fpsWindow.length / 2).toFixed(1);

  if (credit === 0 && stats) {
    lowEntropyStreak++;
  } else {
    lowEntropyStreak = 0;
  }
  if (lowEntropyStreak >= 5) {
    els.health.hidden = false;
    els.health.textContent =
      'No usable noise in the last frames (frozen or saturated image). Uncover the lens, move the phone, or point it at something textured.';
  } else {
    els.health.hidden = true;
  }
  refreshGenerateState();
}

function refreshGenerateState() {
  const kind = els.kind.value;
  const nBytes = bytesNeeded(kind);
  const ok = pool.seeded && pool.canGenerate(nBytes);
  els.generate.disabled = !ok;
  if (!pool.seeded) {
    els.generate.textContent = running ? 'Collecting entropy…' : 'Start the camera first';
  } else if (!ok) {
    els.generate.textContent = `Need ${fmtInt(nBytes * 8)} bits, have ${fmtInt(pool.creditedBits)}`;
  } else {
    els.generate.textContent = 'Generate';
  }
}

function bytesNeeded(kind) {
  switch (kind) {
    case 'hex':
      return clampInt(els.hexLen.value, 1, 1024, 32);
    case 'int': {
      const min = Number(els.intMin.value), max = Number(els.intMax.value);
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max <= min) return 1;
      return Math.ceil((BigInt(max) - BigInt(min)).toString(2).length / 8);
    }
    case 'dice':
      return clampInt(els.diceCount.value, 1, 20, 1);
    case 'coin':
      return 1;
    case 'uuid':
      return 16;
    default:
      return 32;
  }
}

function clampInt(v, lo, hi, dflt) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

function renderNoise(raw) {
  // Unpack the XORed LSBs back into an image: each channel becomes 0 or 255.
  // This is the Lavarand "lava": pure sensor noise, scene content removed.
  const d = noiseImage.data;
  const total = SAMPLE_W * SAMPLE_H * 3;
  let bit = 0;
  for (let i = 0, p = 0; i < total; i++, bit++) {
    const byte = raw[bit >>> 3];
    const v = byte === undefined ? 0 : (byte >>> (7 - (bit & 7))) & 1;
    d[p++] = v ? 255 : 0;
    if (i % 3 === 2) d[p++] = 255;
  }
  noiseCtx.putImageData(noiseImage, 0, 0);
}

async function processFrame() {
  if (!camera.hasFrame) return;
  const img = camera.grab(SAMPLE_W, SAMPLE_H);
  if (prev) {
    const bitsPerChannel = clampInt(els.bitsPerChannel.value, 1, 4, 1);
    const raw = extractNoise(img.data, prev, { bitsPerChannel });
    const stats = estimateEntropy(raw);
    const credit = creditBits(stats);
    await pool.absorb(raw, credit);
    fpsWindow.push(performance.now());
    if (bitsPerChannel === 1) renderNoise(raw);
    else renderNoise(extractNoise(img.data, prev));
    updateStats(stats, credit);
    if (pool.seeded && pool.absorbs === MIN_FRAMES) setStatus('Seeded. Keep the camera running to keep reseeding.', 'ok');
  }
  prev = img.data;
}

function tick(now) {
  if (!running) return;
  if (now - lastTick >= MIN_FRAME_INTERVAL_MS) {
    lastTick = now;
    processFrame()
      .catch((e) => {
        console.error(e);
        setStatus(`Frame processing failed: ${e.message}`, 'err');
      })
      .finally(() => {
        if (running) rafId = requestAnimationFrame(tick);
      });
  } else {
    rafId = requestAnimationFrame(tick);
  }
}

async function startCamera() {
  if (!window.isSecureContext) {
    setStatus('Camera access needs HTTPS (or localhost). Open this page over https://.', 'err');
    return;
  }
  if (!Camera.supported()) {
    setStatus('This browser does not support camera capture (getUserMedia).', 'err');
    return;
  }
  els.start.disabled = true;
  setStatus('Requesting camera…');
  try {
    const settings = await camera.start();
    running = true;
    prev = null;
    lastTick = 0;
    els.start.textContent = 'Stop camera';
    els.start.disabled = false;
    els.flip.hidden = (await Camera.videoInputCount()) < 2;
    setStatus(`Camera on (${settings.width}×${settings.height}). Collecting sensor noise…`);
    rafId = requestAnimationFrame(tick);
  } catch (e) {
    els.start.disabled = false;
    const msg =
      e.name === 'NotAllowedError'
        ? 'Camera permission denied. Allow camera access for this site and try again.'
        : e.name === 'NotFoundError'
          ? 'No camera found on this device.'
          : e.name === 'NotReadableError'
            ? 'Camera is in use by another app.'
            : `Could not start camera: ${e.message}`;
    setStatus(msg, 'err');
  }
  refreshGenerateState();
}

function stopCamera() {
  running = false;
  cancelAnimationFrame(rafId);
  camera.stop();
  prev = null;
  els.start.textContent = 'Start camera';
  setStatus(pool.seeded ? 'Camera off. Pool stays seeded; outputs no longer reseed.' : 'Camera off.');
  refreshGenerateState();
}

async function generate() {
  els.generate.disabled = true;
  try {
    const kind = els.kind.value;
    const gen = (n) => pool.generate(n);
    let text;
    switch (kind) {
      case 'hex':
        text = toHex(await gen(clampInt(els.hexLen.value, 1, 1024, 32)));
        break;
      case 'int': {
        const min = Number(els.intMin.value), max = Number(els.intMax.value);
        if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min) {
          throw new Error('Enter integer bounds with max ≥ min');
        }
        text = String(await uniformInt(gen, min, max));
        break;
      }
      case 'dice': {
        const sides = clampInt(els.diceSides.value, 2, 1000, 6);
        const count = clampInt(els.diceCount.value, 1, 20, 1);
        const rolls = [];
        for (let i = 0; i < count; i++) rolls.push(await uniformInt(gen, 1, sides));
        text = count === 1 ? String(rolls[0]) : `${rolls.join(' ')}  (sum ${rolls.reduce((a, b) => a + b, 0)})`;
        break;
      }
      case 'coin':
        text = (await uniformInt(gen, 0, 1)) ? 'Heads' : 'Tails';
        break;
      case 'uuid':
        text = await uuidv4(gen);
        break;
      default:
        throw new Error('Unknown output type');
    }
    els.output.textContent = text;
    els.copy.hidden = false;
    history.unshift({ kind, text, at: new Date() });
    history.splice(HISTORY_MAX);
    renderHistory();
  } catch (e) {
    setStatus(e.message, 'err');
  } finally {
    updateStats(null, null);
  }
}

function renderHistory() {
  els.history.replaceChildren(
    ...history.map(({ kind, text, at }) => {
      const li = document.createElement('li');
      const k = document.createElement('span');
      k.className = 'hist-kind';
      k.textContent = `${kind} · ${at.toLocaleTimeString()}`;
      const v = document.createElement('code');
      v.textContent = text;
      li.append(k, v);
      return li;
    }),
  );
}

function showParams() {
  const kind = els.kind.value;
  for (const el of document.querySelectorAll('[data-kind]')) {
    el.hidden = !el.dataset.kind.split(' ').includes(kind);
  }
  refreshGenerateState();
}

function resetPool() {
  pool = makePool();
  lowEntropyStreak = 0;
  updateStats(null, null);
  setStatus(running ? 'Pool reset. Collecting sensor noise…' : 'Pool reset.');
}

els.start.addEventListener('click', () => (running ? stopCamera() : startCamera()));
els.flip.addEventListener('click', async () => {
  try {
    prev = null;
    await camera.flip();
  } catch (e) {
    setStatus(`Could not switch camera: ${e.message}`, 'err');
  }
});
els.generate.addEventListener('click', generate);
els.kind.addEventListener('change', showParams);
for (const el of [els.hexLen, els.intMin, els.intMax, els.diceSides, els.diceCount]) {
  el.addEventListener('input', refreshGenerateState);
}
els.mixOs.addEventListener('change', () => {
  pool.mixOs = els.mixOs.checked;
});
els.spend.addEventListener('change', () => {
  pool.mode = els.spend.checked ? 'spend' : 'drbg';
  refreshGenerateState();
});
els.reset.addEventListener('click', resetPool);
els.copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(els.output.textContent);
    els.copy.textContent = 'Copied';
    setTimeout(() => (els.copy.textContent = 'Copy'), 1200);
  } catch {
    setStatus('Clipboard access denied; select the text to copy it.', 'err');
  }
});
document.addEventListener('visibilitychange', () => {
  // Browsers pause camera tracks in the background anyway; be explicit so the
  // user sees a consistent state when they come back.
  if (document.hidden && running) stopCamera();
});

if (!window.isSecureContext) {
  setStatus('Not a secure context: camera access requires HTTPS (or localhost).', 'err');
} else if (!Camera.supported()) {
  setStatus('This browser does not support camera capture (getUserMedia).', 'err');
} else {
  setStatus('Tap "Start camera" to begin collecting sensor noise.');
}
showParams();
updateStats(null, null);

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW registration failed', e));
}
