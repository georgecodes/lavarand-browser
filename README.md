# Lavarand Browser

Random numbers from your phone camera's sensor noise, entirely in a mobile browser.
Inspired by SGI's [Lavarand](https://en.wikipedia.org/wiki/Lavarand) and Cloudflare's
lava-lamp wall, minus the lamps: the image sensor itself is the noise source.

No build step, no dependencies, no network calls. Point your phone at anything (or
nothing: a covered lens still produces read noise on most sensors) and the app turns
the frame-to-frame noise into hex, integers, dice, coin flips or UUIDs.

## Running it

Camera access needs a secure context, so a phone on your LAN needs HTTPS.

```sh
npm test                 # unit tests for the entropy core (Node >= 20, no deps)
scripts/make-cert.sh     # once: self-signed cert with your LAN IPs in the SAN
npm start                # serves https://0.0.0.0:8443/ (plain http if no certs/)
```

Then open `https://<your-lan-ip>:8443/` on the phone and accept (or trust) the
certificate. `http://localhost:8443/` works without TLS on the same machine.

Pushing to `main` runs the tests and deploys the static site to GitHub Pages via
`.github/workflows/pages.yml` (enable Pages with source "GitHub Actions" in the
repository settings first).

`npm run smoke` drives the app headlessly in Chromium with a fake camera if
Playwright is installed; it is a developer convenience, not part of the app.

## How it works

```
camera frame (RGBA, 128×96) ──► extractNoise ──► raw noise bytes (4608 / frame)
                                                    │
                                                    ├─► estimateEntropy ─► creditBits
                                                    │
                                                    └─► EntropyPool.absorb  (SHA-256 chain)

EntropyPool.generate ─► SHA-256 counter mode over pool key ─► ratchet state
```

1. **Capture.** The live stream is drawn to a small off-screen canvas roughly 12
   times a second. Downsampling averages blocks of photosites, which is fine: we use
   the *temporal* noise, not individual pixels.
2. **Extract** (`extractNoise`). The lowest bit of every R, G and B value is XORed
   with the same bit of the previous frame. This cancels the static scene and leaves
   shot/read/thermal noise. The small overlay canvas shows exactly these bits.
3. **Estimate** (`estimateEntropy`, `creditBits`). Each frame is scored with the
   NIST SP 800-90B "most common value" min-entropy estimator, using the 99 % upper
   confidence bound on the most frequent byte. The result is discounted by 4× to
   account for spatial correlation the byte histogram cannot see (demosaicing,
   denoising, auto-exposure). Frames scoring under 1 bit/byte are credited nothing,
   which catches frozen frames and saturated images and surfaces a warning.
4. **Condition** (`EntropyPool`). Raw bytes are folded into a 256-bit state with
   domain-separated SHA-256. Output blocks are SHA-256 over the key and a counter,
   and the state is ratcheted after each output for forward secrecy.
5. **Seed gate.** Output is refused until ≥ 2,048 bits are credited across ≥ 24
   distinct frames. While the camera runs, every frame reseeds the pool.
6. **Uniform sampling** (`uniformInt`). Ranges, dice and coins use rejection
   sampling, so there is no modulo bias.

### Settings

- **Mix in OS randomness** (default on). The pool key is hashed together with 32
  bytes from `crypto.getRandomValues` at each output, so output is never weaker
  than the platform CSPRNG. Turn it off to see purely camera-derived output.
- **Spend mode.** Each output byte debits 8 credited bits and output is refused when
  the balance is low. Closer to a true RNG's information-theoretic spirit; the
  default DRBG mode treats the seeded pool as a computationally secure generator.
- **Low bits per channel.** 1 is the most conservative; 2–4 harvest more raw bytes
  per frame while the estimator decides how much to credit.

### What this is not

A hobby implementation, not a certified RNG. The entropy estimate is heuristic and
camera pipelines vary (some apply heavy denoising). Use the default OS-mixing setting
for anything that matters.

## Layout

```
index.html            app shell
styles.css            mobile-first styling
src/entropy.js        pure entropy core: extraction, estimation, SHA-256 pool, uniform sampling
src/camera.js         getUserMedia + sampling canvas
src/app.js            UI glue
test/                 node:test suite for src/entropy.js
scripts/serve.mjs     dependency-free static server (HTTPS when certs/ exists)
scripts/make-cert.sh  self-signed dev certificate
scripts/smoke.mjs     optional headless Chromium smoke test (fake camera)
sw.js                 network-first service worker for offline use
```
