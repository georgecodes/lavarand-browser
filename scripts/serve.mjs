// Minimal static dev server. No dependencies.
//
// getUserMedia only works in a secure context, so a phone on your LAN needs
// HTTPS. Run scripts/make-cert.sh once to create certs/key.pem + certs/cert.pem;
// if they exist this server speaks HTTPS, otherwise plain HTTP (fine for
// http://localhost on the same machine).
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 8443);
const host = process.env.HOST || '0.0.0.0';

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(root, rel));
  if (!file.startsWith(root + path.sep) && file !== root) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': types[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
      // Lock the page down: no remote resources at all.
      'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self'",
      'permissions-policy': 'camera=(self)',
      'x-content-type-options': 'nosniff',
    });
    fs.createReadStream(file).pipe(res);
  });
}

const keyPath = path.join(root, 'certs', 'key.pem');
const certPath = path.join(root, 'certs', 'cert.pem');
const tls = fs.existsSync(keyPath) && fs.existsSync(certPath);

const server = tls
  ? https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, handler)
  : http.createServer(handler);

server.listen(port, host, () => {
  const scheme = tls ? 'https' : 'http';
  console.log(`lavarand-browser serving ${root}`);
  console.log(`  ${scheme}://localhost:${port}/`);
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === 'IPv4' && !i.internal) console.log(`  ${scheme}://${i.address}:${port}/`);
    }
  }
  if (!tls) console.log('No certs/ found: serving plain HTTP. Phones need HTTPS for camera access; run scripts/make-cert.sh.');
});
