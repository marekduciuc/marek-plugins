'use strict';
// Console overview: reads every registered project through child processes of the CLI (cwd = its main checkout).
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { projectId, overviewRows, overviewAll } = require('./console.cjs');

const DEFAULT_GH_REFRESH_MS = 60000;
const firstLine = (text) => String(text || '').split('\n')[0].trim();

const ghRefreshMs = () => {
  const n = Number(process.env.TDD_FLOW_CONSOLE_GH_REFRESH_MS);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_GH_REFRESH_MS;
};

const exec = (file, args, options, input) => new Promise((resolve) => {
  const child = execFile(file, args, { encoding: 'utf8', timeout: 120000, ...options }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  if (input !== undefined) child.stdin.end(input);
});

/** Runs `tdd-flow <command>` with JSON on stdin in cwd; resolves {ok, result} or {ok: false, error: <first line>}. */
async function callCli(cwd, command, input) {
  const cli = process.env.TDD_FLOW_CONSOLE_CLI || path.join(__dirname, 'tdd-flow');
  const { error, stdout, stderr } = await exec(process.execPath, [cli, command], { cwd }, JSON.stringify(input));
  let answer = null;
  try { answer = JSON.parse(stdout); } catch { /* not JSON */ }
  if (answer && answer.ok) return { ok: true, result: answer.result };
  return { ok: false, error: firstLine((answer && answer.error) || stderr || (error && error.message)) || `${command} failed` };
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
async function readPipeline(main) {
  const pip = await callCli(main, 'pipeline', {});
  if (!pip.ok) return { pipeline: null, checks: {}, pipelineError: pip.error };
  const prs = pip.result.openPrs.map((x) => x.prNumber);
  const raw = prs.length ? await callCli(main, 'console-read', { view: 'checks', prs }) : { ok: true, result: {} };
  if (!raw.ok) return { pipeline: null, checks: {}, pipelineError: raw.error };
  return { pipeline: pip.result, checks: Object.fromEntries(pip.result.openPrs.map((x) => [x.slug, raw.result[x.prNumber]])), pipelineError: '' };
}

/** Overview state: `read()` answers {projects, waiting, jobs, registryError}. registryFile is a function returning projects.json. */
function createOverview({ registryFile }) {
  let entries = [];
  const ghCache = new Map(); // main -> {at, value}

  const ghFor = async (main) => {
    const cached = ghCache.get(main);
    if (cached && Date.now() - cached.at < ghRefreshMs()) return cached.value;
    const value = await readPipeline(main);
    ghCache.set(main, { at: Date.now(), value });
    return value;
  };

  const readProject = async ({ main, name, reason }) => {
    const base = { id: projectId(main), name, path: main, available: false, reason, rows: [], queue: [], pipelineError: '' };
    if (reason) return base;
    const status = await callCli(main, 'status', {});
    if (!status.ok) return { ...base, reason: status.error };
    const { pipeline, checks, pipelineError } = await ghFor(main);
    return { ...base, available: true, rows: overviewRows(status.result.rows, pipeline, checks), queue: pipeline ? pipeline.queue : [], pipelineError };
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

  return {
    async read() {
      const registryError = loadRegistry();
      const projects = await Promise.all((await resolveEntries(entries)).map(readProject));
      return { ...overviewAll(projects), jobs: [], registryError };
    },
  };
}

module.exports = { createOverview };
