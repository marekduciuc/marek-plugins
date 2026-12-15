'use strict';
// The console's local HTTP server: loopback only, token, Host and Origin checks, security headers.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { createOverview } = require('./console-overview.cjs');

const WEB_DIR = path.join(__dirname, '..', 'console');
const HEADERS = {
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'",
};
const SLUG = /^[a-z0-9][a-z0-9._-]*$/i; // same pattern as SLUG in bin/tdd-flow
const MAX_BODY = 64 * 1024;
const QUEUE_MOVES = ['top', 'up', 'down', 'bottom'];
const ID = /^Q-\d+$/;
const text = (res, status, body) => send(res, status, 'text/plain; charset=utf-8', body);
// Action name -> the CLI input built from the body, or an error text; only the listed fields reach the CLI.
const ACTIONS = {
  'answer-decision': (b) => {
    if (typeof b.slug !== 'string' || !SLUG.test(b.slug)) return 'invalid slug';
    if (typeof b.id !== 'string' || !ID.test(b.id)) return 'invalid id';
    if (typeof b.answer !== 'string' || !b.answer.trim()) return 'empty answer';
    if (b.where !== undefined && typeof b.where !== 'string') return 'invalid where';
    return { slug: b.slug, id: b.id, answer: b.answer, ...(b.where === undefined ? {} : { where: b.where }) };
  },
  approve: (b) => (typeof b.slug === 'string' && SLUG.test(b.slug) ? { slug: b.slug } : 'invalid slug'),
  queue: (b) => {
    if (Object.keys(b).some((k) => !['project', 'slug', 'action'].includes(k))) return 'unknown field';
    if (typeof b.slug !== 'string' || !SLUG.test(b.slug)) return 'invalid slug';
    if (!QUEUE_MOVES.includes(b.action)) return 'invalid action';
    return { action: b.action, slug: b.slug };
  },
  'issue-labels': (b) => {
    if (!Number.isInteger(b.number) || b.number < 1) return 'invalid number';
    const list = (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim()));
    if (!list(b.add) || !list(b.remove)) return 'invalid labels';
    const add = b.add || [];
    const remove = b.remove || [];
    if (!add.length && !remove.length) return 'nothing to change';
    return { number: b.number, add, remove };
  },
  merge: (b) => {
    if (b.confirm !== true) return 'confirm must be true';
    if (b.kind !== 'feature' && b.kind !== 'spec') return 'invalid kind';
    if (typeof b.slug !== 'string' || !SLUG.test(b.slug)) return 'invalid slug';
    return { slug: b.slug, kind: b.kind };
  },
};

