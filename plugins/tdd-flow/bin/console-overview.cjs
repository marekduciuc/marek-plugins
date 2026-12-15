'use strict';
// Console overview: reads every registered project through child processes of the CLI (cwd = its main checkout).
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { projectId, timing, timingTotal, overviewRows, overviewAll } = require('./console.cjs');

const DEFAULT_GH_REFRESH_MS = 60000;
const firstLine = (text) => String(text || '').split('\n')[0].trim();

/** A millisecond knob from the environment; the default when unset or not a non-negative number. */
const envMs = (name, fallback) => {
  const n = process.env[name] === undefined || process.env[name] === '' ? NaN : Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const ghRefreshMs = () => envMs('TDD_FLOW_CONSOLE_GH_REFRESH_MS', DEFAULT_GH_REFRESH_MS);

const MAX_READS = 4;
const MAX_GH_READS = 2;
const COALESCE_MS = 250;
// Read calls wait here in order; at most MAX_READS run at once, at most MAX_GH_READS of them gh-reading.
const waiting = [];
let running = 0;
let ghRunning = 0;
const STOPPED = { ok: false, error: 'stopped' };

function pump() {
  for (let k = 0; k < waiting.length;) {
    const item = waiting[k];
    if (item.ctx && item.ctx.stopped) { waiting.splice(k, 1); item.resolve(STOPPED); continue; }
    if (running >= MAX_READS || (item.gh && ghRunning >= MAX_GH_READS)) { k++; continue; }
    waiting.splice(k, 1);
    running++;
    if (item.gh) ghRunning++;
    item.fn().then(item.resolve, (e) => item.resolve({ ok: false, error: firstLine(e.message) })).finally(() => {
      running--;
      if (item.gh) ghRunning--;
      pump();
    });
  }
}
const schedule = (gh, ctx, fn) => new Promise((resolve) => { waiting.push({ gh, ctx, fn, resolve }); pump(); });

const exec = (file, args, options, input, ctx) => new Promise((resolve) => {
  const child = execFile(file, args, { encoding: 'utf8', timeout: envMs('TDD_FLOW_CONSOLE_ACTION_TIMEOUT_MS', 120000), killSignal: 'SIGKILL', ...options }, (error, stdout, stderr) => {
    if (ctx) ctx.children.delete(child);
    resolve({ error, stdout, stderr });
  });
  if (ctx) ctx.children.add(child);
  if (input !== undefined) child.stdin.end(input);
});

/** Runs `tdd-flow <command>` with JSON on stdin in cwd; resolves {ok, result} or {ok: false, error: <first line>}. */
function callCli(cwd, command, input, ctx) {
  const gh = command === 'pipeline' || command === 'issues' || (command === 'console-read' && input.view === 'checks');
  return schedule(gh, ctx, () => runCli(cwd, command, input, ctx));
}

async function runCli(cwd, command, input, ctx, options = {}) {
  const cli = process.env.TDD_FLOW_CONSOLE_CLI || path.join(__dirname, 'tdd-flow');
  const { error, stdout, stderr } = await exec(process.execPath, [cli, command], { cwd, ...options }, JSON.stringify(input), ctx);
  let answer = null;
  try { answer = JSON.parse(stdout); } catch { /* not JSON */ }
  if (answer && answer.ok) return { ok: true, result: answer.result };
  const timedOut = Boolean(error && error.killed);
  return { ok: false, timedOut, error: timedOut ? 'timeout' : firstLine((answer && answer.error) || stderr || (error && error.message)) || `${command} failed` };
}

/** The main checkout of the repo at dir, or null when dir is not inside a git repository. */
async function mainCheckoutOf(dir) {
  const { error, stdout } = await exec('git', ['rev-parse', '--git-common-dir'], { cwd: dir });
  if (error || !stdout.trim()) return null;
  return fs.realpathSync(path.dirname(path.resolve(dir, stdout.trim())));
}

/** Registry entries as unique projects: [{main, name, reason}], reason set when the path is not readable as a repo. */
async function resolveEntries(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    const abs = path.resolve(String(entry.path));
    const name = entry.name || path.basename(abs);
    let main = abs;
    let reason = '';
    if (!fs.existsSync(abs)) reason = 'path missing';
    else {
      const found = await mainCheckoutOf(abs);
      if (found) main = found;
      else reason = 'not a git repository';
    }
    if (seen.has(main)) continue;
    seen.add(main);
    out.push({ main, name: main === abs ? name : path.basename(main), reason });
  }
  return out;
}

