// Headless smoke test: start the dev server, open the app in Chromium with a
// fake camera, click Start, and confirm the entropy pool fills and a number
// is generated. Needs Playwright with Chromium available (not a dependency of
// the app itself): `npx playwright install chromium` if you don't have it.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Chromium's built-in fake camera renders a clean synthetic pattern with no
// sensor noise, which the app (correctly) refuses to credit. Feed it a short
// uncompressed Y4M clip of random noise instead so the pipeline has something
// to chew on.
function writeNoiseY4m(file, w = 320, h = 240, frames = 30) {
  const parts = [Buffer.from(`YUV4MPEG2 W${w} H${h} F30:1 Ip A1:1 C420jpeg\n`)];
  const frameBytes = w * h + 2 * ((w / 2) * (h / 2));
  for (let i = 0; i < frames; i++) parts.push(Buffer.from('FRAME\n'), crypto.randomBytes(frameBytes));
  fs.writeFileSync(file, Buffer.concat(parts));
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lavarand-smoke-'));
const clip = path.join(tmp, 'noise.y4m');
writeNoiseY4m(clip);

const port = 8765;
const server = spawn(process.execPath, ['scripts/serve.mjs'], {
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
  stdio: 'inherit',
});
try {
  await sleep(500);
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${clip}`,
    ],
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.click('#start');
  await page.waitForSelector('#generate:not([disabled])', { timeout: 20000 });
  const stats = await page.evaluate(() =>
    Object.fromEntries([...document.querySelectorAll('.stats div')].map((d) => [d.querySelector('dt').textContent, d.querySelector('dd').textContent])),
  );
  console.log('stats:', stats);
  await page.click('#generate');
  const output = await page.textContent('#output');
  console.log('output:', output.trim());
  if (!/^[0-9a-f]{64}$/.test(output.trim())) errors.push(`unexpected output ${output}`);
  await page.screenshot({ path: 'smoke-app.png' });
  await browser.close();
  if (errors.length) {
    console.error('page errors:', errors);
    process.exitCode = 1;
  } else {
    console.log('smoke OK');
  }
} finally {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