/** Reads a JSON body of at most MAX_BODY bytes; resolves {body} or {status, message}. */
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let over = false;
    if (Number(req.headers['content-length']) > MAX_BODY) { over = true; req.resume(); }
    req.on('data', (d) => {
      if (over) return;
      size += d.length;
      if (size > MAX_BODY) { over = true; chunks.length = 0; resolve({ status: 413, message: 'body too large' }); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      if (over) return resolve({ status: 413, message: 'body too large' });
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
        return resolve({ body });
      } catch { return resolve({ status: 400, message: 'body is not a JSON object' }); }
    });
    req.on('error', () => resolve({ status: 400, message: 'unreadable body' }));
  });
}
const REFUSED = 'forbidden\n';
const FONTS = ['IBMPlexSans-Regular', 'IBMPlexSans-Medium', 'IBMPlexSans-SemiBold', 'IBMPlexMono-Medium'];
// The fixed list of served files: URL path -> [file under console/, content type, rewrite of the token].
const ASSETS = {
  '/': ['index.html', 'text/html; charset=utf-8', (t, k) => t.replace(/((?:src|href)=")(\/[^"?]+)"/g, `$1$2?token=${k}"`)],
  '/console.js': ['console.js', 'text/javascript; charset=utf-8'],
  '/render.js': ['render.js', 'text/javascript; charset=utf-8'],
  '/console.css': ['console.css', 'text/css; charset=utf-8', (t, k) => t.replace(/url\(fonts\/([^)]+\.woff2)\)/g, `url(/fonts/$1?token=${k})`)],
  ...Object.fromEntries(FONTS.map((f) => [`/fonts/${f}.woff2`, [`fonts/${f}.woff2`, 'font/woff2']])),
};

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
  const overview = createOverview({ registryFile: () => path.join(homeDir(), 'projects.json') });
  const server = http.createServer((req, res) => {
    const own = server.address().port;
    const url = new URL(req.url, 'http://127.0.0.1');
    const hostOk = [`127.0.0.1:${own}`, `localhost:${own}`].includes(req.headers.host);
    const origin = req.headers.origin;
    const originOk = req.method === 'GET' || origin === undefined || [`http://127.0.0.1:${own}`, `http://localhost:${own}`].includes(origin);
    const rawPath = req.url.split('?')[0]; // not normalised: dot segments never match the list
    const given = req.headers['x-console-token'] || url.searchParams.get('token');
    if (!hostOk || !originOk || !sameToken(given, token)) return send(res, 403, 'text/plain; charset=utf-8', REFUSED);
    if (req.method === 'GET' && url.pathname === '/api/ping') return send(res, 200, 'application/json; charset=utf-8', '{"ok":true}\n');
    if (req.method === 'GET' && url.pathname === '/api/overview') {
      return overview.read().then((body) => send(res, 200, 'application/json; charset=utf-8', JSON.stringify(body) + '\n'),
        (e) => send(res, 500, 'text/plain; charset=utf-8', `${e.message}\n`));
    }
    if (req.method === 'GET' && url.pathname === '/api/issues') {
      return overview.issues().then((body) => send(res, 200, 'application/json; charset=utf-8', JSON.stringify(body) + '\n'),
        (e) => send(res, 500, 'text/plain; charset=utf-8', `${e.message}\n`));
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      let last = '';
      const write = (text) => { if (!res.writableEnded && !res.destroyed) res.write(text); };
      const unsubscribe = overview.subscribe((body) => {
        const data = JSON.stringify(body);
        if (data === last) return;
        last = data;
        write(`event: overview\ndata: ${data}\n\n`);
      });
      const beat = setInterval(() => write(':\n\n'), Number(process.env.TDD_FLOW_CONSOLE_HEARTBEAT_MS) > 0 ? Number(process.env.TDD_FLOW_CONSOLE_HEARTBEAT_MS) : 20000);
      res.on('close', () => { clearInterval(beat); unsubscribe(); });
      return undefined;
    }
    if (req.method === 'GET' && url.pathname === '/api/timing') {
      return overview.timing().then((body) => send(res, 200, 'application/json; charset=utf-8', JSON.stringify(body) + '\n'),
        (e) => send(res, 500, 'text/plain; charset=utf-8', `${e.message}\n`));
    }
    const jobMatch = req.method === 'GET' && /^\/api\/job\/([^/]*)$/.exec(url.pathname);
    if (jobMatch) {
      const job = overview.job(jobMatch[1]);
      return job ? send(res, 200, 'application/json; charset=utf-8', JSON.stringify(job) + '\n') : send(res, 404, 'text/plain; charset=utf-8', 'not found\n');
    }
    const action = /^\/api\/action\/([^/]*)$/.exec(url.pathname);
    if (action) {
      const build = Object.hasOwn(ACTIONS, action[1]) ? ACTIONS[action[1]] : null;
      // A request refused before its body is read ends its connection, so unread body bytes never reach the next request.
      const refuse = (status, message) => { res.setHeader('Connection', 'close'); return text(res, status, message); };
      if (!build) return refuse(404, 'not found\n');
      if (req.method !== 'POST') return refuse(405, 'method not allowed\n');
      if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) return refuse(415, 'content type must be application/json\n');
      return readJson(req).then(async (got) => {
        if (!got.body) return text(res, got.status, `${got.message}\n`);
        if (typeof got.body.project !== 'string' || !got.body.project) return text(res, 400, 'missing project\n');
        const input = build(got.body);
        if (typeof input === 'string') return text(res, 400, `${input}\n`);
        const { status, body } = action[1] === 'issue-labels' ? await overview.issueLabels(got.body.project, input) : action[1] === 'merge'
          ? await (input.kind === 'spec' ? overview.action(got.body.project, 'merge-spec', { slug: input.slug }) : overview.startMerge(got.body.project, input.slug))
          : await overview.action(got.body.project, action[1] === 'queue' ? 'queue-order' : action[1], input);
        return typeof body === 'string' ? text(res, status, body) : send(res, status, 'application/json; charset=utf-8', JSON.stringify(body) + '\n');
      }).catch((e) => text(res, 500, `${e.message}\n`));
    }
    const detail = req.method === 'GET' && /^\/api\/p\/([^/]*)\/spec\/([^/]*)$/.exec(url.pathname);
    if (detail) {
      let slug;
      try { slug = decodeURIComponent(detail[2]); } catch { slug = ''; }
      if (!SLUG.test(slug)) return send(res, 400, 'text/plain; charset=utf-8', 'invalid slug\n');
      return overview.detail(detail[1], slug).then(({ status, body }) => (typeof body === 'string'
        ? send(res, status, 'text/plain; charset=utf-8', body)
        : send(res, status, 'application/json; charset=utf-8', JSON.stringify(body) + '\n')),
      (e) => send(res, 500, 'text/plain; charset=utf-8', `${e.message}\n`));
    }
    const asset = req.method === 'GET' && Object.hasOwn(ASSETS, rawPath) ? ASSETS[rawPath] : null;
    if (asset) {
      const [file, type, rewrite] = asset;
      return fs.readFile(path.join(WEB_DIR, file), (e, data) => {
        if (e) return send(res, 404, 'text/plain; charset=utf-8', 'not found\n');
        send(res, 200, type, rewrite ? rewrite(data.toString('utf8'), token) : data);
      });
    }
    return send(res, 404, 'text/plain; charset=utf-8', 'not found\n');
  });
  server.on('close', () => overview.close());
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