/** Pipeline and the checks of its open PRs; {pipeline: null, pipelineError} when gh or the pipeline call fails. */
async function readPipeline(main, ctx) {
  const pip = await callCli(main, 'pipeline', {}, ctx);
  if (!pip.ok) return { pipeline: null, checks: {}, pipelineError: pip.error };
  const prs = pip.result.openPrs.map((x) => x.prNumber);
  const raw = prs.length ? await callCli(main, 'console-read', { view: 'checks', prs }, ctx) : { ok: true, result: {} };
  if (!raw.ok) return { pipeline: null, checks: {}, pipelineError: raw.error };
  return { pipeline: pip.result, checks: Object.fromEntries(pip.result.openPrs.map((x) => [x.slug, raw.result[x.prNumber]])), pipelineError: '' };
}

/** Overview state: `read()` answers {projects, waiting, jobs, registryError}. registryFile is a function returning projects.json. */
function createOverview({ registryFile }) {
  let entries = [];
  const ghCache = new Map(); // main -> {at, value}
  const issuesCache = new Map(); // main -> {at, value, promise}; read lazily, dropped only by an issue-labels change

  const issuesFor = (main) => {
    const cached = issuesCache.get(main);
    if (cached && cached.promise) return cached.promise;
    if (cached && Date.now() - cached.at < ghRefreshMs()) return Promise.resolve(cached.value);
    const entry = { at: 0, value: null, promise: null };
    entry.promise = callCli(main, 'issues', {}).then((r) => {
      const value = r.ok ? { issues: r.result.issues, labels: r.result.labels } : { reason: r.error };
      if (issuesCache.get(main) === entry) { entry.value = value; entry.at = Date.now(); entry.promise = null; }
      return value;
    });
    issuesCache.set(main, entry);
    return entry.promise;
  };

  const ghFor = (main, ctx) => {
    const cached = ghCache.get(main);
    if (cached && cached.promise) return cached.promise;
    if (cached && Date.now() - cached.at < ghRefreshMs()) return Promise.resolve(cached.value);
    const entry = { at: 0, value: null, promise: null };
    entry.promise = readPipeline(main, ctx).then((value) => {
      if (ctx && ctx.stopped) ghCache.delete(main);
      else { entry.value = value; entry.at = Date.now(); entry.promise = null; }
      return value;
    });
    ghCache.set(main, entry);
    return entry.promise;
  };

  const readProject = async ({ main, name, reason }, ctx) => {
    const base = { id: projectId(main), name, path: main, available: false, reason, rows: [], queue: [], pipelineError: '' };
    if (reason) return base;
    const status = await callCli(main, 'status', {}, ctx);
    if (!status.ok) return { ...base, reason: status.error };
    const { pipeline, checks, pipelineError } = fs.existsSync(path.join(main, '.tdd-flow')) ? await ghFor(main, ctx) : { pipeline: null, checks: {}, pipelineError: '' };
    return { ...base, available: true, rows: overviewRows(status.result.rows, pipeline, checks), queue: pipeline ? pipeline.queue : [], pipelineError };
  };

  // One overview computation per project at a time; a request meanwhile makes it run once more.
  const inflight = new Map(); // main -> {promise, dirty}
  const readProjectOnce = (entry, ctx) => {
    const cur = inflight.get(entry.main);
    if (cur && !(cur.ctx && cur.ctx.stopped)) { cur.dirty = true; return cur.promise; }
    const rec = { dirty: false, promise: null, ctx };
    rec.promise = (async () => {
      try {
        let part;
        do { rec.dirty = false; part = await readProject(entry, ctx); } while (rec.dirty && !(ctx && ctx.stopped));
        return part;
      } finally { if (inflight.get(entry.main) === rec) inflight.delete(entry.main); }
    })();
    inflight.set(entry.main, rec);
    return rec.promise;
  };

  const loadRegistry = () => {
    let raw;
    try { raw = fs.readFileSync(registryFile(), 'utf8'); } catch (e) { return e.code === 'ENOENT' ? '' : firstLine(e.message); }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.projects)) return 'projects.json has no "projects" list';
      entries = parsed.projects;
      return '';
    } catch (e) { return firstLine(`projects.json is not valid JSON: ${e.message}`); }
  };

  const resolved = async () => {
    loadRegistry();
    return (await resolveEntries(entries)).map((p) => ({ ...p, id: projectId(p.main) }));
  };


  // ---- live push: watchers, poll and gh timers while at least one listener is subscribed ----
  const listeners = new Set();
  let live = null; // {ctx, timers, watchers: Map main -> [fs.FSWatcher], parts: Map, order, registryWatcher, pending, registryDirty, debounce, lastBody}

  const closeWatchers = (list) => { for (const w of list) { try { w.close(); } catch { /* already closed */ } } };

  const watchOne = (dir, onChange, options = {}) => {
    try {
      const w = fs.watch(dir, options, onChange);
      w.on('error', () => { try { w.close(); } catch { /* ignore */ } });
      return w;
    } catch { return null; } // missing folder: the poll covers it
  };

  const liveBody = () => ({ ...overviewAll(live.order.map((p) => live.parts.get(p.main)).filter(Boolean)), jobs: jobList(), registryError: live.registryError });

  const liveEmit = () => {
    if (!live || live.ctx.stopped) return;
    live.lastBody = liveBody();
    for (const listener of [...listeners]) listener(live.lastBody);
  };

  const projectDirs = (main) => {
    const git = path.join(main, '.git', 'tdd-flow');
    const dirs = ['runs', 'waiting', 'analysis'].map((d) => [path.join(git, d), {}]);
    const wts = path.join(main, '.claude', 'worktrees');
    try { for (const w of fs.readdirSync(wts)) dirs.push([path.join(wts, w, '.tdd-flow', 'features'), { recursive: true }]); } catch { /* no worktrees */ }
    return dirs;
  };

  const liveRead = async (mains) => {
    const ctx = live.ctx;
    await Promise.all(live.order.filter((p) => mains.includes(p.main)).map(async (p) => {
      const part = await readProjectOnce(p, ctx);
      if (!ctx.stopped) live.parts.set(p.main, part);
    }));
  };

  const touch = (main) => {
    if (!live || live.ctx.stopped) return;
    if (main) live.pending.add(main); else live.registryDirty = true;
    if (live.debounce) return;
    live.debounce = setTimeout(async () => {
      const l = live;
      if (!l) return;
      l.debounce = null;
      const mains = [...l.pending];
      l.pending.clear();
      const registryDirty = l.registryDirty;
      l.registryDirty = false;
      if (registryDirty) await liveSync();
      if (l.ctx.stopped) return;
      await liveRead(registryDirty ? l.order.filter((p) => !l.parts.has(p.main) || mains.includes(p.main)).map((p) => p.main) : mains);
      liveEmit();
    }, COALESCE_MS);
  };

  const liveSync = async () => {
    const l = live;
    l.registryError = loadRegistry();
    const list = (await resolveEntries(entries)).map((p) => ({ ...p, id: projectId(p.main) }));
    if (l.ctx.stopped) return;
    const mains = new Set(list.map((p) => p.main));
    for (const [main, ws] of [...l.watchers]) {
      if (mains.has(main)) continue;
      closeWatchers(ws);
      l.watchers.delete(main);
      l.parts.delete(main);
    }
    for (const p of list) {
      if (l.watchers.has(p.main)) continue;
      l.watchers.set(p.main, projectDirs(p.main).map(([dir, options]) => watchOne(dir, () => touch(p.main), options)).filter(Boolean));
    }
    l.order = list;
  };

  const liveAll = async () => {
    await liveSync();
    if (live.ctx.stopped) return;
    await liveRead(live.order.map((p) => p.main));
  };

  const liveStart = () => {
    const ctx = { stopped: false, children: new Set() };
    live = { ctx, watchers: new Map(), parts: new Map(), order: [], registryError: '', pending: new Set(), registryDirty: false, debounce: null, lastBody: null, timers: [], registryWatcher: null };
    const l = live;
    const regFile = registryFile();
    l.registryWatcher = watchOne(path.dirname(regFile), (_type, name) => { if (!name || name === path.basename(regFile)) touch(null); });
    let polling = false;
    const cycle = async (beforeRead) => {
      if (polling) return;
      polling = true;
      try {
        if (beforeRead) beforeRead();
        await liveAll();
        liveEmit();
      } finally { polling = false; }
    };
    l.timers.push(setInterval(() => cycle(), envMs('TDD_FLOW_CONSOLE_POLL_MS', 10000) || 10000));
    l.timers.push(setInterval(() => cycle(() => { for (const [main, c] of ghCache) if (!c.promise) ghCache.delete(main); }), ghRefreshMs() || DEFAULT_GH_REFRESH_MS));
    cycle();
  };

  const liveStop = () => {
    const l = live;
    if (!l) return;
    live = null;
    l.ctx.stopped = true;
    for (const child of l.ctx.children) child.kill('SIGKILL');
    for (const t of l.timers) clearInterval(t);
    if (l.debounce) clearTimeout(l.debounce);
    if (l.registryWatcher) closeWatchers([l.registryWatcher]);
    for (const ws of l.watchers.values()) closeWatchers(ws);
    pump();
  };

  // One action per project and slug at a time; a second one is refused while the first runs.
  const runningActions = new Set(); // "main\0slug"
  const jobs = new Map(); // id -> job {id, project, slug, kind, state, result, error}
  let jobSeq = 0;
  const jobList = () => [...jobs.values()].map((j) => ({ ...j }));

  // The pane's mapping of one merge-pr answer: 'again' repeats, merged is done, anything else is an error.
  const MERGE_INPUT = (slug) => ({ slug, approvedByPerson: true, callSeconds: 120 });
  const runMergeJob = async (job, main) => {
    const ctx = { stopped: false, children: new Set() };
    const timer = setTimeout(() => {
      ctx.stopped = true;
      job.state = 'timeout';
      for (const child of ctx.children) child.kill('SIGKILL');
    }, envMs('TDD_FLOW_CONSOLE_MERGE_TIMEOUT_MS', 1800000));
    try {
      while (!ctx.stopped) {
        const r = await runCli(main, 'merge-pr', MERGE_INPUT(job.slug), ctx, { timeout: 0 }); // only the job deadline limits a merge call
        if (ctx.stopped) break;
        if (!r.ok) { job.state = 'error'; job.error = r.error; break; }
        if (r.result.again) continue;
        if (r.result.merged === true) { job.state = 'done'; job.result = r.result; break; }
        job.state = 'error';
        job.error = `${r.result.step} - ${firstLine(r.result.reason)}`;
        break;
      }
    } finally {
      clearTimeout(timer);
      runningActions.delete(`${main}\0${job.slug}`);
      ghCache.delete(main);
      touch(main);
    }
  };

  return {
    /** Runs a CLI action of one registered project in its main checkout: {status, body}; 404 for an unknown project, 409 for a CLI error, 504 after the action timeout. A finished action drops that project's gh cache and has it read again. */
    async action(id, command, input) {
      const project = (await resolved()).find((p) => p.id === id && !p.reason);
      if (!project) return { status: 404, body: 'not found\n' };
      const key = `${project.main}\0${input.slug}`;
      if (runningActions.has(key)) return { status: 409, body: 'action in progress\n' };
      runningActions.add(key);
      let r;
      try { r = await runCli(project.main, command, input, null); } finally { runningActions.delete(key); }
      ghCache.delete(project.main);
      touch(project.main);
      if (r.ok) return { status: 200, body: r.result };
      return { status: r.timedOut ? 504 : 409, body: `${r.error}\n` };
    },
    /** Issues and labels of every project: {projects: [{id, name, issues, labels} | {id, name, reason}]}, cached per project for the gh refresh time. */
    async issues() {
      const projects = await Promise.all((await resolved()).map(async (p) => {
        if (p.reason) return { id: p.id, name: p.name, reason: p.reason };
        return { id: p.id, name: p.name, ...(await issuesFor(p.main)) };
      }));
      return { projects };
    },
    /** Changes the labels of one issue: {status, body}; 404 for an unknown project, 409 for a CLI error or while the issue is being changed. Drops only the issues cache. */
    async issueLabels(id, input) {
      const project = (await resolved()).find((p) => p.id === id && !p.reason);
      if (!project) return { status: 404, body: 'not found\n' };
      const key = `${project.main}\0issue#${input.number}`;
      if (runningActions.has(key)) return { status: 409, body: 'action in progress\n' };
      runningActions.add(key);
      let r;
      try { r = await runCli(project.main, 'issue-labels', input, null); } finally { runningActions.delete(key); }
      issuesCache.delete(project.main);
      if (r.ok) return { status: 200, body: r.result };
      return { status: r.timedOut ? 504 : 409, body: `${r.error}\n` };
    },
    /** Starts the merge-pr job of a feature PR in the background: {status, body: {job}}; 404 for an unknown project, 409 while another action of the slug runs. */
    async startMerge(id, slug) {
      const project = (await resolved()).find((p) => p.id === id && !p.reason);
      if (!project) return { status: 404, body: 'not found\n' };
      const key = `${project.main}\0${slug}`;
      if (runningActions.has(key)) return { status: 409, body: 'action in progress\n' };
      runningActions.add(key);
      const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, project: id, slug, kind: 'feature', state: 'running', result: null, error: '' };
      jobs.set(job.id, job);
      runMergeJob(job, project.main);
      return { status: 202, body: { job } };
    },
    job: (id) => jobs.get(id) || null,
    /** Calls listener(body) with the current overview and after each change of it; returns the unsubscribe function. The first listener starts the watchers and timers, the last one's unsubscribe stops them. */
    subscribe(listener) {
      listeners.add(listener);
      if (!live) liveStart();
      else if (live.lastBody) listener(live.lastBody);
      return () => { listeners.delete(listener); if (!listeners.size) liveStop(); };
    },
    close() { listeners.clear(); liveStop(); },
    /** Spec detail of one registered project: {status, body}; 404 for an unknown id or a missing spec, 500 for other failures. */
    async detail(id, slug) {
      const project = (await resolved()).find((p) => p.id === id && !p.reason);
      if (!project) return { status: 404, body: 'not found\n' };
      const r = await callCli(project.main, 'console-read', { view: 'spec', slug });
      if (!r.ok) return { status: /^no spec/.test(r.error) ? 404 : 500, body: `${r.error}\n` };
      return { status: 200, body: { ...r.result, project: id, projectName: project.name } };
    },
    /** Timing of every available project and in total; unavailable projects are listed with their reason. */
    async timing() {
      const now = Date.now();
      const projects = await Promise.all((await resolved()).map(async (p) => {
        if (p.reason) return { id: p.id, name: p.name, reason: p.reason };
        const r = await callCli(p.main, 'console-read', { view: 'timing' });
        return r.ok ? { id: p.id, name: p.name, timing: timing(r.result, now) } : { id: p.id, name: p.name, reason: r.error };
      }));
      return { projects, total: timingTotal(projects.filter((p) => p.timing)) };
    },
    async read() {
      const registryError = loadRegistry();
      const jobsNow = jobList(); // the jobs as the request found them, however long the project reads take
      const projects = await Promise.all((await resolveEntries(entries)).map((e) => readProjectOnce(e)));
      return { ...overviewAll(projects), jobs: jobsNow, registryError };
    },
  };
}

module.exports = { createOverview };
