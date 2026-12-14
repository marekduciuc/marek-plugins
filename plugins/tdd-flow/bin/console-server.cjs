'use strict';
// The console's local HTTP server: loopback only, token, Host and Origin checks, security headers.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');

const WEB_DIR = path.join(__dirname, '..', 'console');
const HEADERS = {
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'",
};
const REFUSED = 'forbidden\n';

const sameToken = (given, token) => {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

function send(res, status, type, body) {
  res.writeHead(status, { ...HEADERS, 'Content-Type': type });
  res.end(body);
}

/** Starts the server on 127.0.0.1; resolves {server, port, token, url}. */
function startServer({ port = 0 } = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    const own = server.address().port;
    const url = new URL(req.url, 'http://127.0.0.1');
    const hostOk = [`127.0.0.1:${own}`, `localhost:${own}`].includes(req.headers.host);
    const origin = req.headers.origin;
    const originOk = req.method === 'GET' || origin === undefined || [`http://127.0.0.1:${own}`, `http://localhost:${own}`].includes(origin);
    const given = req.headers['x-console-token'] || url.searchParams.get('token');
    if (!hostOk || !originOk || !sameToken(given, token)) return send(res, 403, 'text/plain; charset=utf-8', REFUSED);
    if (req.method === 'GET' && url.pathname === '/') {
      return fs.readFile(path.join(WEB_DIR, 'index.html'), (e, html) => (e ? send(res, 404, 'text/plain; charset=utf-8', 'not found\n') : send(res, 200, 'text/html; charset=utf-8', html)));
    }
    return send(res, 404, 'text/plain; charset=utf-8', 'not found\n');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const p = server.address().port;
      resolve({ server, port: p, token, url: `http://127.0.0.1:${p}/?token=${token}` });
    });
  });
}

/** Opens the URL in the default browser; a failing opener is ignored. */
function openUrl(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try { execFile(cmd, args, () => {}); } catch { /* the printed line stays */ }
}

/** `tdd-flow console [--no-open] [--port n]`: serves until SIGINT/SIGTERM. */
async function runConsole(args) {
  const usage = 'usage: tdd-flow console [--no-open] [--port <n>]\n';
  let port = 0;
  let open = true;
  for (let k = 0; k < args.length; k++) {
    if (args[k] === '--no-open') open = false;
    else if (args[k] === '--port') {
      port = Number(args[++k]);
      if (!(Number.isInteger(port) && port >= 0 && port < 65536)) { process.stderr.write(usage); return 2; }
    } else { process.stderr.write(usage); return 2; }
  }
  let c;
  try { c = await startServer({ port }); } catch (e) { process.stderr.write(`tdd-flow console: cannot start the server: ${e.message}\n`); return 1; }
  process.stdout.write(`${c.url}\n`);
  if (open) openUrl(c.url);
  return new Promise((resolve) => {
    const stop = () => { c.server.close(); c.server.closeAllConnections(); resolve(0); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

module.exports = { startServer, runConsole };