const homeDir = () => process.env.TDD_FLOW_HOME || path.join(os.homedir(), '.claude', 'tdd-flow');
const consoleFile = () => path.join(homeDir(), 'console.json');

function readRecord() {
  try { return JSON.parse(fs.readFileSync(consoleFile(), 'utf8')); } catch { return null; }
}

const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

/** True when the recorded console answers /api/ping with its token within 1 s. */
function pingLive(rec) {
  if (!rec || !Number.isInteger(rec.pid) || !Number.isInteger(rec.port) || typeof rec.token !== 'string' || !pidAlive(rec.pid)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: rec.port, path: '/api/ping', headers: { 'X-Console-Token': rec.token }, timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

function writeRecord(rec) {
  const file = consoleFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(rec) + '\n', { mode: 0o600 }); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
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
  const running = readRecord();
  if (await pingLive(running)) {
    const url = `http://127.0.0.1:${running.port}/?token=${running.token}`;
    process.stdout.write(`${url}\n`);
    if (open) openUrl(url);
    return 0;
  }
  let c;
  try { c = await startServer({ port }); } catch (e) { process.stderr.write(`tdd-flow console: cannot start the server: ${e.message}\n`); return 1; }
  try { writeRecord({ pid: process.pid, port: c.port, token: c.token, startedAt: new Date().toISOString() }); } catch (e) { process.stderr.write(`tdd-flow console: cannot write ${consoleFile()}: ${e.message}\n`); c.server.close(); return 1; }
  process.stdout.write(`${c.url}\n`);
  if (open) openUrl(c.url);
  return new Promise((resolve) => {
    const stop = () => {
      const rec = readRecord();
      if (rec && rec.pid === process.pid) fs.rmSync(consoleFile(), { force: true });
      c.server.close(); c.server.closeAllConnections();
      resolve(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

module.exports = { startServer, runConsole };
