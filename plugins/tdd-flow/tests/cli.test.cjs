'use strict';
// Tests for bin/tdd-flow. Run from the repo root: node --test plugins/tdd-flow/tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'tdd-flow');
const { parseSpec, parseTasks, parseTaskTable, compact, kebab, onMergeSummary, setSpecStatus, shapeOf, hashOf, specTitle } = require(CLI);
const { checkPlan, childTitle, childCode, childBody, childrenTable, roadmapBody, roadmapAppend } = require(CLI);
const { specPaths, serialGroups, readStack, readPermit } = require(CLI);

const SPEC = `- Source: https://github.com/o/r/issues/12
- Slug: 12-csv
- Status: approved

## Acceptance criteria

### AC-1 Export returns header
- **Given** an empty report
- **When** exported
- **Then** only the header row is returned

### AC-2 Compose file valid
- **Given** the repo
- **When** compose config is checked
- **Then** it is valid
- **Verify:** \`docker compose config -q\`
- **Verify (manual):** the db container starts

## Edge cases and error handling

- EC-1 Unicode names → kept as UTF-8

## Task breakdown

| ID  | Task | Kind | ACs | Notes |
|-----|------|------|-----|-------|
| T-1 | Compose | setup | AC-2 | |
| T-2 | Export | tdd | AC-1, EC-1 | |
`;
const TASKS = '- [ ] T-1 Docker compose (AC-2) [setup]\n- [ ] T-2 Export header (AC-1, EC-1)\n- [ ] T-20 Later (AC-1)\n';

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.tdd-flow/\n');
  g('add', '.gitignore');
  g('commit', '-qm', 'init');
  const f = path.join(dir, '.tdd-flow/features/12-csv');
  fs.mkdirSync(f, { recursive: true });
  fs.writeFileSync(path.join(f, 'spec.md'), SPEC);
  fs.writeFileSync(path.join(f, 'tasks.md'), TASKS);
  fs.writeFileSync(path.join(dir, '.tdd-flow/stack.md'), 'test command (all): `node -e 0`\ntest command (single file / filter): `node --test <file>`\ndefault branch: main\n');
  fs.writeFileSync(path.join(dir, '.tdd-flow/state.json'), '{"feature":"12-csv","phase":"IDLE","task":"T-1"}\n');
  return { dir, g, read: (p) => fs.readFileSync(path.join(dir, p), 'utf8'), write: (p, s) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), s); } };
}

/** A PATH directory with a no-op `caffeinate`, so an e2e job never starts the host's (which would wake the display). */
const NOOP_CAFFEINATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-noop-caff-'));
fs.writeFileSync(path.join(NOOP_CAFFEINATE_DIR, 'caffeinate'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

function run(dir, cmd, input, env) {
  const base = { ...process.env, PATH: `${NOOP_CAFFEINATE_DIR}${path.delimiter}${process.env.PATH}` };
  const r = spawnSync(process.execPath, [CLI, cmd], { cwd: dir, input: JSON.stringify(input || {}), encoding: 'utf8', env: { ...base, ...env } });
  return JSON.parse(r.stdout.trim());
}

/** A repo whose .tdd-flow/ is committed on main (state.json stays ignored), as the autopilot requires. */
function trackedRepo() {
  const r = repo();
  r.write('.gitignore', '.tdd-flow/state.json\n');
  r.g('add', '.gitignore', '.tdd-flow');
  r.g('commit', '-qm', 'specs');
  return r;
}

/** Fake `claude` CLI printing the given `claude agents --json --all` sessions. */
function fakeClaude(sessions) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-claude-')), 'claude');
  fs.writeFileSync(f, `#!/bin/sh\necho '${JSON.stringify(sessions)}'\n`, { mode: 0o755 });
  return { TDD_FLOW_CLAUDE_BIN: f };
}

/** Fake `claude` CLI whose every call fails (`claude agents` unavailable). */
function failingClaude() {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-claude-')), 'claude');
  fs.writeFileSync(f, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return { TDD_FLOW_CLAUDE_BIN: f };
}

/** Path of a slug's run file in the repo's shared git dir. */
const runFilePath = (dir, slug) => path.join(path.resolve(dir, execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir']).toString().trim()), 'tdd-flow', 'runs', `${slug}.json`);
const runFile = (dir, slug) => JSON.parse(fs.readFileSync(runFilePath(dir, slug), 'utf8'));
/** Moves a run's report time `minutes` into the past. */
const age = (dir, slug, minutes) => fs.writeFileSync(runFilePath(dir, slug), JSON.stringify({ ...runFile(dir, slug), at: new Date(Date.now() - minutes * 60000).toISOString() }) + '\n');

test('parseSpec reads status, criteria text, verify lines and edge cases', () => {
  const s = parseSpec(SPEC);
  assert.strictEqual(s.status, 'approved');
  assert.strictEqual(s.text(s.crit['AC-1']), 'Export returns header: Given an empty report When exported Then only the header row is returned');
  assert.deepStrictEqual(s.crit['AC-2'].verify, [
    { command: 'docker compose config -q', manual: false },
    { command: 'the db container starts', manual: true },
  ]);
  assert.strictEqual(s.text(s.crit['EC-1']), 'Unicode names → kept as UTF-8');
});

test('parseTasks keeps T-2 and T-20 apart and reads [setup]', () => {
  const t = parseTasks(TASKS);
  assert.deepStrictEqual(t.map((x) => [x.id, x.title, x.kind, x.refs.join(',')]), [
    ['T-1', 'Docker compose', 'setup', 'AC-2'], ['T-2', 'Export header', 'tdd', 'AC-1,EC-1'], ['T-20', 'Later', 'tdd', 'AC-1'],
  ]);
  assert.deepStrictEqual(parseTaskTable(SPEC)['T-1'], { kind: 'setup', refs: ['AC-2'] });
});

test('plan returns tasks with behaviours and a passing baseline', () => {
  const { dir } = repo();
  const r = run(dir, 'plan', {});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.result.approved, true);
  assert.strictEqual(r.result.baselinePass, true);
  assert.deepStrictEqual(r.result.tasks[0].verify.map((v) => v.manual), [false, true]);
  assert.deepStrictEqual(r.result.tasks[1].behaviours.map((b) => b.ref), ['AC-1', 'EC-1']);
});

test('plan reports fallback for an unknown criterion', () => {
  const { dir, write } = repo();
  write('.tdd-flow/features/12-csv/tasks.md', '- [ ] T-1 thing (AC-9)\n');
  const r = run(dir, 'plan', {});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.fallback, true);
  assert.match(r.error, /AC-9 not found/);
});

test('commit ticks only the task line, writes state, stages only listed files', () => {
  const { dir, g, read, write } = repo();
  g('switch', '-q', '-c', 'feature/12-csv');
  write('a.js', 'x\n');
  write('other.txt', 'not listed\n');
  const r = run(dir, 'commit', {
    message: 'feat(12-csv): T-2 Export header', files: ['a.js', '.tdd-flow/features/12-csv/tasks.md', 'missing.js'],
    tick: { file: '.tdd-flow/features/12-csv/tasks.md', task: 'T-2' }, state: { feature: '12-csv', phase: 'IDLE', task: 'T-20' },
  });
  assert.strictEqual(r.result.committed, true);
  assert.strictEqual(r.result.ticked, true);
  assert.deepStrictEqual(r.result.unexpected, ['other.txt']);
  assert.match(read('.tdd-flow/features/12-csv/tasks.md'), /\[x\] T-2 Export[\s\S]*\[ \] T-20/);
  assert.deepStrictEqual(JSON.parse(read('.tdd-flow/state.json')), { feature: '12-csv', phase: 'IDLE', task: 'T-20' });
  assert.strictEqual(g('show', '--name-only', '--format=%s', 'HEAD').toString().trim(), 'feat(12-csv): T-2 Export header\n\na.js');
});

test('commit refuses to commit on the default branch', () => {
  const { dir, write } = repo();
  write('a.js', 'x\n');
  const r = run(dir, 'commit', { message: 'feat: a', files: ['a.js'] });
  assert.strictEqual(r.result.committed, false);
  assert.match(r.result.reason, /default branch main/);
});

test('every workflow has the same cli() helper', () => {
  const dir = path.join(__dirname, '..', 'workflows');
  const blocks = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => {
    const m = fs.readFileSync(path.join(dir, f), 'utf8').match(/\/\/ Deterministic steps[\s\S]*?\nasync function cli\([\s\S]*?\n}\n/);
    assert.ok(m, `${f} has no cli() helper`);
    return m[0];
  });
  assert.strictEqual(blocks.length, 5);
  blocks.forEach((b) => assert.strictEqual(b, blocks[0]));
});

test('commit refuses a staged secret and unstages it', () => {
  const { dir, g, write } = repo();
  g('switch', '-q', '-c', 'feature/12-csv');
  // Fake AWS-style key, assembled at runtime so secret scanners don't flag this test file.
  write('b.js', `const key = "${'AKIA' + 'ABCDEFGHIJKLMNOP'}"\n`);
  const r = run(dir, 'commit', { message: 'feat: b', files: ['b.js'] });
  assert.strictEqual(r.result.committed, false);
  assert.match(r.result.reason, /b\.js: possible secret/);
  assert.strictEqual(g('diff', '--cached', '--name-only').toString().trim(), '');
});

test('block resets the phase, logs and unticks', () => {
  const { dir, read, write } = repo();
  write('.tdd-flow/features/12-csv/tasks.md', TASKS.replace('[ ] T-2', '[x] T-2'));
  write('.tdd-flow/state.json', '{"feature":"12-csv","phase":"RED","task":"T-1"}');
  const r = run(dir, 'block', { dir: '.tdd-flow/features/12-csv', task: 'T-2', step: 'GREEN AC-1', details: 'tests fail', untick: true });
  assert.deepStrictEqual(r.result, { logged: true, unticked: true });
  assert.deepStrictEqual(JSON.parse(read('.tdd-flow/state.json')), { feature: '12-csv', phase: 'IDLE', task: 'T-2' });
  assert.match(read('.tdd-flow/features/12-csv/tdd-log.md'), /## T-2 - BLOCKED at GREEN AC-1\ntests fail/);
  assert.match(read('.tdd-flow/features/12-csv/tasks.md'), /\[ \] T-2/);
});

test('branch creates feature/<slug> from the base branch', () => {
  const { dir, g } = repo();
  assert.deepStrictEqual(run(dir, 'branch', { slug: '12-csv' }).result, { branch: 'feature/12-csv' });
  assert.strictEqual(g('branch', '--show-current').toString().trim(), 'feature/12-csv');
});

test('test prints a compact failure and exits 1', () => {
  const r = spawnSync(process.execPath, [CLI, 'test', '--', 'echo one; echo two >&2; exit 3'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 1);
  assert.strictEqual(r.stdout, 'FAIL (exit 3) `echo one; echo two >&2; exit 3`\none\ntwo\n');
});

test('test caches a pass until a file outside .tdd-flow/ changes', () => {
  const { dir, write } = repo();
  const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-count-')), 'runs');
  const runs = () => fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;
  const t = (cmd, env) => spawnSync(process.execPath, [CLI, 'test', '--', cmd], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
  const ok = `echo run >> '${counter}'`;
  assert.match(t(ok).stdout, /^PASS \(exit 0\)/);
  assert.match(t(ok).stdout, /^PASS \(cached: no file changed/);
  write('.tdd-flow/features/12-csv/review.md', 'notes');
  assert.match(t(ok).stdout, /cached/);
  assert.strictEqual(runs(), 1);
  write('src.js', 'x');
  t(ok);
  assert.strictEqual(runs(), 2);
  t(ok, { TDD_FLOW_TEST_CACHE: 'off' });
  assert.strictEqual(runs(), 3);
  const bad = `echo run >> '${counter}'; exit 1`;
  t(bad);
  assert.strictEqual(t(bad).status, 1);
  assert.strictEqual(runs(), 5);
});

test('test does not cache a run that changed files, nor in a repo with submodules', () => {
  const { dir, write } = repo();
  const t = (cmd) => spawnSync(process.execPath, [CLI, 'test', '--', cmd], { cwd: dir, encoding: 'utf8' }).stdout;
  t('echo x >> gen.txt');
  assert.match(t('echo x >> gen.txt'), /^PASS \(exit 0\)/);
  write('.gitmodules', '');
  t('node -e 0');
  assert.match(t('node -e 0'), /^PASS \(exit 0\)/);
});

test('suite runs the stack.md test command and reports a cache hit', () => {
  const { dir } = repo();
  const first = run(dir, 'suite', {});
  assert.deepStrictEqual({ ...first.result, summary: undefined }, { ran: true, pass: true, command: 'node -e 0', cached: false, summary: undefined });
  assert.strictEqual(run(dir, 'suite', {}).result.cached, true);
});

test('suite and test run only the test areas the branch changes, and the full suite outside them', () => {
  const { dir, g, write } = repo();
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0 && node -e 1`\n' +
    '- test area (apps/web/): `node -e "console.log(1)"`\n- test area (apps/api): `node -e "console.log(2)"`\ndefault branch: main\n');
  g('switch', '-q', '-c', 'feature/x');
  const suite = () => run(dir, 'suite', {}).result;
  // Only Markdown changed: no area, so the full suite.
  write('CHANGELOG.md', 'x\n');
  assert.strictEqual(suite().command, 'node -e 0 && node -e 1');
  // A web file (committed) plus Markdown: only the web area.
  write('apps/web/a.ts', 'x\n');
  g('add', 'apps/web/a.ts');
  g('commit', '-qm', 'web');
  const web = suite();
  assert.deepStrictEqual([web.command, web.areas, web.pass], ['node -e "console.log(1)"', ['apps/web/'], true]);
  const t = spawnSync(process.execPath, [CLI, 'test'], { cwd: dir, encoding: 'utf8' }).stdout;
  assert.match(t, /^PASS \(cached: .*\) `node -e "console\.log\(1\)"`/);
  // An untracked file in the other area too: every area changed, so the full suite.
  write('apps/api/b.ts', 'x\n');
  // apps/web passed above on the same inputs, so only apps/api runs.
  const api = suite();
  assert.deepStrictEqual([api.command, api.areas], ['node -e "console.log(2)"', ['apps/web/', 'apps/api/']]);
  // A file outside every area: the full suite.
  fs.rmSync(path.join(dir, 'apps/api'), { recursive: true });
  write('package.json', '{}\n');
  assert.strictEqual(suite().command, 'node -e 0 && node -e 1');
});

/** A repo with three test areas a/, b/, c/ (commands given) on a feature branch, a/ and b/ holding one committed file. */
function areaRepo(cmdA, cmdB) {
  const r = repo();
  r.write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\n' +
    `- test area (a/): \`${cmdA}\`\n- test area (b/): \`${cmdB}\`\n- test area (c/): \`node -e 2\`\ndefault branch: main\n`);
  r.write('a/x.ts', 'x\n');
  r.write('b/y.ts', 'y\n');
  r.g('add', 'a', 'b');
  r.g('commit', '-qm', 'areas');
  r.g('switch', '-q', '-c', 'feature/x');
  r.suite = () => run(r.dir, 'suite', {}).result;
  return r;
}

test('suite runs each changed area in its own subshell: one failing area fails the suite, cd in one does not move the next', () => {
  const red = areaRepo('false', 'echo x || true');
  red.write('a/x.ts', 'x2\n');
  red.write('b/y.ts', 'y2\n');
  const r = red.suite();
  assert.deepStrictEqual([r.command, r.pass], ['(false) && (echo x || true)', false]);
  const cd = areaRepo('cd a && ls x.ts', 'cd b && ls y.ts');
  cd.write('a/x.ts', 'x2\n');
  cd.write('b/y.ts', 'y2\n');
  assert.strictEqual(cd.suite().pass, true);
  // One area keeps its command text unchanged (cached passes stay valid).
  cd.write('b/y.ts', 'y\n');
  assert.strictEqual(cd.suite().command, 'cd a && ls x.ts');
});

test('suite runs both areas of a file moved from one area to another', () => {
  const { g, suite } = areaRepo('node -e 0', 'node -e 1');
  g('mv', 'a/x.ts', 'b/x.ts');
  assert.deepStrictEqual(suite().areas, ['a/', 'b/']);
});

test('suite counts a Markdown file inside an area; outside every area Markdown and .tdd-flow/ stay neutral', () => {
  const { write, suite } = areaRepo('node -e 0', 'node -e 1');
  write('a/README.md', 'doc\n');
  write('b/y.ts', 'y2\n');
  write('NOTES.md', 'n\n');
  write('.tdd-flow/notes.txt', 'n\n');
  assert.deepStrictEqual(suite().areas, ['a/', 'b/']);
});

test('suite runs a red suite once more: a pass is kept as flaky, a second failure counts, and it is not run a third time', () => {
  const { dir, write } = repo();
  const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-flaky-')), 'runs');
  const runs = () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0);
  const stack = (passFrom) => write('.tdd-flow/stack.md', `test command (all): \`node -e "const fs=require('fs'),f=process.env.MARK;fs.appendFileSync(f,'x');if(fs.readFileSync(f,'utf8').length<${passFrom}){console.log('lock timeout');process.exit(1)}"\`\ndefault branch: main\n`);
  stack(2);
  const r = run(dir, 'suite', {}, { MARK: mark }).result;
  assert.deepStrictEqual([r.pass, r.flaky, runs()], [true, 'lock timeout', 2]);
  const kept = run(dir, 'flaky', {}).result.runs;
  assert.deepStrictEqual([kept.length, kept[0].summary], [1, 'lock timeout']);
  fs.rmSync(mark);
  stack(99);
  const red = run(dir, 'suite', {}, { MARK: mark }).result;
  assert.deepStrictEqual([red.pass, red.flaky, runs()], [false, undefined, 2]);
  assert.strictEqual(run(dir, 'flaky', {}).result.runs.length, 1);
  assert.strictEqual(run(dir, 'suite', {}, { MARK: mark }).result.pass, false);
  assert.strictEqual(runs(), 4);
});

test('suite runs the test command with CI=true and the e2e command without it', () => {
  // A project tells its CI server from a local run by CI: the e2e suite of a local run must not see it.
  const { dir, write } = repo();
  write('.tdd-flow/stack.md', 'test command (all): `node -e "process.exit(process.env.CI === \'true\' ? 0 : 1)"`\n' +
    'test command (e2e): `node -e "process.exit(process.env.CI || process.env.PLAYWRIGHT_HTML_OPEN !== \'never\' ? 1 : 0)"`\ne2e isolated: yes\ndefault branch: main\n');
  // A CI variable the session itself runs with is passed on unchanged (first: a pass would be cached).
  assert.strictEqual(run(dir, 'suite', { e2e: true }, { CI: 'true' }).result.pass, false);
  const env = { CI: '' };
  assert.strictEqual(run(dir, 'suite', {}, env).result.pass, true);
  assert.strictEqual(run(dir, 'suite', { e2e: true }, env).result.pass, true);
  // `tdd-flow test -- <e2e command>` (the fixer's re-check) runs it the same way; any other command gets CI=true.
  const cli = (...cmd) => spawnSync(process.execPath, [CLI, 'test', '--', ...cmd], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '', TDD_FLOW_TEST_CACHE: 'off' } });
  assert.strictEqual(cli(`node -e "process.exit(process.env.CI || process.env.PLAYWRIGHT_HTML_OPEN !== 'never' ? 1 : 0)"`).status, 0);
  assert.strictEqual(cli(`node -e "process.exit(process.env.CI === 'true' ? 0 : 1)"`).status, 0);
});

test('suite with e2e waits while another worktree holds the e2e turn, takes a stale one, and names files the run left', () => {
  const { dir, write } = repo();
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ntest command (e2e): `node -e "require(\'fs\').writeFileSync(\'report.html\', \'x\')"`\ndefault branch: main\n');
  const turn = path.join(dir, '.git', 'tdd-flow', 'e2e-turn.json');
  fs.mkdirSync(path.dirname(turn), { recursive: true });
  fs.writeFileSync(turn, JSON.stringify({ owner: os.tmpdir(), at: Date.now() }));
  const held = run(dir, 'suite', { e2e: true }, { TDD_FLOW_CALL_MS: '300' });
  const waiting = held.result;
  assert.deepStrictEqual([held.again, waiting.waiting, waiting.pass], [true, true, false]);
  assert.match(waiting.summary, /^waiting: .* runs the e2e suite$/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'report.html')), false);
  fs.writeFileSync(turn, JSON.stringify({ owner: os.tmpdir(), at: Date.now() - 3600000 }));
  const r = run(dir, 'suite', { e2e: true }).result;
  assert.deepStrictEqual([r.pass, r.wrote, r.wroteCount, fs.existsSync(turn)], [true, ['report.html'], 1, false]);
});

test('fix-attempt allows one try per block on a commit and five per worktree', () => {
  const { dir, g, write } = repo();
  const ask = (step, reason) => run(dir, 'fix-attempt', { step, reason });
  assert.deepStrictEqual(ask('T-3 GREEN', 'full suite failed: lock timeout after 30 s').result, { allowed: true, attempt: 1 });
  const again = ask('T-3 green', 'full suite failed:  lock timeout after 45 s').result;
  assert.deepStrictEqual([again.allowed, again.why], [false, 'the fixer already tried this block on this commit']);
  write('src/x.txt', 'x\n');
  g('add', '-A');
  g('commit', '-qm', 'next');
  assert.strictEqual(ask('T-3 GREEN', 'full suite failed: lock timeout after 30 s').result.allowed, true);
  for (const n of [3, 4, 5]) assert.deepStrictEqual(ask(`step ${n}`, 'other').result, { allowed: true, attempt: n });
  assert.deepStrictEqual(ask('step six', 'other').result, { allowed: false, attempt: 5, why: 'the fixer was used 5 times in this worktree' });
  assert.match(ask('', 'x').error, /needs \{step, reason\}/);
});

test('left-out commits new files a tracked file names, lists the others, and never takes a secret or tool output', () => {
  const { dir, g, write } = trackedRepo();
  write('src/ImportTest.java', 'class ImportTest { String f = "raynet-sample.json"; RaynetMapper m; String e = ".env.local"; }\n');
  g('add', '-A');
  g('commit', '-qm', 'test');
  g('switch', '-qc', 'feature/12-csv');
  write('fixtures/raynet-sample.json', '{}\n');
  write('lib/RaynetMapper.java', 'class RaynetMapper {}\n');
  write('notes/scratch.txt', 'x\n');
  write('.env.local', 'KEY=1\n');
  assert.deepStrictEqual(run(dir, 'left-out', {}).result, { referenced: ['fixtures/raynet-sample.json', 'lib/RaynetMapper.java'], other: ['notes/scratch.txt'] });
  const r = run(dir, 'left-out', { commit: true }).result;
  assert.deepStrictEqual([r.referenced.length, r.other], [2, ['notes/scratch.txt']]);
  assert.match(g('log', '-1', '--format=%s%n%b').toString(), /^chore\(12-csv\): add files the task commits left out\nfixtures\/raynet-sample\.json\nlib\/RaynetMapper\.java/);
  assert.strictEqual(g('status', '--porcelain').toString(), '?? .env.local\n?? notes/\n');
  assert.deepStrictEqual(run(dir, 'left-out', { commit: true }).result, { referenced: [], other: ['notes/scratch.txt'] });
  for (let i = 0; i < 51; i++) write(`out/RaynetMapper${i}.log`, 'x\n');
  const many = run(dir, 'left-out', { commit: true }).result;
  assert.deepStrictEqual([many.referenced, many.tooMany, many.sha], [[], 52, undefined]);
});

test('suite with e2e runs the stack.md e2e command, cached apart from the full suite, and ran false without one', () => {
  const { dir, write } = repo();
  assert.deepStrictEqual(run(dir, 'suite', { e2e: true }).result,
    { ran: false, pass: true, command: '', cached: false, summary: 'no e2e test command in .tdd-flow/stack.md' });
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ntest command (e2e): `node -e "process.exit(3)"`\ndefault branch: main\n');
  assert.strictEqual(run(dir, 'suite', {}).result.pass, true);
  const red = run(dir, 'suite', { e2e: true }).result;
  assert.deepStrictEqual([red.ran, red.pass, red.command, red.cached], [true, false, 'node -e "process.exit(3)"', false]);
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ntest command (e2e): none (no e2e suite)\ndefault branch: main\n');
  assert.strictEqual(run(dir, 'suite', { e2e: true }).result.ran, false);
});

test('compact keeps 3 lines on pass and strips ANSI codes', () => {
  assert.strictEqual(compact('a\nb\n\x1b[32mc\x1b[0m\nd\n', true), 'b\nc\nd');
});

test('kebab strips diacritics and cuts at a word boundary', () => {
  assert.strictEqual(kebab('142-Export the Report as CSV, včetně diakritiky!!'), '142-export-the-report-as-csv-vcetne');
});

test('onMergeSummary lists workflows with a push trigger on the base branch', () => {
  const { dir } = repo();
  const w = path.join(dir, '.github/workflows');
  fs.mkdirSync(w, { recursive: true });
  fs.writeFileSync(path.join(w, 'ci.yml'), 'name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\njobs: {}\n');
  fs.writeFileSync(path.join(w, 'rel.yml'), 'name: Rel\non:\n  push:\n    branches:\n      - release\njobs: {}\n');
  fs.writeFileSync(path.join(w, 'pr.yml'), 'name: PR\non: [pull_request]\njobs: {}\n');
  const cwd = process.cwd();
  process.chdir(dir);
  try { assert.strictEqual(onMergeSummary('main'), 'Merging into main runs: CI (push triggers in .github/workflows)'); } finally { process.chdir(cwd); }
});

test('setSpecStatus replaces only the status word', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-spec-')), 'spec.md');
  fs.writeFileSync(f, SPEC);
  assert.strictEqual(setSpecStatus(f, 'implemented'), true);
  assert.strictEqual(parseSpec(fs.readFileSync(f, 'utf8')).status, 'implemented');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), SPEC.replace('Status: approved', 'Status: implemented'));
  fs.writeFileSync(f, '# no status\n');
  assert.strictEqual(setSpecStatus(f, 'done'), false);
});

test('the analyst spec template header has a Depends on line, and the workflow asks for it', () => {
  const agent = fs.readFileSync(path.join(__dirname, '..', 'agents', 'requirements-analyst.md'), 'utf8');
  const header = agent.slice(agent.indexOf('# <title'), agent.indexOf('## Goal'));
  assert.notStrictEqual(parseSpec(header).dependsOn, null);
  const wf = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'analyze-requirements.js'), 'utf8');
  assert.match(wf, /Depends on/);
});

test('parseSpec reads Depends on', () => {
  assert.deepStrictEqual(parseSpec('**Depends on:** 62-limits, 35-f1\n').dependsOn, ['62-limits', '35-f1']);
  assert.deepStrictEqual(parseSpec('- Depends on: none\n').dependsOn, []);
  assert.strictEqual(parseSpec(SPEC).dependsOn, null);
  assert.deepStrictEqual(parseSpec('**Depends on:** #55\n').dependsOn, ['#55']);
});

test('set-depends writes the field and refuses unknown slugs and cycles', () => {
  const { dir, read, write } = trackedRepo();
  write('.tdd-flow/features/a/spec.md', SPEC.replace('12-csv', 'a'));
  write('.tdd-flow/features/b/spec.md', SPEC.replace('12-csv', 'b'));
  const specA = '.tdd-flow/features/a/spec.md';
  const r = run(dir, 'set-depends', { slug: 'a', dependsOn: ['b'] });
  assert.deepStrictEqual(r.result, { slug: 'a', dependsOn: ['b'], committed: false });
  assert.match(read(specA), /- Status: approved\n\*\*Depends on:\*\* b\n/);
  assert.match(run(dir, 'set-depends', { slug: 'b', dependsOn: ['a'] }).error, /cycle: b → a → b/);
  assert.match(run(dir, 'set-depends', { slug: 'a', dependsOn: ['zz'] }).error, /no spec folder for: zz/);
  assert.strictEqual(run(dir, 'set-depends', { slug: 'a', dependsOn: ['#55'] }).result.dependsOn[0], '#55');
  run(dir, 'set-depends', { slug: 'a', dependsOn: [] });
  assert.match(read(specA), /\*\*Depends on:\*\* none/);
  assert.strictEqual(read(specA).match(/Depends on/g).length, 1);
});

test('Depends on counts only in the spec header; set-depends never touches a body line', () => {
  const body = '\n## Notes\n\nDepends on: #62 merged\n';
  assert.strictEqual(parseSpec(`${SPEC}${body}`).dependsOn, null);
  assert.deepStrictEqual(parseSpec(`- Status: approved\n- Depends on: none\n${body}`).dependsOn, []);
  const { dir, read, write } = trackedRepo();
  const spec = '.tdd-flow/features/12-csv/spec.md';
  write(spec, `${SPEC}${body}`);
  assert.strictEqual(run(dir, 'set-depends', { slug: '12-csv', dependsOn: [] }).ok, true);
  assert.match(read(spec), /- Status: approved\n\*\*Depends on:\*\* none\n/);
  assert.match(read(spec), /^Depends on: #62 merged$/m);
  run(dir, 'set-depends', { slug: '12-csv', dependsOn: ['#55'] });
  assert.match(read(spec), /- Status: approved\n\*\*Depends on:\*\* #55\n/);
  assert.match(read(spec), /^Depends on: #62 merged$/m);
  assert.strictEqual(read(spec).match(/Depends on/g).length, 2);
});

test('queue reads Depends on from the base when the spec branch has no field', () => {
  const { dir, g } = trackedRepo();
  // A spec whose feature branch exists from an earlier run, from before the field.
  g('branch', 'feature/12-csv');
  assert.strictEqual(run(dir, 'set-depends', { slug: '12-csv', dependsOn: [] }).ok, true);
  g('commit', '-qam', 'depends');
  const r = queue(dir, {});
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.skipped, []);
  assert.deepStrictEqual(r.result.ready.map((x) => x.slug), ['12-csv']);
});

test('commit with specStatus marks the spec implemented in the same commit', () => {
  const { dir, g, read, write } = trackedRepo();
  g('switch', '-q', '-c', 'feature/12-csv');
  write('a.js', 'x\n');
  const spec = '.tdd-flow/features/12-csv/spec.md';
  const tasks = '.tdd-flow/features/12-csv/tasks.md';
  write(tasks, TASKS.replace(/\[ \] T-(1|2) /g, '[x] T-$1 '));
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-20 Later', files: ['a.js', spec, tasks], tick: { file: tasks, task: 'T-20' },
    specStatus: { file: spec, value: 'implemented' } });
  assert.strictEqual(r.result.committed, true);
  assert.strictEqual(r.result.specStatus, 'implemented');
  assert.match(read(spec), /Status: implemented/);
  assert.match(g('show', '--name-only', '--format=', 'HEAD').toString(), /spec\.md/);
});

test('plan treats an implemented spec as approved and reports its status', () => {
  const { dir, write } = repo();
  write('.tdd-flow/features/12-csv/spec.md', SPEC.replace('Status: approved', 'Status: implemented'));
  const r = run(dir, 'plan', { baseline: false });
  assert.strictEqual(r.result.approved, true);
  assert.strictEqual(r.result.status, 'implemented');
});

test('specs refuses a git-ignored .tdd-flow/ and a tracked state.json', () => {
  assert.match(run(repo().dir, 'specs', {}, fakeClaude([])).error, /\.tdd-flow\/ is git-ignored/);
  const { dir, g, write } = repo();
  write('.gitignore', '');
  g('add', '.gitignore', '.tdd-flow');
  g('commit', '-qm', 'all');
  assert.match(run(dir, 'specs', {}, fakeClaude([])).error, /state\.json is tracked on main/);
});

test('specs selects approved specs and says why it skips the others', () => {
  const { dir, g, write } = trackedRepo();
  const add = (slug, status) => {
    write(`.tdd-flow/features/${slug}/spec.md`, SPEC.replace('Status: approved', `Status: ${status}`));
    write(`.tdd-flow/features/${slug}/tasks.md`, TASKS);
  };
  add('a-draft', 'draft');
  add('b-done-on-branch', 'approved');
  add('c-uncommitted', 'approved');
  write('.tdd-flow/features/12-csv/spec.md', `# Export report as CSV\n${SPEC}`);
  g('add', '.tdd-flow/features/a-draft', '.tdd-flow/features/b-done-on-branch', '.tdd-flow/features/12-csv');
  g('commit', '-qm', 'more specs');
  g('switch', '-q', '-c', 'feature/b-done-on-branch');
  write('.tdd-flow/features/b-done-on-branch/spec.md', SPEC.replace('Status: approved', 'Status: implemented'));
  g('commit', '-qam', 'implemented');
  g('switch', '-q', 'main');
  const r = run(dir, 'specs', {}, fakeClaude([]));
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.runnable, [{ slug: '12-csv', title: 'Export report as CSV', resume: false, lastRun: null }]);
  assert.deepStrictEqual(Object.fromEntries(r.result.skipped.map((s) => [s.slug, s.why.split(' ').slice(0, 3).join(' ')])), {
    'a-draft': 'status draft', 'b-done-on-branch': 'status implemented', 'c-uncommitted': 'spec is not',
  });
});

test('specs skips a running session and a blocked run unless named', () => {
  const { dir } = trackedRepo();
  // Found by its worktree directory: no run file records the session id yet.
  const busy = fakeClaude([{ id: 'ab12', kind: 'background', name: 'csv-report-export', cwd: path.join(fs.realpathSync(dir), '.claude/worktrees/12-csv'), state: 'working' }]);
  assert.match(run(dir, 'specs', {}, busy).result.skipped[0].why, /still running/);
  run(dir, 'run-report', { slug: '12-csv', status: 'blocked', details: 'GREEN AC-1\nmore' });
  assert.match(run(dir, 'specs', {}, fakeClaude([])).result.skipped[0].why, /blocked last time: GREEN AC-1 -/);
  assert.deepStrictEqual(run(dir, 'specs', { slugs: ['12-csv'] }, fakeClaude([])).result.runnable, [{ slug: '12-csv', title: '', resume: false, lastRun: 'blocked' }]);
});

/** A tracked repo whose specs are only the given ones: {slug: {depends?: 'none' | 'a, b', paths?: ['x/y.js']}}; committed on main. */
function queueRepo(defs, stack = '') {
  const r = trackedRepo();
  r.g('rm', '-rq', '.tdd-flow/features/12-csv');
  if (stack) r.write('.tdd-flow/stack.md', `${r.read('.tdd-flow/stack.md')}${stack}\n`);
  for (const [slug, d] of Object.entries(defs)) {
    const dep = d.depends == null ? '' : `- Depends on: ${d.depends}\n`;
    r.write(`.tdd-flow/features/${slug}/spec.md`, `# Spec ${slug}\n\n- Slug: ${slug}\n- Status: ${d.status || 'approved'}\n${dep}\n## Goal\nChange ${(d.paths || []).map((p) => `\`${p}\``).join(', ')}.\n`);
    r.write(`.tdd-flow/features/${slug}/tasks.md`, '- [ ] T-1 Do it (AC-1)\n');
  }
  r.g('add', '-A', '.tdd-flow');
  r.g('commit', '-qm', 'queue specs');
  return r;
}
const pr = (slug, state, number = 7) => ({ number, state, url: `https://example.test/pr/${number}`, headRefName: `feature/${slug}` });
const queue = (dir, input, prs = [], sessions = []) => run(dir, 'queue', input, { ...fakeGh(prs), ...fakeClaude(sessions) });

test('queue starts a spec whose dependencies are merged and holds the rest', () => {
  const { dir, g } = queueRepo({ a: { depends: 'none' }, b: { depends: 'a' }, c: {} });
  const r = queue(dir, {});
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.ready, [{ slug: 'a', title: 'Spec a' }]);
  assert.deepStrictEqual(r.result.waiting, [{ slug: 'b', why: 'depends on a (not started)' }]);
  assert.deepStrictEqual(r.result.skipped, [{ slug: 'c', why: 'no Depends on field' }]);
  assert.deepStrictEqual(r.result.merged, []);
  assert.deepStrictEqual(r.result.text.split('\n').map((l) => l.split(' ')[0]), ['ready', 'waiting', 'skipped']);
  // queue changes nothing: no file, no run file, no branch.
  assert.strictEqual(g('status', '--porcelain').toString(), '');
  assert.strictEqual(fs.existsSync(runFilePath(dir, 'a')), false);
  assert.strictEqual(g('branch', '--list', 'feature/*').toString(), '');
  run(dir, 'run-report', { slug: 'a', status: 'running', session: 's-a' });
  const busy = queue(dir, {}, [], [{ id: 's-a', kind: 'background', name: 'a', state: 'working' }]).result;
  assert.deepStrictEqual(busy.ready, []);
  assert.deepStrictEqual(busy.waiting, [{ slug: 'b', why: 'depends on a (running)' }]);
});

test('queue starts the dependent of a merged spec and holds it while the PR is open or closed', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, b: { depends: 'a' } });
  const merged = queue(dir, {}, [pr('a', 'MERGED')]).result;
  assert.deepStrictEqual(merged.ready, [{ slug: 'b', title: 'Spec b' }]);
  assert.deepStrictEqual(merged.merged, ['a']);
  assert.deepStrictEqual(queue(dir, {}, [pr('a', 'OPEN')]).result.waiting, [{ slug: 'b', why: 'depends on a (PR #7 open)' }]);
  assert.deepStrictEqual(queue(dir, {}, [pr('a', 'CLOSED')]).result.waiting.find((w) => w.slug === 'b'), { slug: 'b', why: 'depends on a (PR #7 closed)' });
});

test('queue holds a dependency that is not approved or has no spec yet', () => {
  const { dir } = queueRepo({ a: { depends: 'none', status: 'draft' }, b: { depends: 'a' }, c: { depends: '#55' } });
  const r = queue(dir, {}).result;
  assert.deepStrictEqual(r.waiting, [{ slug: 'b', why: 'depends on a (not approved)' }, { slug: 'c', why: 'depends on #55 (no spec yet)' }]);
  assert.deepStrictEqual(r.skipped, [{ slug: 'a', why: 'status draft' }]);
});

test('queue runs one spec per serial group', () => {
  const { dir } = queueRepo({ a: { depends: 'none', paths: ['backend/x.java'] }, b: { depends: 'none', paths: ['backend/x.java'] },
    c: { depends: 'none' }, d: { depends: 'none', paths: ['web/y.ts'] } }, 'serial paths: backend/');
  const r = queue(dir, {}).result;
  assert.deepStrictEqual(r.ready.map((x) => x.slug), ['a', 'd']);
  assert.deepStrictEqual(r.waiting, [{ slug: 'b', why: 'serial group backend/ busy with a' }, { slug: 'c', why: 'serial group backend/ busy with a' }]);
  // a's PR is open: the group stays busy until it is merged or closed.
  const open = queue(dir, {}, [pr('a', 'OPEN')]).result;
  assert.deepStrictEqual(open.ready.map((x) => x.slug), ['d']);
  assert.deepStrictEqual(open.waiting, [{ slug: 'b', why: 'serial group backend/ busy with a' }, { slug: 'c', why: 'serial group backend/ busy with a' }]);
  assert.deepStrictEqual(queue(dir, {}, [pr('a', 'MERGED')]).result.ready.map((x) => x.slug), ['b', 'd']);
});

test('queue skips specs in a dependency cycle', () => {
  const { dir } = queueRepo({ a: { depends: 'b' }, b: { depends: 'a' }, c: { depends: 'none' } });
  const r = queue(dir, {}).result;
  assert.deepStrictEqual(r.skipped, [{ slug: 'a', why: 'dependency cycle: a → b → a' }, { slug: 'b', why: 'dependency cycle: b → a → b' }]);
  assert.deepStrictEqual(r.ready.map((x) => x.slug), ['c']);
});

test('queue starts at most parallel minus the running specs', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' }, c: { depends: 'none' } });
  const r = queue(dir, { parallel: 1 }).result;
  assert.deepStrictEqual(r.ready.map((x) => x.slug), ['a']);
  assert.deepStrictEqual(r.waiting, [{ slug: 'b', why: 'parallel limit 1' }, { slug: 'c', why: 'parallel limit 1' }]);
  run(dir, 'run-report', { slug: 'a', status: 'running', session: 's-a' });
  const two = queue(dir, { parallel: 2 }, [], [{ id: 's-a', kind: 'background', name: 'a', state: 'working' }]).result;
  assert.deepStrictEqual(two.ready.map((x) => x.slug), ['b']);
  assert.deepStrictEqual(two.waiting, [{ slug: 'c', why: 'parallel limit 2' }]);
  assert.deepStrictEqual(queue(dir, { slugs: ['c'] }).result.ready.map((x) => x.slug), ['c']);
});

test('queue fails when gh cannot list the pull requests', () => {
  const { dir } = queueRepo({ a: { depends: 'none' } });
  assert.match(run(dir, 'queue', {}, { ...fakeGh(null), ...fakeClaude([]) }).error, /gh pr list failed: gh: not logged in/);
});

/** Fake `gh` for pipeline: `pr list` prints `prs`, `pr checks` prints `checks` (the same for every PR). */
function pipelineGh(prs, checks = []) {
  return { TDD_FLOW_GH_BIN: fakeBin('gh', `case "$1 $2" in\n  "pr list") echo '${JSON.stringify(prs)}' ;;\n  "pr checks") echo '${JSON.stringify(checks)}' ;;\n  *) echo "unexpected: gh $*" >&2; exit 1 ;;\nesac`) };
}
const pipeline = (dir, prs = [], sessions = [], checks = []) => run(dir, 'pipeline', {}, { ...pipelineGh(prs, checks), ...fakeClaude(sessions) });

const NO_ISSUE = { issueUrl: '', issueNumber: null };
test('pipeline gives queued specs and drafts the issue of their Source: its URL, or the first issue URL a prompt names', () => {
  const { dir, write, read, g } = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' }, c: { depends: 'none', status: 'draft' } });
  const source = (slug, text) => write(`.tdd-flow/features/${slug}/spec.md`, read(`.tdd-flow/features/${slug}/spec.md`).replace('- Slug:', `- Source: ${text}\n- Slug:`));
  source('a', 'https://github.com/o/r/issues/12');
  source('b', 'prompt (epic: https://github.com/o/r/issues/35, read via gh)');
  source('c', 'https://dev.azure.com/o/p/_workitems/edit/25');
  g('commit', '-qam', 'sources');
  const r = pipeline(dir).result;
  assert.deepStrictEqual(r.queue.map((x) => [x.slug, x.issueUrl, x.issueNumber]), [['a', 'https://github.com/o/r/issues/12', 12], ['b', 'https://github.com/o/r/issues/35', 35]]);
  assert.deepStrictEqual(r.awaiting.map((x) => [x.slug, x.issueUrl, x.issueNumber]), [['c', 'https://dev.azure.com/o/p/_workitems/edit/25', null]]);
});

test('console-read spec splits an assumption without a dash only when it is emphasised, and carries the issue', () => {
  const { dir, write, g } = queueRepo({ c: { depends: 'none', status: 'draft' } });
  write('.tdd-flow/features/c/spec.md', '# Spec c\n\n- Source: https://github.com/o/r/issues/9\n- Slug: c\n- Status: draft\n\n## Open questions\n\n- Q-1 [user] Which one? *Assumption if unanswered:* the first\n- Q-2 [user] Keep the assumption if unanswered: or drop it?\n');
  g('commit', '-qam', 'questions');
  const spec = run(dir, 'console-read', { view: 'spec', slug: 'c' }, fakeClaude([])).result;
  assert.deepStrictEqual(spec.openQuestions.map((q) => [q.id, q.question, q.assumption]), [['Q-1', 'Which one?', 'the first'], ['Q-2', 'Keep the assumption if unanswered: or drop it?', '']]);
  assert.deepStrictEqual([spec.issueUrl, spec.issueNumber], ['https://github.com/o/r/issues/9', 9]);
});

test('pipeline puts approved specs that have not started into waves by Depends on', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, b: { depends: 'a' }, c: { depends: 'b' }, d: { depends: 'none' }, e: {} });
  const r = pipeline(dir);
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.queue, [
    { slug: 'a', title: 'Spec a', wave: 1, why: '', ...NO_ISSUE },
    { slug: 'd', title: 'Spec d', wave: 1, why: '', ...NO_ISSUE },
    { slug: 'b', title: 'Spec b', wave: 2, why: 'depends on a (not started)', ...NO_ISSUE },
    { slug: 'c', title: 'Spec c', wave: 3, why: 'depends on b (not started)', ...NO_ISSUE },
  ]);
  assert.deepStrictEqual(r.result.skipped, [{ slug: 'e', why: 'no Depends on field' }]);
  assert.deepStrictEqual(r.result.awaiting, []);
});

test('pipeline leaves out running and merged specs and starts their dependents in the right wave', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, b: { depends: 'a' }, c: { depends: 'none' }, d: { depends: 'c' } });
  run(dir, 'run-report', { slug: 'a', status: 'running', session: 's-a' });
  const r = pipeline(dir, [pr('c', 'MERGED', 4)], [{ id: 's-a', kind: 'background', name: 'a', state: 'working' }]).result;
  // a runs (shown in the spec list above), c is merged: b waits on a running spec in wave 2, d can start.
  assert.deepStrictEqual(r.queue.map((x) => [x.slug, x.wave, x.why]), [['d', 1, ''], ['b', 2, 'depends on a (running)']]);
  // An open PR counts as running.
  assert.deepStrictEqual(pipeline(dir, [pr('a', 'OPEN', 5), pr('c', 'MERGED', 4)]).result.queue.map((x) => [x.slug, x.wave]), [['d', 1], ['b', 2]]);
});

test('pipeline does not apply the parallel limit: every spec without unmet dependencies is wave 1', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' }, c: { depends: 'none' }, d: { depends: 'none' } });
  assert.deepStrictEqual(pipeline(dir).result.queue.map((x) => x.wave), [1, 1, 1, 1]);
});

test('pipeline keeps a spec held by its serial group in wave 1 with the reason', () => {
  const { dir } = queueRepo({ a: { depends: 'none', paths: ['backend/x.java'] }, b: { depends: 'none', paths: ['backend/x.java'] } }, 'serial paths: backend/');
  assert.deepStrictEqual(pipeline(dir).result.queue.map((x) => [x.slug, x.wave, x.why]), [['a', 1, ''], ['b', 1, 'serial group backend/ busy with a']]);
});

test('pipeline lists drafts awaiting approval with tasks, dependencies and open questions', () => {
  const { dir, write, g } = queueRepo({ a: { depends: 'none' }, b: { depends: 'a', status: 'draft' } });
  write('.tdd-flow/features/b/tasks.md', '- [ ] T-1 One (AC-1)\n- [ ] T-2 Two (AC-1)\n');
  g('commit', '-qam', 'b tasks');
  // A draft that is only in the working tree, with open questions.
  write('.tdd-flow/features/c/spec.md', '# Spec c\n\n- Status: draft\n- Depends on: none\n\n## Open questions\n\n- Q-1 [user] Which one? - *assumption if unanswered:* x\n- Q-2 [tech] Name? - *assumption if unanswered:* y\n\n## Resolved questions\n\n- Q-3 Old - **Answer:** z\n');
  const r = pipeline(dir).result;
  assert.deepStrictEqual(r.awaiting, [
    { slug: 'b', title: 'Spec b', kind: 'draft', tasks: 2, dependsOn: ['a'], openQuestions: 0, prNumber: null, prUrl: '', checks: '', ...NO_ISSUE },
    { slug: 'c', title: 'Spec c', kind: 'draft', tasks: 0, dependsOn: [], openQuestions: 2, prNumber: null, prUrl: '', checks: '', ...NO_ISSUE },
  ]);
  // A draft is not in the queue and not among the skipped specs.
  assert.deepStrictEqual(r.queue.map((x) => x.slug), ['a']);
  assert.deepStrictEqual(r.skipped, []);
});

test('pipeline shows a draft with an open spec PR as spec-pr with its checks', () => {
  const { dir } = queueRepo({ b: { depends: 'none', status: 'draft' } });
  const specPr = { number: 12, state: 'OPEN', url: 'https://example.test/pr/12', headRefName: 'spec/b' };
  const green = pipeline(dir, [specPr], [], [{ name: 'ci', bucket: 'pass' }]).result.awaiting;
  assert.deepStrictEqual(green, [{ slug: 'b', title: 'Spec b', kind: 'spec-pr', tasks: 1, dependsOn: [], openQuestions: 0, prNumber: 12, prUrl: 'https://example.test/pr/12', checks: 'pass', ...NO_ISSUE }]);
  assert.strictEqual(pipeline(dir, [specPr], [], [{ name: 'ci', bucket: 'pass' }, { name: 'e2e', bucket: 'pending' }]).result.awaiting[0].checks, 'pending');
  assert.strictEqual(pipeline(dir, [specPr], [], [{ name: 'ci', bucket: 'fail' }]).result.awaiting[0].checks, 'fail');
  assert.strictEqual(pipeline(dir, [specPr], [], []).result.awaiting[0].checks, 'none');
  // A merged or closed spec PR leaves the draft as a draft.
  assert.strictEqual(pipeline(dir, [{ ...specPr, state: 'CLOSED' }]).result.awaiting[0].kind, 'draft');
});

test('pipeline lists open implementation PRs and says whether an autopilot runs', () => {
  const { dir, g } = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' } });
  g('remote', 'add', 'origin', 'https://example.test/o/r.git');
  const idle = pipeline(dir, [pr('a', 'OPEN', 9), pr('b', 'MERGED', 3)]).result;
  assert.deepStrictEqual(idle.openPrs, [{ slug: 'a', prNumber: 9, prUrl: 'https://example.test/pr/9' }]);
  assert.strictEqual(idle.autopilotRunning, false);
  // A merge permit whose branch still has an open PR: an autopilot --merge run is between waves.
  assert.strictEqual(run(dir, 'merge-permit', { slugs: ['a'] }).ok, true);
  assert.strictEqual(pipeline(dir, [pr('a', 'OPEN', 9)]).result.autopilotRunning, true);
  // The same permit once its PR is merged and nothing of it is queued: a run that ended without revoking it.
  assert.strictEqual(pipeline(dir, [pr('a', 'MERGED', 9), pr('b', 'MERGED', 3)]).result.autopilotRunning, false);
  run(dir, 'merge-permit', { revoke: true });
  run(dir, 'run-report', { slug: 'b', status: 'running', session: 's-b' });
  assert.strictEqual(pipeline(dir, [], [{ id: 's-b', kind: 'background', name: 'b', state: 'working' }]).result.autopilotRunning, true);
});

test('pipeline returns an error instead of failing when gh cannot list the pull requests', () => {
  const { dir } = queueRepo({ a: { depends: 'none' } });
  assert.match(run(dir, 'pipeline', {}, { ...fakeGh(null), ...fakeClaude([]) }).error, /gh pr list failed/);
});

test('worktree creates .claude/worktrees/<slug> on feature/<slug>, excludes it, and is reused', () => {
  const { dir, g } = trackedRepo();
  const r = run(dir, 'worktree', { slug: '12-csv' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.created, true);
  assert.strictEqual(r.result.branch, 'feature/12-csv');
  assert.strictEqual(fs.realpathSync(r.result.path), fs.realpathSync(path.join(dir, '.claude/worktrees/12-csv')));
  assert.ok(fs.existsSync(path.join(r.result.path, '.tdd-flow/features/12-csv/spec.md')));
  assert.match(fs.readFileSync(path.join(dir, '.git/info/exclude'), 'utf8'), /^\/\.claude\/worktrees\/\n\/\.tdd-flow\/state\.json\n$/m);
  assert.strictEqual(g('status', '--porcelain').toString(), '');
  assert.strictEqual(run(dir, 'worktree', { slug: '12-csv' }).result.created, false);
  assert.match(run(r.result.path, 'worktree', { slug: '12-csv' }).error, /main checkout/);
  assert.match(run(dir, 'worktree', { slug: '../x' }).error, /invalid feature slug/);
});

test('runs-wait returns finished runs and stalled sessions, waits for starting ones, and times out', () => {
  const { dir } = trackedRepo();
  run(dir, 'run-report', { slug: 'a', status: 'done', prUrl: 'https://github.com/o/r/pull/1' });
  run(dir, 'run-report', { slug: 'b', status: 'running', session: 's-b' });
  run(dir, 'run-report', { slug: 'c', status: 'running', session: 's-c' });
  run(dir, 'run-report', { slug: 'd', status: 'running', session: 's-d' }); // just started, not listed yet
  const sessions = fakeClaude([
    { id: 's-b', kind: 'background', name: 'invite-reset-flow', state: 'working' },
    { id: 's-c', kind: 'background', name: 'customer-address-crud', state: 'done', status: 'idle' },
    { id: 'old', kind: 'background', name: 'customer-address-crud', state: 'done' },
  ]);
  const r = run(dir, 'runs-wait', { slugs: ['a', 'b', 'c', 'd'] }, sessions).result;
  assert.deepStrictEqual(r.finished.map((f) => [f.slug, f.status, f.prUrl || f.details]), [
    ['a', 'done', 'https://github.com/o/r/pull/1'], ['c', 'stalled', 'session is done without a report'],
  ]);
  assert.strictEqual(r.finished[1].attach, 'claude attach s-c'); // always the id: claude attach matches names and task text too
  assert.deepStrictEqual(r.running, [{ slug: 'b', attach: 'claude attach s-b' }, { slug: 'd' }]);
  const t = run(dir, 'runs-wait', { slugs: ['b'], maxMinutes: 0.005 }, sessions).result;
  assert.deepStrictEqual(t, { finished: [], running: [{ slug: 'b', attach: 'claude attach s-b' }], timedOut: true, progress: {} });
  assert.match(run(dir, 'run-report', { slug: 'a', status: 'merged' }).error, /running, done or blocked/);
});

test('board shows status and task progress per spec, read from the worktree once it exists', () => {
  const { dir } = trackedRepo();
  const working = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'working' }]);
  const idle = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'done', status: 'idle' }]);
  const board = (env, inp = { slugs: ['12-csv', 'later'], queued: ['later'] }) => run(dir, 'board', inp, env).result;
  run(dir, 'run-report', { slug: '12-csv', status: 'running', session: 's-1' });
  let b = board(working);
  assert.deepStrictEqual(b.rows.map((r) => [r.slug, r.status, r.done, r.total, r.current]), [
    ['12-csv', 'running', 0, 3, 'T-1 Docker compose'], ['later', 'queued', null, null, ''],
  ]);
  assert.deepStrictEqual(b.progress, { '12-csv': 0 });
  assert.deepStrictEqual(b.table.split('\n'), [
    '| Spec | Status | Tasks | PR / reason |', '|---|---|---|---|',
    '| 12-csv | running | 0/3 · T-1 Docker compose |  |', '| later | queued | – |  |',
  ]);
  const wt = run(dir, 'worktree', { slug: '12-csv' }).result.path;
  const tasksFile = path.join(wt, '.tdd-flow/features/12-csv/tasks.md');
  fs.writeFileSync(tasksFile, TASKS.replace('[ ] T-1', '[x] T-1').replace('[ ] T-2', '[x] T-2'));
  assert.strictEqual(board(working).rows[0].current, 'T-20 Later');
  fs.writeFileSync(tasksFile, TASKS.replace(/\[ \]/g, '[x]'));
  assert.strictEqual(board(working).rows[0].current, 'simplify / review / PR');
  b = board(idle);
  assert.strictEqual(b.rows[0].status, 'stalled');
  assert.match(b.table, /\| 12-csv \| stalled \| 3\/3 \| session is done without a report · `claude attach s-1` \|/);
  run(dir, 'run-report', { slug: '12-csv', status: 'done', prUrl: 'https://github.com/o/r/pull/7' });
  assert.match(board(idle).table, /\| 12-csv \| done \| 3\/3 \| https:\/\/github.com\/o\/r\/pull\/7 \|/);
  assert.deepStrictEqual(run(dir, 'board', {}, idle).result.rows.map((r) => r.slug), ['12-csv']); // worktree + run file, once
});

test('board without slugs reports that nothing ran yet', () => {
  const { dir } = trackedRepo();
  assert.match(run(dir, 'board', {}).error, /no specs to show/);
});

test('board without slugs leaves out done runs whose worktree is gone, but shows them when named', () => {
  const { dir } = trackedRepo();
  const env = fakeClaude([]);
  run(dir, 'run-report', { slug: '22-old', status: 'done', prUrl: 'https://github.com/o/r/pull/22' });
  run(dir, 'run-report', { slug: '23-blocked', status: 'blocked', details: 'red baseline' });
  run(dir, 'run-report', { slug: '12-csv', status: 'done', prUrl: 'https://github.com/o/r/pull/7' });
  run(dir, 'worktree', { slug: '12-csv' });
  assert.deepStrictEqual(run(dir, 'board', {}, env).result.rows.map((r) => [r.slug, r.status]), [['12-csv', 'done'], ['23-blocked', 'blocked']]);
  assert.deepStrictEqual(run(dir, 'board', { slugs: ['22-old'] }, env).result.rows.map((r) => [r.slug, r.status]), [['22-old', 'done']]);
});

test('runs-wait returns when a running spec ticks a task, with a baseline from the first poll for unknown slugs', () => {
  const { dir } = trackedRepo();
  const env = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'working' }]);
  run(dir, 'run-report', { slug: '12-csv', status: 'running', session: 's-1' });
  const wt = run(dir, 'worktree', { slug: '12-csv' }).result.path;
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/tasks.md'), TASKS.replace('[ ] T-1', '[x] T-1'));
  const running = [{ slug: '12-csv', attach: 'claude attach s-1' }];
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], progress: { '12-csv': 0 } }, env).result,
    { finished: [], running, progressed: ['12-csv'], progress: { '12-csv': 1 } });
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], progress: { '12-csv': 1 }, maxMinutes: 0.005 }, env).result,
    { finished: [], running, timedOut: true, progress: { '12-csv': 1 } });
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], maxMinutes: 0.005 }, env).result,
    { finished: [], running, timedOut: true, progress: { '12-csv': 1 } });
  // A caller that passes the stale map again (a shell loop) waits for the next tick instead of spinning.
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], progress: { '12-csv': 0 }, maxMinutes: 0.005 }, env).result,
    { finished: [], running, timedOut: true, progress: { '12-csv': 1 } });
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/tasks.md'), TASKS.replace('[ ] T-1', '[x] T-1').replace('[ ] T-2', '[x] T-2'));
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], progress: { '12-csv': 0 } }, env).result,
    { finished: [], running, progressed: ['12-csv'], progress: { '12-csv': 2 } });
  // A reset tasks.md lowers the count: the remembered 2 is stale, the next tick is reported again.
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/tasks.md'), TASKS);
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], progress: { '12-csv': 2 }, maxMinutes: 0.005 }, env).result,
    { finished: [], running, timedOut: true, progress: { '12-csv': 0 } });
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/tasks.md'), TASKS.replace('[ ] T-1', '[x] T-1'));
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], progress: { '12-csv': 0 } }, env).result,
    { finished: [], running, progressed: ['12-csv'], progress: { '12-csv': 1 } });
});

test('board leaves out worktrees that are not on a feature/<slug> branch', () => {
  const { dir, g } = trackedRepo();
  run(dir, 'worktree', { slug: '12-csv' });
  g('worktree', 'add', '-q', '-b', 'fix/web-deps', '.claude/worktrees/web-deps');
  assert.deepStrictEqual(run(dir, 'board', {}, fakeClaude([])).result.rows.map((r) => r.slug), ['12-csv']);
});

test('status returns no rows outside a repo and in a repo with no spec run, and never throws', () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  assert.deepStrictEqual(run(plain, 'status', {}, fakeClaude([])), { ok: true, shape: '', result: { rows: [], paneSeen: false }, shapeHash: hashOf('') });
  assert.deepStrictEqual(run(trackedRepo().dir, 'status', {}, fakeClaude([])).result, { rows: [], paneSeen: false });
});

test('status rows carry phase, task, issue URL, title, session and decision, from the main checkout and a worktree', () => {
  const { dir } = trackedRepo();
  const env = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'working' }]);
  run(dir, 'run-report', { slug: '12-csv', status: 'running', session: 's-1' });
  const at = JSON.parse(fs.readFileSync(path.join(dir, '.git/tdd-flow/runs/12-csv.json'), 'utf8')).at;
  const wt = run(dir, 'worktree', { slug: '12-csv' }).result.path;
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/spec.md'), `# CSV export\n\n${SPEC}`);
  const stateFile = path.join(wt, '.tdd-flow/state.json');
  fs.writeFileSync(stateFile, '{"feature":"12-csv","phase":"GREEN","task":"T-2"}\n');
  const row = (from = dir, e = env) => run(from, 'status', {}, e).result.rows[0];
  assert.deepStrictEqual(row(), {
    slug: '12-csv', status: 'running', done: 0, total: 3, current: 'T-1 Docker compose', prUrl: '', details: '',
    attach: 'claude attach s-1', conflicts: [], task: 'T-2', phase: 'GREEN', issueUrl: 'https://github.com/o/r/issues/12',
    title: 'CSV export', session: 'csv-export-flow', sessionState: 'working', at, position: 1, issueNumber: 12, prNumber: null,
  });
  assert.deepStrictEqual(row(wt), row()); // called from the worktree: the same rows
  fs.writeFileSync(stateFile, '{"feature":"12-csv","phase":"IDLE","task":"T-2"}\n');
  assert.strictEqual(row().phase, 'review'); // IDLE while the spec runs with open tasks
  fs.rmSync(stateFile);
  assert.deepStrictEqual([row().phase, row().task], ['', '']);
  // A Source that is not a URL gives no issue link.
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/spec.md'), SPEC.replace(/Source: .*/, 'Source: prompt text'));
  assert.deepStrictEqual([row().issueUrl, row().title], ['', '']);
  const decision = { id: 'Q-2', question: 'Keep the old export?', recommendation: 'Keep it', options: ['Keep it', 'Drop it'], tasks: ['T-2'] };
  run(dir, 'run-report', { slug: '12-csv', status: 'blocked', session: 's-1', details: 'needs a decision', decision });
  fs.writeFileSync(stateFile, '{"feature":"12-csv","phase":"IDLE","task":"T-2"}\n');
  const idle = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'done', status: 'idle' }]);
  const blocked = row(dir, idle);
  assert.deepStrictEqual(blocked.decision, decision);
  assert.deepStrictEqual([blocked.status, blocked.phase, blocked.sessionState, blocked.details], ['blocked', '', 'done', 'needs a decision']);
});

test('a blocked run whose session works again is running, not blocked (restarted by hand or resumed)', () => {
  const { dir } = trackedRepo();
  run(dir, 'run-report', { slug: '12-csv', status: 'blocked', session: 's-1', details: 'T-5 GREEN full suite red' });
  const working = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'working' }]);
  const stateOf = () => run(dir, 'status', { slugs: ['12-csv'] }, working).result.rows[0].status;
  // Just reported: the session is still finishing its turn, so it stays blocked.
  assert.strictEqual(stateOf(), 'blocked');
  // Reported long ago and the session works again: running.
  age(dir, '12-csv', 5);
  assert.strictEqual(stateOf(), 'running');
});

test('a starting run shows only a session started after it: never the previous run\'s, also once stalled', () => {
  const { dir } = trackedRepo();
  const wt = run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).result.path;
  const session = (id, name, state, minutesFromNow) => ({ id, kind: 'background', name, state, cwd: wt, startedAt: Date.now() + minutesFromNow * 60000 });
  const old = session('s-0', 'old-run', 'done', -30);
  const row = (...sessions) => run(dir, 'status', { slugs: ['12-csv'] }, fakeClaude(sessions)).result.rows[0];
  const shown = (r) => [r.status, r.attach, r.session, r.sessionState];
  // During the grace: the previous run's session is not offered; the new one is, once it works, though the old one is listed first.
  assert.deepStrictEqual(shown(row(old)), ['starting', '', '', '']);
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], maxMinutes: 0.005 }, fakeClaude([old])).result.running, [{ slug: '12-csv' }]);
  assert.deepStrictEqual(shown(row(old, session('s-1', 'new-run', 'working', 1))), ['running', 'claude attach s-1', 'new-run', 'working']);
  // After the grace: the new session that went idle before its first report (it asked something) can be attached to.
  age(dir, '12-csv', 5);
  const asked = row(old, session('s-1', 'new-run', 'blocked', -4));
  assert.deepStrictEqual(shown(asked), ['stalled', 'claude attach s-1', 'new-run', 'blocked']);
  assert.strictEqual(asked.details, 'session is blocked without a report');
  // Only the previous run's session: the new one never started, nothing to attach to.
  const never = row(old);
  assert.deepStrictEqual(shown(never), ['stalled', '', '', '']);
  assert.strictEqual(never.details, 'session did not start within 90 s');
});

test('specs skips a spec that is starting, also when named, and lists it again after the grace', () => {
  const { dir } = trackedRepo();
  const none = fakeClaude([]);
  run(dir, 'worktree', { slug: '12-csv' }, none);
  for (const inp of [{}, { slugs: ['12-csv'] }]) {
    const r = run(dir, 'specs', inp, none).result;
    assert.deepStrictEqual(r.runnable.map((s) => s.slug), []);
    assert.deepStrictEqual(r.skipped.filter((s) => s.slug === '12-csv').map((s) => s.why), ['is starting: its session is not working yet']);
  }
  age(dir, '12-csv', 5);
  assert.deepStrictEqual(run(dir, 'specs', {}, none).result.runnable.map((s) => s.slug), ['12-csv']);
});

test('a spec whose worktree exists but whose session has not reported yet is starting, then stalled after the grace', () => {
  const { dir } = trackedRepo();
  const none = fakeClaude([]);
  run(dir, 'worktree', { slug: '12-csv' }, none);
  assert.strictEqual(runFile(dir, '12-csv').status, 'starting');
  assert.strictEqual(run(dir, 'status', { slugs: ['12-csv'] }, none).result.rows[0].status, 'starting');
  assert.match(run(dir, 'board', { slugs: ['12-csv'] }, none).result.table, /\| 12-csv \| starting \|/);
  age(dir, '12-csv', 5);
  const r = run(dir, 'board', { slugs: ['12-csv'] }, none).result.rows[0];
  assert.deepStrictEqual([r.status, r.details], ['stalled', 'session did not start within 90 s']);
});

test('a starting run is running once its session works, and starting while only the previous idle session is found', () => {
  const { dir } = trackedRepo();
  const wt = run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).result.path;
  const at = (state) => fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state, cwd: wt }]);
  assert.strictEqual(run(dir, 'status', { slugs: ['12-csv'] }, at('working')).result.rows[0].status, 'running');
  assert.strictEqual(run(dir, 'status', { slugs: ['12-csv'] }, at('done')).result.rows[0].status, 'starting');
});

test('a running run inside the grace whose session is not listed yet is starting; with a done session it is stalled', () => {
  const { dir } = trackedRepo();
  run(dir, 'run-report', { slug: '12-csv', status: 'running', session: 's-1' });
  assert.strictEqual(run(dir, 'board', { slugs: ['12-csv'] }, fakeClaude([])).result.rows[0].status, 'starting');
  const done = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'done' }]);
  assert.strictEqual(run(dir, 'board', { slugs: ['12-csv'] }, done).result.rows[0].status, 'stalled');
});

/** A tracked repo whose stack.md declares `shared paths: <paths>`, with storage/ ignored, committed. */
function sharedRepo(paths) {
  const r = trackedRepo();
  fs.appendFileSync(path.join(r.dir, '.gitignore'), 'storage/\n');
  fs.appendFileSync(path.join(r.dir, '.tdd-flow/stack.md'), `shared paths: ${paths}\n`);
  r.g('commit', '-qam', 'shared paths');
  return r;
}

test('worktree copies the ignored env files of the main checkout, once, and never over a file or a tracked one', () => {
  const { dir, g, write } = trackedRepo();
  write('.gitignore', '.env\n.env.local\nbuild/\n');
  write('apps/web/keep.txt', 'x\n');
  write('.env.example', 'A=\n');
  g('add', '-A');
  g('commit', '-qm', 'app');
  write('.env', 'DATABASE_URL=main\n');
  write('apps/web/.env.local', 'B=1\n');
  write('build/.env', 'C=1\n');
  const r = run(dir, 'worktree', { slug: '12-csv' }).result;
  const wt = (p) => path.join(r.path, p);
  assert.deepStrictEqual(r.notes, ['copied .env from the main checkout', 'copied apps/web/.env.local from the main checkout']);
  assert.deepStrictEqual([fs.readFileSync(wt('.env'), 'utf8'), fs.readFileSync(wt('apps/web/.env.local'), 'utf8'), fs.existsSync(wt('build'))], ['DATABASE_URL=main\n', 'B=1\n', false]);
  assert.strictEqual(execFileSync('git', ['status', '--porcelain'], { cwd: r.path }).toString(), '');
  fs.writeFileSync(wt('.env'), 'DATABASE_URL=own\n');
  fs.rmSync(wt('apps/web/.env.local'));
  assert.deepStrictEqual(run(dir, 'worktree', { slug: '12-csv' }).result.notes, ['copied apps/web/.env.local from the main checkout']);
  assert.strictEqual(fs.readFileSync(wt('.env'), 'utf8'), 'DATABASE_URL=own\n');
});

test('worktree links each shared path to the main checkout, excludes it, and keeps the worktree clean', () => {
  const { dir, write } = sharedRepo('./storage/postgres/, storage//uploads');
  write('storage/postgres/PG_VERSION', '18\n');
  const r = run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).result;
  assert.deepStrictEqual(r.shared, [{ path: 'storage/postgres', linked: true }, { path: 'storage/uploads', linked: true }]);
  assert.strictEqual(fs.realpathSync(path.join(r.path, 'storage/postgres')), fs.realpathSync(path.join(dir, 'storage/postgres')));
  assert.strictEqual(fs.readFileSync(path.join(r.path, 'storage/postgres/PG_VERSION'), 'utf8'), '18\n');
  assert.deepStrictEqual(r.notes, ['created storage/uploads in the main checkout']);
  assert.match(fs.readFileSync(path.join(dir, '.git/info/exclude'), 'utf8'), /^\/storage\/postgres$/m);
  assert.strictEqual(execFileSync('git', ['-C', r.path, 'status', '--porcelain']).toString(), '');
  // Second call: nothing to do. A reused worktree without the link gets it.
  assert.deepStrictEqual(run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).result.shared.map((s) => s.linked), [false, false]);
  fs.unlinkSync(path.join(r.path, 'storage/uploads'));
  assert.deepStrictEqual(run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).result.shared.map((s) => s.linked), [false, true]);
});

test('worktree keeps a hand-made link, replaces a wrong one and an empty directory, and refuses a directory with data', () => {
  const { dir, write } = sharedRepo('storage/postgres');
  write('storage/postgres/PG_VERSION', '18\n');
  const wt = run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).result.path;
  const link = path.join(wt, 'storage/postgres');
  const again = () => run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([]));
  // Made by hand before 0.29.0: a relative link to the same directory.
  fs.unlinkSync(link);
  fs.symlinkSync('../../../../storage/postgres', link);
  assert.deepStrictEqual(again().result.shared, [{ path: 'storage/postgres', linked: false }]);
  assert.strictEqual(fs.readlinkSync(link), '../../../../storage/postgres');
  // A link to somewhere else, and an empty directory: replaced.
  fs.unlinkSync(link);
  fs.symlinkSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-other-')), link);
  assert.deepStrictEqual(again().result.shared, [{ path: 'storage/postgres', linked: true }]);
  fs.unlinkSync(link);
  fs.mkdirSync(link);
  assert.deepStrictEqual(again().result.shared, [{ path: 'storage/postgres', linked: true }]);
  assert.strictEqual(fs.realpathSync(link), fs.realpathSync(path.join(dir, 'storage/postgres')));
  // A directory with data of its own: refused, nothing deleted.
  fs.unlinkSync(link);
  fs.mkdirSync(link);
  fs.writeFileSync(path.join(link, 'PG_VERSION'), 'own\n');
  const out = again();
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /storage\/postgres in the worktree holds data of its own; move it away, then run again/);
  assert.strictEqual(fs.readFileSync(path.join(link, 'PG_VERSION'), 'utf8'), 'own\n');
});

test('shared paths that are absolute, leave the repo, sit in tool dirs or are tracked are rejected', () => {
  const cases = [['/srv/x', /absolute/], ['../x', /contains \.\./], ['.git/x', /inside \.git/], ['.tdd-flow/x', /inside \.tdd-flow/],
    ['.claude/worktrees/x', /inside \.claude\/worktrees/], ['src/tracked.js', /tracked by git/]];
  for (const [p, why] of cases) {
    const { dir, write, g } = sharedRepo(p);
    write('src/tracked.js', 'x\n');
    g('add', 'src/tracked.js');
    g('commit', '-qm', 'tracked');
    const out = run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([]));
    assert.strictEqual(out.ok, false, p);
    assert.match(out.error, new RegExp(`shared path ${esc(p)}: ${why.source}`), p);
  }
});

test('worktree names every rejected shared path', () => {
  const { dir } = sharedRepo('/srv/x, ../y');
  assert.match(run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).error, /shared path \/srv\/x: absolute; shared path \.\.\/y: contains \.\./);
});

test('a tracked shared path is reported by worktree and autopilot-check only: status and board do not ask git about it', () => {
  const { dir, write, g } = sharedRepo('src/tracked.js');
  write('src/tracked.js', 'x\n');
  g('add', 'src/tracked.js');
  g('commit', '-qm', 'tracked');
  run(dir, 'run-report', { slug: '12-csv', status: 'blocked', details: 'x' });
  // A `git` first on PATH that logs its arguments and runs the real one.
  const real = execFileSync('which', ['git']).toString().trim();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gitlog-')), 'log');
  const wrapper = fakeBin('git', `echo "$@" >> "${log}"\nexec "${real}" "$@"`);
  const env = { ...fakeClaude([]), PATH: `${path.dirname(wrapper)}:${process.env.PATH}` };
  assert.strictEqual(run(dir, 'status', {}, env).ok, true);
  assert.strictEqual(run(dir, 'board', { slugs: ['12-csv'] }, env).ok, true);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /ls-files.*src\/tracked\.js/);
  assert.match(run(dir, 'worktree', { slug: '12-csv' }, env).error, /shared path src\/tracked\.js: tracked by git/);
  assert.match(fs.readFileSync(log, 'utf8'), /ls-files.*src\/tracked\.js/);
  const check = autopilotCheck(dir, { runnable: 1 }, { settings: { permissions: { defaultMode: 'auto' } }, env: { TDD_FLOW_DOCKER_BIN: fakeBin('docker', 'exit 0') } });
  assert.deepStrictEqual([check.ok, check.check('shared paths').status], [false, 'fail']);
  assert.match(check.check('shared paths').details, /src\/tracked\.js: tracked by git/);
});

/** Sets (or, for '', removes) the `shared paths:` line of stack.md and commits. */
function declare(dir, g, paths) {
  const f = path.join(dir, '.tdd-flow/stack.md');
  const rest = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l && !l.startsWith('shared paths:'));
  fs.writeFileSync(f, [...rest, ...(paths ? [`shared paths: ${paths}`] : [])].join('\n') + '\n');
  g('commit', '-qam', `shared paths: ${paths || 'none'}`);
}
const excludeLines = (dir) => fs.readFileSync(path.join(dir, '.git/info/exclude'), 'utf8').split('\n');
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

test('a path removed from shared paths loses its exclude line and its links in every worktree', () => {
  const { dir, write, g } = sharedRepo('storage, storage-old, storage/x'); // storage/x is dropped as nested
  write('storage/PG_VERSION', '18\n');
  fs.appendFileSync(path.join(dir, '.git/info/exclude'), '/mine\n/storage/keep\n');
  const env = fakeClaude([]);
  const wt = (slug) => run(dir, 'worktree', { slug }, env).result;
  const a = wt('12-csv').path;
  const b = wt('13-other').path;
  assert.deepStrictEqual([isLink(path.join(a, 'storage')), isLink(path.join(b, 'storage')), isLink(path.join(b, 'storage-old'))], [true, true, true]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.git/tdd-flow/shared-paths.json'), 'utf8')), { declared: ['storage', 'storage-old'], removed: [], excluded: ['storage', 'storage-old'] });

  declare(dir, g, 'storage-old');
  // Every worktree loses the link at once: without the exclude line git would show it as a new file there.
  assert.deepStrictEqual(wt('12-csv').notes, ['removed the link storage (no longer a shared path)', 'removed the link storage in .claude/worktrees/13-other (no longer a shared path)']);
  assert.ok(!fs.existsSync(path.join(a, 'storage')));
  assert.strictEqual(execFileSync('git', ['-C', b, 'status', '--porcelain']).toString(), '');
  assert.strictEqual(isLink(path.join(a, 'storage-old')), true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'storage/PG_VERSION'), 'utf8'), '18\n');
  assert.ok(!excludeLines(dir).includes('/storage'));
  for (const kept of ['/storage-old', '/storage/keep', '/mine']) assert.ok(excludeLines(dir).includes(kept), kept);
  assert.deepStrictEqual([isLink(path.join(b, 'storage')), isLink(path.join(b, 'storage-old'))], [false, true]);
  assert.deepStrictEqual(wt('13-other').notes, []);
  // Declared again: linked and excluded again.
  declare(dir, g, 'storage, storage-old');
  assert.deepStrictEqual(wt('12-csv').shared, [{ path: 'storage', linked: true }, { path: 'storage-old', linked: false }]);
  assert.ok(excludeLines(dir).includes('/storage'));
});

test('cleanup leaves what it did not make: a missing path, a directory, a link elsewhere, a line of the user, a broken record', () => {
  const { dir, write, g } = sharedRepo('storage');
  write('storage/PG_VERSION', '18\n');
  const env = fakeClaude([]);
  const wt = () => run(dir, 'worktree', { slug: '12-csv' }, env);
  const a = wt().result.path;
  const at = path.join(a, 'storage');
  // Declared while its exclude line was already there and not recorded: the user's line, kept when the path goes.
  fs.appendFileSync(path.join(dir, '.git/info/exclude'), '/uploads\n');
  declare(dir, g, 'storage, uploads');
  wt();
  declare(dir, g, '');
  assert.deepStrictEqual(wt().result.notes, ['removed the link storage (no longer a shared path)', 'removed the link uploads (no longer a shared path)']);
  assert.ok(excludeLines(dir).includes('/uploads'));
  assert.ok(!excludeLines(dir).includes('/storage'));
  // Nothing at the path, a directory with data, a link elsewhere: each call works and deletes nothing.
  assert.deepStrictEqual(wt().result.notes, []);
  fs.mkdirSync(at);
  fs.writeFileSync(path.join(at, 'own'), 'x\n');
  assert.deepStrictEqual([wt().ok, fs.readFileSync(path.join(at, 'own'), 'utf8')], [true, 'x\n']);
  fs.rmSync(at, { recursive: true });
  fs.symlinkSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-other-')), at);
  assert.deepStrictEqual([wt().ok, isLink(at)], [true, true]);
  // A record that is not JSON counts as none.
  const record = path.join(dir, '.git/tdd-flow/shared-paths.json');
  fs.writeFileSync(record, 'not json');
  declare(dir, g, 'storage-new');
  assert.strictEqual(wt().ok, true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(record, 'utf8')), { declared: ['storage-new'], removed: [], excluded: ['storage-new'] });
});

test('cleanup of a removed nested path works when its parent in the worktree is a file', () => {
  const { dir, g } = sharedRepo('data/db');
  const env = fakeClaude([]);
  const a = run(dir, 'worktree', { slug: '12-csv' }, env).result.path;
  declare(dir, g, '');
  fs.rmSync(path.join(a, 'data'), { recursive: true });
  fs.writeFileSync(path.join(a, 'data'), 'a file now\n');
  const out = run(dir, 'worktree', { slug: '12-csv' }, env);
  assert.strictEqual(out.ok, true, out.error);
  assert.deepStrictEqual(out.result.notes, []);
});

test('worktree writes through an exclude file that is a link, and keeps it a link', () => {
  const { dir } = sharedRepo('storage');
  const real = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-exclude-')), 'exclude');
  fs.writeFileSync(real, '/mine\n');
  fs.rmSync(path.join(dir, '.git/info/exclude'), { force: true });
  fs.symlinkSync(real, path.join(dir, '.git/info/exclude'));
  assert.strictEqual(run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).ok, true);
  assert.strictEqual(isLink(path.join(dir, '.git/info/exclude')), true);
  assert.deepStrictEqual(fs.readFileSync(real, 'utf8').split('\n').filter(Boolean), ['/mine', '/.claude/worktrees/', '/.tdd-flow/state.json', '/storage']);
});

test('worktree calls take turns on the exclude file: a held lock stops the call, a dead or stale one is taken over', () => {
  const { dir } = sharedRepo('storage');
  const env = { ...fakeClaude([]), TDD_FLOW_LOCK_WAIT_MS: '300' };
  const lock = path.join(dir, '.git/tdd-flow/exclude.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '1');
  const held = run(dir, 'worktree', { slug: '12-csv' }, env);
  assert.strictEqual(held.ok, false);
  assert.match(held.error, /exclude\.lock is held by another tdd-flow call; if none runs, delete it/);
  assert.ok(!excludeLines(dir).includes('/storage'));
  // Left behind by a call that died: its process is gone (taken over at once), or the lock is older than a minute.
  fs.writeFileSync(lock, '99999999');
  const t0 = Date.now();
  assert.strictEqual(run(dir, 'worktree', { slug: '12-csv' }, { ...env, TDD_FLOW_LOCK_WAIT_MS: '20000' }).ok, true);
  assert.ok(Date.now() - t0 < 10000, 'a dead holder is not waited for');
  assert.ok(excludeLines(dir).includes('/storage'));
  assert.ok(!fs.existsSync(lock));
  fs.writeFileSync(lock, '1');
  const old = new Date(Date.now() - 5 * 60000);
  fs.utimesSync(lock, old, old);
  assert.strictEqual(run(dir, 'worktree', { slug: '12-csv' }, env).ok, true);
  assert.ok(!fs.existsSync(lock));
  assert.deepStrictEqual(fs.readdirSync(path.dirname(lock)).filter((f) => f.startsWith('exclude.lock')), []);
  // A call that fails inside the locked part leaves no lock, and never deletes a lock that is not its own.
  fs.writeFileSync(lock, '1');
  run(dir, 'worktree', { slug: '12-csv' }, env);
  assert.strictEqual(fs.readFileSync(lock, 'utf8'), '1');
});

test('removing a worktree leaves the shared data in the main checkout', () => {
  const { dir, write } = sharedRepo('storage/postgres');
  write('storage/postgres/PG_VERSION', '18\n');
  const wt = run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).result.path;
  execFileSync('git', ['-C', dir, 'worktree', 'remove', wt]);
  assert.ok(!fs.existsSync(wt));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'storage/postgres/PG_VERSION'), 'utf8'), '18\n');
});

test('runs-wait keeps waiting on a starting spec and returns it as stalled when the grace ends', () => {
  const { dir } = trackedRepo();
  const none = fakeClaude([]);
  run(dir, 'worktree', { slug: '12-csv' }, none);
  const t = run(dir, 'runs-wait', { slugs: ['12-csv'], maxMinutes: 0.005 }, none).result;
  assert.deepStrictEqual([t.finished, t.running, t.timedOut], [[], [{ slug: '12-csv' }], true]);
  age(dir, '12-csv', 5);
  const r = run(dir, 'runs-wait', { slugs: ['12-csv'] }, none).result;
  assert.deepStrictEqual(r.finished.map((f) => [f.slug, f.status]), [['12-csv', 'stalled']]);
});

test('worktree records starting, but keeps a done run, a decision, a young running run and a working session', () => {
  const { dir } = trackedRepo();
  const none = fakeClaude([]);
  const keeps = (report, env) => {
    run(dir, 'run-report', { slug: '12-csv', ...report });
    const before = runFile(dir, '12-csv');
    run(dir, 'worktree', { slug: '12-csv' }, env);
    assert.deepStrictEqual(runFile(dir, '12-csv'), before, JSON.stringify(report));
  };
  keeps({ status: 'done', prUrl: 'https://github.com/o/r/pull/7' }, none);
  keeps({ status: 'running', session: 's-1' }, none);
  keeps({ status: 'running', session: 's-1' }, failingClaude());
  keeps({ status: 'blocked', session: 's-1', details: 'tests fail' }, fakeClaude([{ id: 's-1', kind: 'background', name: 'x', state: 'working' }]));
  keeps({ status: 'blocked', session: 's-1', details: 'tests fail' }, failingClaude());
  keeps({ status: 'blocked', session: 's-1', details: 'needs a decision', decision: Q2_DECISION }, none); // answer-decision restarts it
  const replaced = (report, env, minutes = 0) => {
    run(dir, 'run-report', { slug: '12-csv', ...report });
    if (minutes) age(dir, '12-csv', minutes);
    run(dir, 'worktree', { slug: '12-csv' }, env);
    assert.strictEqual(runFile(dir, '12-csv').status, 'starting', JSON.stringify(report));
  };
  replaced({ status: 'blocked', session: 's-1', details: 'tests fail' }, none);
  // Stalled (running, the session gone after the grace): the autopilot starts it again, so it is starting meanwhile.
  replaced({ status: 'running', session: 's-1' }, none, 5);
  replaced({ status: 'running', session: 's-1' }, fakeClaude([{ id: 's-1', kind: 'background', name: 'x', state: 'done' }]), 5);
  keeps({ status: 'running', session: 's-1' }, failingClaude());
});

test('status with pane writes a heartbeat; board and runs-wait say paneOpen while it is younger than 60 s', () => {
  const { dir } = trackedRepo();
  const env = fakeClaude([]);
  run(dir, 'run-report', { slug: '12-csv', status: 'done', prUrl: 'https://github.com/o/r/pull/7' });
  assert.strictEqual(run(dir, 'board', { slugs: ['12-csv'] }, env).result.paneOpen, undefined);
  assert.strictEqual(run(dir, 'status', {}, env).result.paneSeen, false);
  assert.strictEqual(fs.existsSync(path.join(dir, '.git/tdd-flow/pane.json')), false); // only with pane: true
  assert.strictEqual(run(dir, 'status', { pane: true }, env).result.paneSeen, true);
  assert.ok(Date.now() - Date.parse(JSON.parse(fs.readFileSync(path.join(dir, '.git/tdd-flow/pane.json'), 'utf8')).at) < 5000);
  assert.strictEqual(run(dir, 'board', { slugs: ['12-csv'] }, env).result.paneOpen, true);
  assert.strictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'] }, env).result.paneOpen, true);
  assert.strictEqual(run(dir, 'status', {}, env).result.paneSeen, true);
  fs.writeFileSync(path.join(dir, '.git/tdd-flow/pane.json'), JSON.stringify({ at: new Date(Date.now() - 61000).toISOString() }));
  assert.strictEqual(run(dir, 'board', { slugs: ['12-csv'] }, env).result.paneOpen, undefined);
  assert.strictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'] }, env).result.paneOpen, undefined);
});

test('runs-wait with ticks: false returns only when a run finishes, not on a ticked task', () => {
  const { dir } = trackedRepo();
  const env = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'working' }]);
  run(dir, 'run-report', { slug: '12-csv', status: 'running', session: 's-1' });
  const wt = run(dir, 'worktree', { slug: '12-csv' }).result.path;
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/tasks.md'), TASKS.replace('[ ] T-1', '[x] T-1'));
  const running = [{ slug: '12-csv', attach: 'claude attach s-1' }];
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], progress: { '12-csv': 0 }, ticks: false, maxMinutes: 0.005 }, env).result,
    { finished: [], running, timedOut: true, progress: { '12-csv': 1 } });
  run(dir, 'run-report', { slug: '12-csv', status: 'done', prUrl: 'https://github.com/o/r/pull/7' });
  assert.deepStrictEqual(run(dir, 'runs-wait', { slugs: ['12-csv'], ticks: false }, env).result.finished.map((f) => f.status), ['done']);
});

test('worktree writes state.json (IDLE, first open task) into a new worktree', () => {
  const { dir } = trackedRepo();
  const tasks = TASKS.replace('[ ] T-1', '[x] T-1');
  fs.writeFileSync(path.join(dir, '.tdd-flow/features/12-csv/tasks.md'), tasks);
  execFileSync('git', ['commit', '-qam', 'tick'], { cwd: dir });
  const wt = run(dir, 'worktree', { slug: '12-csv' }).result.path;
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(wt, '.tdd-flow/state.json'), 'utf8')), { feature: '12-csv', phase: 'IDLE', task: 'T-2' });
  assert.strictEqual(execFileSync('git', ['status', '--porcelain'], { cwd: wt }).toString(), ''); // excluded, never committed
  // A reused worktree keeps the state.json its session wrote.
  fs.writeFileSync(path.join(wt, '.tdd-flow/state.json'), '{"feature":"12-csv","phase":"RED","task":"T-2"}\n');
  run(dir, 'worktree', { slug: '12-csv' });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wt, '.tdd-flow/state.json'), 'utf8')).phase, 'RED');
});

test('specTitle takes the # heading, else the first sentence of the Goal', () => {
  assert.strictEqual(specTitle('# CSV export\n\n- Status: approved\n\n## Goal\n\nX.'), 'CSV export');
  assert.strictEqual(specTitle('- Status: approved\n\n## Goal\n\nUsers export the report as CSV. It has a header.\n\n## Context\n'), 'Users export the report as CSV.');
  assert.strictEqual(specTitle(`## Goal\n\n${'a'.repeat(100)}`), `${'a'.repeat(79)}…`);
  assert.strictEqual(specTitle('- Status: draft\n'), '');
});

// Shapes taken from real specs: suffixed ids, a note after a verify command, a verify list under one "Verify" line.
const SUFFIXED_SPEC = `- Status: approved

### AC-1 Mailpit in compose (setup task)
- **Given** compose
- **When** mailpit is added
- **Then** it is valid
- **Verify:** \`t=$(sed -n 1p compose.yaml) && [ -n "$t" ]\` (passes only after T-2)

### AC-2a Migration tables
- **Given** the schema
- **When** migrated
- **Then** tables exist
- **Verify** (from the repo root, each exits 0):
  - \`cd apps/backend && ./mvnw -B -q compile\`
  - \`grep -q '^springdoc:' application.yml\`

### AC-8b Unique ICO per tenant
- **Given** two customers
- **When** the same ICO is used
- **Then** the second is rejected
`;

test('parseSpec reads suffixed ids, drops notes after verify commands and reads verify lists', () => {
  const s = parseSpec(SUFFIXED_SPEC);
  assert.deepStrictEqual(Object.keys(s.crit), ['AC-1', 'AC-2a', 'AC-8b']);
  assert.deepStrictEqual(s.crit['AC-1'].verify, [{ command: 't=$(sed -n 1p compose.yaml) && [ -n "$t" ]', manual: false }]);
  assert.deepStrictEqual(s.crit['AC-2a'].verify.map((v) => v.command), ['cd apps/backend && ./mvnw -B -q compile', "grep -q '^springdoc:' application.yml"]);
  assert.strictEqual(s.text(s.crit['AC-2a']), 'Migration tables: Given the schema When migrated Then tables exist');
  assert.strictEqual(s.text(s.crit['AC-8b']), 'Unique ICO per tenant: Given two customers When the same ICO is used Then the second is rejected');
});

test('parseTasks and parseTaskTable read suffixed ids and do not split AC-2 from AC-2a', () => {
  const t = parseTasks('- [ ] T-2 Migration V5 (AC-2a, AC-8b)\n- [ ] T-3 Other (AC-2)\n');
  assert.deepStrictEqual(t.map((x) => [x.id, x.title, x.refs.join(',')]), [['T-2', 'Migration V5', 'AC-2a,AC-8b'], ['T-3', 'Other', 'AC-2']]);
  assert.deepStrictEqual(parseTaskTable('| ID | Task | Kind | ACs |\n|---|---|---|---|\n| T-2 | M | tdd | AC-2a, EC-3b |\n')['T-2'].refs, ['AC-2a', 'EC-3b']);
});

test('commit does not mark the spec implemented while tasks.md has open tasks, but still commits', () => {
  const { dir, g, read, write } = trackedRepo();
  g('switch', '-q', '-c', 'feature/12-csv');
  write('a.js', 'x\n');
  const spec = '.tdd-flow/features/12-csv/spec.md';
  const tasks = '.tdd-flow/features/12-csv/tasks.md';
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-1', files: ['a.js', spec, tasks], tick: { file: tasks, task: 'T-1' },
    specStatus: { file: spec, value: 'implemented' } });
  assert.strictEqual(r.result.committed, true);
  assert.strictEqual(r.result.specStatus, undefined);
  assert.match(r.result.specStatusSkipped, /2 task\(s\) still open in tasks.md \(T-2, T-20\)/);
  assert.match(read(spec), /Status: approved/);
});

test('plan gives criteria only to the tasks the run reaches and reports taskCount and openIds', () => {
  const { dir, write } = repo();
  write('.tdd-flow/features/12-csv/tasks.md', TASKS.replace('[ ] T-1 ', '[x] T-1 '));
  const one = run(dir, 'plan', { maxTasks: 1 }).result;
  assert.strictEqual(one.taskCount, 3);
  assert.deepStrictEqual(one.openIds, ['T-2', 'T-20']);
  assert.deepStrictEqual(one.tasks.map((t) => t.behaviours.length), [0, 2, 0]);
  assert.strictEqual(one.tasks[0].verify, undefined);
  const from = run(dir, 'plan', { maxTasks: 1, fromTask: 'T-20' }).result;
  assert.deepStrictEqual(from.tasks.map((t) => t.behaviours.length), [0, 0, 1]);
  const all = run(dir, 'plan', {}).result;
  assert.deepStrictEqual(all.tasks.map((t) => t.behaviours.length), [0, 2, 1]);
});

/** The relay-check helpers of the shared cli() block in a workflow (identical in all of them). */
function relayHelpers() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'tdd-implement.js'), 'utf8');
  const block = src.match(/\/\/ Deterministic steps[\s\S]*?\nasync function cli\([\s\S]*?\n}\n/)[0];
  return new Function('str', `${block}\nreturn { shapeOf, relayProblem, hashOf };`)({ type: 'string' });
}

test('every output carries the shape of its result, and replay prints a saved output again', () => {
  const { dir } = repo();
  const first = run(dir, 'plan', { _relay: 'plan-1' });
  assert.strictEqual(first.shape, 'tasks=3 tasks.0.behaviours=1 tasks.0.verify=2 tasks.1.behaviours=2 tasks.2.behaviours=1 openIds=3');
  assert.deepStrictEqual(run(dir, 'replay', { id: 'plan-1' }), first);
  const none = run(dir, 'replay', { id: 'plan-2' });
  assert.strictEqual(none.ok, false);
  assert.match(none.error, /no saved output for "plan-2"/);
  assert.strictEqual(run(dir, 'nope', {}).shape, '');
});

test('the workflow copy of shapeOf matches the CLI copy', () => {
  const fixture = { a: [1, [2, 3], { b: [] }], c: { d: [{ e: [4] }] }, f: 'x' };
  assert.deepStrictEqual(relayHelpers().shapeOf(fixture), shapeOf(fixture));
});

test('relayProblem catches dropped items and fields, ignores paths outside the schema', () => {
  const { shapeOf: wfShape, relayProblem } = relayHelpers();
  const schema = { type: 'object', properties: { tasks: { type: 'array', items: { type: 'object', properties: { behaviours: { type: 'array' } } } } } };
  const cli = { tasks: [{ behaviours: [1, 2] }, { behaviours: [] }], extra: [1] };
  const shape = wfShape(cli).join(' '), shapeHash = hashOf(shape);
  assert.strictEqual(relayProblem({ ok: true, shape, shapeHash, result: { tasks: cli.tasks } }, schema), '');
  assert.match(relayProblem({ ok: true, shape, shapeHash, result: { tasks: [cli.tasks[0]] } }, schema), /CLI: tasks=2; relayed: tasks=1/);
  assert.match(relayProblem({ ok: true, shape, shapeHash, result: { tasks: [{ behaviours: [] }, { behaviours: [] }] } }, schema), /tasks\.0\.behaviours=2/);
  assert.match(relayProblem({ ok: true, result: cli }, schema), /no shape/);
  assert.strictEqual(relayProblem({ ok: true, shape, shapeHash, result: { tasks: cli.tasks } }, schema, () => 'custom'), 'custom');
});

test('relayProblem refuses a shape the relay cut together with the array (shapeHash no longer matches)', () => {
  const { relayProblem, hashOf: wfHash } = relayHelpers();
  const schema = { type: 'object', properties: { otherSpecs: { type: 'array' } } };
  const printed = 'otherSpecs=48';
  assert.strictEqual(wfHash(printed), hashOf(printed));
  // session 7fc62725: the agent shortened the array; a matching shorter shape must not pass.
  assert.match(relayProblem({ ok: true, shape: 'otherSpecs=2', shapeHash: hashOf(printed), result: { otherSpecs: [1, 2] } }, schema), /shapeHash differs/);
  assert.match(relayProblem({ ok: true, shape: printed, result: { otherSpecs: [] } }, schema), /shapeHash differs/);
});

test('every CLI output carries the hash of its shape, also an error and a replay', () => {
  const { dir } = repo();
  const ok = run(dir, 'plan', { _relay: 'plan-h-1' });
  assert.strictEqual(ok.shapeHash, hashOf(ok.shape));
  assert.strictEqual(run(dir, 'replay', { id: 'plan-h-1' }).shapeHash, ok.shapeHash);
  const err = run(dir, 'nope', {});
  assert.strictEqual(err.shapeHash, hashOf(''));
});

/** Fake `gh` printing the given PR list; `exit 1` when prs is null. */
function fakeGh(prs) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gh-')), 'gh');
  fs.writeFileSync(f, prs ? `#!/bin/sh\necho '${JSON.stringify(prs)}'\n` : '#!/bin/sh\necho "gh: not logged in" >&2\nexit 1\n', { mode: 0o755 });
  return { TDD_FLOW_GH_BIN: f };
}
/**
 * Fake `claude` that prints sessions for `agents` and logs `rm` calls. `--bg -n <name> <prompt>` calls are logged with
 * the directory they ran in and print `bgOut` (default: `backgrounded · new-7 · <name>`, as the real CLI does).
 */
function loggingClaude(sessions, { bgOut } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-claude-'));
  const f = path.join(d, 'claude');
  const bg = bgOut == null ? 'echo "backgrounded · new-7 · $3"' : `echo '${bgOut}'`;
  fs.writeFileSync(f, `#!/bin/sh\nif [ "$1" = rm ]; then echo "$@" >> "${d}/log"; elif [ "$1" = --bg ]; then echo "$@ in $(pwd -P)" >> "${d}/log"; ${bg}; else echo '${JSON.stringify(sessions)}'; fi\n`, { mode: 0o755 });
  return { env: { TDD_FLOW_CLAUDE_BIN: f }, log: () => (fs.existsSync(path.join(d, 'log')) ? fs.readFileSync(path.join(d, 'log'), 'utf8') : '') };
}
/** Main checkout with the worktree of 12-csv; returns the worktree path and its branch tip. */
function withWorktree() {
  const r = trackedRepo();
  const wt = run(r.dir, 'worktree', { slug: '12-csv' }).result.path;
  const tip = () => execFileSync('git', ['rev-parse', 'feature/12-csv'], { cwd: r.dir }).toString().trim();
  return { ...r, wt: fs.realpathSync(wt), tip };
}
const merged = (oid) => [{ number: 7, state: 'MERGED', url: 'https://example.test/pr/7', headRefOid: oid }];

test('cleanup removes a merged, clean worktree with its session, run file and branch, ignored files included', () => {
  const { dir, wt, tip } = withWorktree();
  // Ignored files of any kind go with the worktree: a .env, e2e output, installed dependencies.
  fs.appendFileSync(path.join(dir, '.git/info/exclude'), 'node_modules/\n.env\nstorage/e2e-*\n');
  fs.writeFileSync(path.join(wt, '.env'), 'PORT=3201');
  fs.mkdirSync(path.join(wt, 'storage/e2e-uploads'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'storage/e2e-sample-data.json'), '{}');
  fs.writeFileSync(path.join(wt, 'storage/e2e-uploads/a.pdf'), 'pdf');
  fs.mkdirSync(path.join(wt, 'node_modules/x'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'node_modules/x/i.js'), '1');
  run(dir, 'run-report', { slug: '12-csv', status: 'done', session: 'ab12' });
  const claude = loggingClaude([{ id: 'ab12', kind: 'background', cwd: wt, state: 'done' }]);
  const r = run(dir, 'cleanup', {}, { ...claude.env, ...fakeGh(merged(tip())) });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.kept, []);
  assert.strictEqual(r.result.removed[0].slug, '12-csv');
  assert.strictEqual(r.result.removed[0].branchDeleted, true);
  assert.ok(!fs.existsSync(wt));
  assert.match(claude.log(), /^rm ab12$/m);
  assert.ok(!fs.existsSync(path.join(dir, '.git/tdd-flow/runs/12-csv.json')));
});

test('cleanup also deletes the branch of a squash-merged PR, whose tip is not in main', () => {
  const { dir, wt, tip, g } = withWorktree();
  fs.writeFileSync(path.join(wt, 'csv.txt'), 'export');
  execFileSync('git', ['add', 'csv.txt'], { cwd: wt });
  execFileSync('git', ['commit', '-qm', 'csv export'], { cwd: wt });
  const r = run(dir, 'cleanup', {}, { ...loggingClaude([]).env, ...fakeGh(merged(tip())) });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.notes, []);
  assert.strictEqual(r.result.removed[0].branchDeleted, true);
  assert.ok(!fs.existsSync(wt));
  assert.strictEqual(g('branch', '--list', 'feature/12-csv').toString().trim(), '');
});

test('cleanup removes a merged worktree whose background session only waits, with that session', () => {
  const { dir, wt, tip } = withWorktree();
  // The session of an earlier run that ended its turn with a question; a later run finished the spec.
  run(dir, 'run-report', { slug: '12-csv', status: 'done', session: 'ab12' });
  const claude = loggingClaude([
    { id: 'ef56', name: 'csv-export', kind: 'background', cwd: wt, state: 'blocked' },
    { id: 'ab12', name: 'csv-export-12', kind: 'background', cwd: wt, state: 'done' },
  ]);
  const r = run(dir, 'cleanup', {}, { ...claude.env, ...fakeGh(merged(tip())) });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.kept, []);
  assert.deepStrictEqual(r.result.removed[0].sessions, ['ef56', 'ab12']);
  assert.ok(!fs.existsSync(wt));
  assert.match(claude.log(), /^rm ef56$/m);
});

test('cleanup keeps worktrees with open PRs, later commits, changes or open sessions', () => {
  const { dir, wt, tip, g } = withWorktree();
  const none = loggingClaude([]).env;
  const why = (env) => { const r = run(dir, 'cleanup', {}, env); assert.strictEqual(r.ok, true, r.error); assert.deepStrictEqual(r.result.removed, []); return r.result.kept[0].why; };
  assert.match(why({ ...none, ...fakeGh([{ number: 8, state: 'OPEN', headRefOid: tip() }, ...merged(tip())]) }), /PR #8 is open/);
  assert.match(why({ ...none, ...fakeGh([]) }), /no PR/);
  assert.match(why({ ...loggingClaude([{ id: 'cd34', kind: 'interactive', cwd: path.join(wt, '.tdd-flow'), state: 'idle' }]).env, ...fakeGh(merged(tip())) }), /session cd34 is still open \(idle\) - if its work is done, close it with `claude stop cd34`/);
  // The name for reading, the id for `claude stop`.
  assert.match(why({ ...loggingClaude([{ id: 'ef56', name: 'csv-export', kind: 'background', cwd: wt, state: 'working' }]).env, ...fakeGh(merged(tip())) }), /session csv-export \(ef56\) is still open \(working\) - if its work is done, close it with `claude stop ef56`/);
  // A background session that waits keeps the worktree while it is the session of a run that is not done, and
  // while its state is one this code does not know.
  run(dir, 'run-report', { slug: '12-csv', status: 'blocked', details: 'needs a decision', session: 'ef56' });
  assert.match(why({ ...loggingClaude([{ id: 'ef56', name: 'csv-export', kind: 'background', cwd: wt, state: 'blocked' }]).env, ...fakeGh(merged(tip())) }), /session csv-export \(ef56\) is still open \(blocked\)/);
  run(dir, 'run-report', { slug: '12-csv', status: 'done', session: 'ef56' });
  assert.match(why({ ...loggingClaude([{ id: 'ef56', name: 'csv-export', kind: 'background', cwd: wt }]).env, ...fakeGh(merged(tip())) }), /session csv-export \(ef56\) is still open \(unknown state\)/);
  fs.appendFileSync(path.join(wt, '.gitignore'), '# changed\n');
  assert.match(why({ ...none, ...fakeGh(merged(tip())) }), /git worktree remove refused/);
  const mergedOid = tip();
  execFileSync('git', ['commit', '-qam', 'follow-up'], { cwd: wt });
  assert.match(why({ ...none, ...fakeGh(merged(mergedOid)) }), /commits after the merged PR #7/);
  assert.ok(fs.existsSync(wt));
  assert.match(g('branch', '--list', 'feature/12-csv').toString(), /feature\/12-csv/);
});

test('cleanup is skipped when gh or the session list is unavailable', () => {
  const { dir, tip } = withWorktree();
  assert.match(run(dir, 'cleanup', {}, { ...loggingClaude([]).env, ...fakeGh(null) }).result.skipped, /gh: gh: not logged in/);
  const noClaude = { TDD_FLOW_CLAUDE_BIN: '/nonexistent/claude', ...fakeGh(merged(tip())) };
  assert.match(run(dir, 'cleanup', {}, noClaude).result.skipped, /claude agents is not available/);
});

// ---------- simplify ----------
test('parseTasks and parseTaskTable read the refactor kind, plan passes it on', () => {
  assert.deepStrictEqual(parseTasks('- [ ] T-1 Drop dead helper (AC-1) [refactor]\n- [ ] T-2 X (AC-2) [setup]').map((t) => [t.id, t.title, t.kind]),
    [['T-1', 'Drop dead helper', 'refactor'], ['T-2', 'X', 'setup']]);
  assert.strictEqual(parseTaskTable('| ID | Task | Kind | ACs |\n|---|---|---|---|\n| T-3 | y | refactor | AC-1 |')['T-3'].kind, 'refactor');
  const { dir, write } = repo();
  write('.tdd-flow/features/12-csv/tasks.md', '- [ ] T-2 Export header (AC-1) [refactor]\n');
  const r = run(dir, 'plan', { feature: '12-csv' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.tasks[0].kind, 'refactor');
});

const FINDING = (i) => ({ tag: 'duplicate', title: `Merge parser copy ${i} (AC-9)`, where: `src/a.js:${i}`, files: ['src/a.js'],
  issue: 'two copies of the same parser', proposal: 'use parseRow from src/rows.js', gain: 12, risk: 'low' });

test('simplify-spec writes draft refactor specs that plan reads, 8 tasks each, never over a taken slug', () => {
  const { dir, g, read, write } = trackedRepo();
  write('.tdd-flow/features/simplify-src/spec.md', 'taken');
  g('branch', 'feature/simplify-src-2');
  const r = run(dir, 'simplify-spec', { area: 'src/', findings: Array.from({ length: 9 }, (_, i) => FINDING(i + 1)) });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.specs.map((s) => [s.slug, s.tasks]), [['simplify-src-3', 8], ['simplify-src-4', 1]]);
  assert.match(read('.tdd-flow/features/simplify-src-3/spec.md'), /Status: draft[\s\S]*Source: tdd-flow simplify-codebase|Source: tdd-flow simplify-codebase[\s\S]*Status: draft/);
  assert.match(read('.tdd-flow/features/simplify-src-4/tasks.md'), /^- \[ \] T-1 Merge parser copy 9 AC 9 \(AC-1\) \[refactor\]$/m);
  assert.match(read('.tdd-flow/features/simplify-src-3/spec.md'), /^- Status: draft\n- Depends on: none\n/m);
  assert.deepStrictEqual(parseSpec(read('.tdd-flow/features/simplify-src-3/spec.md')).dependsOn, []);
  for (const slug of ['simplify-src-3', 'simplify-src-4']) {
    setSpecStatus(path.join(dir, `.tdd-flow/features/${slug}/spec.md`), 'approved');
    const p = run(dir, 'plan', { feature: slug, baseline: false });
    assert.strictEqual(p.ok, true, p.error);
    assert.ok(p.result.tasks.every((t) => t.kind === 'refactor' && t.behaviours.length === 1 && /parseRow/.test(t.behaviours[0].text)));
  }
  assert.match(run(dir, 'simplify-spec', { area: 'x', findings: [] }).error, /no findings/);
});

test('areas groups tracked source files by directory, skips tests, generated code and other files', () => {
  const { dir, g, write } = trackedRepo();
  for (let i = 0; i < 5; i++) write(`src/big/f${i}.js`, 'x');
  write('src/small/a.ts', 'x');
  write('src/tiny/b.py', 'x');
  write('src/top.go', 'x');
  write('src/big/f0.test.js', 'x');
  write('tests/t.py', 'x');
  write('vendor/v.js', 'x');
  write('web/app.min.js', 'x');
  write('README.md', 'x');
  write('src/untracked.js', 'x');
  g('add', 'src', 'tests', 'vendor', 'web', 'README.md');
  g('reset', '-q', '--', 'src/untracked.js');
  const r = run(dir, 'areas', { maxFiles: 3 });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.areas.map((a) => [a.area, a.include, a.files]), [
    ['src/*', ['src/top.go'], 1],
    ['src/big/*', ['src/big/f0.js', 'src/big/f1.js', 'src/big/f2.js'], 3],
    ['src/big/*', ['src/big/f3.js', 'src/big/f4.js'], 2],
    ['src/{small,tiny}', ['src/small/', 'src/tiny/'], 2],
  ]);
  assert.strictEqual(r.result.noTestSuite, false);
  assert.deepStrictEqual(run(dir, 'areas', { paths: ['src/small'] }).result.areas.map((a) => a.area), ['.']);
});

test('spec-branch approves a draft on feature/<slug> without touching main, and refuses taken or tracked specs', () => {
  const { dir, g, write } = trackedRepo();
  run(dir, 'simplify-spec', { area: 'lib', findings: [FINDING(1)] });
  const head = g('rev-parse', 'main').toString();
  const r = run(dir, 'spec-branch', { slug: 'simplify-lib' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.branch, 'feature/simplify-lib');
  assert.strictEqual(g('rev-parse', 'main').toString(), head);
  assert.ok(!fs.existsSync(path.join(dir, '.tdd-flow/features/simplify-lib')));
  assert.match(g('show', 'feature/simplify-lib:.tdd-flow/features/simplify-lib/spec.md').toString(), /Status: approved/);
  assert.strictEqual(execFileSync('git', ['status', '--porcelain'], { cwd: r.result.path }).toString(), '');
  // The autopilot finds it by name only.
  const s = run(dir, 'specs', { slugs: ['simplify-lib'] }, fakeClaude([]));
  assert.strictEqual(s.ok, true, s.error);
  assert.deepStrictEqual(s.result.runnable.map((x) => [x.slug, x.title, x.resume]), [['simplify-lib', 'Simplify lib', true]]);
  assert.ok(!run(dir, 'specs', {}, fakeClaude([])).result.runnable.some((x) => x.slug === 'simplify-lib'));
  // Depends on: none from simplify-spec: the queue starts it; set-depends cannot edit a spec that is only on its branch.
  const q = queue(dir, { slugs: ['simplify-lib'] });
  assert.strictEqual(q.ok, true, q.error);
  assert.deepStrictEqual(q.result.ready.map((x) => x.slug), ['simplify-lib']);
  assert.match(run(dir, 'set-depends', { slug: 'simplify-lib', dependsOn: [] }).error, /only on feature\/simplify-lib/);
  // Taken branch, tracked spec, missing spec.
  write('.tdd-flow/features/simplify-lib/spec.md', '- Status: draft\n');
  write('.tdd-flow/features/simplify-lib/tasks.md', '- [ ] T-1 x (AC-1) [refactor]\n');
  assert.match(run(dir, 'spec-branch', { slug: 'simplify-lib' }).error, /already exists/);
  assert.match(run(dir, 'spec-branch', { slug: '12-csv' }).error, /already in git/);
  assert.match(run(dir, 'spec-branch', { slug: 'nope' }).error, /missing/);
});

test('set-aside saves uncommitted changes as a patch and restores HEAD, only on a feature branch', () => {
  const { dir, g, read, write } = trackedRepo();
  write('src/a.js', 'one\n');
  g('add', 'src/a.js');
  g('commit', '-qm', 'a');
  assert.match(run(dir, 'set-aside', { slug: '12-csv', label: 'R-1' }).error, /feature branch/);
  g('switch', '-q', '-c', 'feature/12-csv');
  assert.deepStrictEqual(run(dir, 'set-aside', { slug: '12-csv', label: 'R-1' }).result, { setAside: false, files: [] });
  write('src/a.js', 'two\n');
  write('src/new.js', 'new\n');
  const r = run(dir, 'set-aside', { slug: '12-csv', label: 'simplify 1' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.files.sort(), ['src/a.js', 'src/new.js']);
  assert.match(r.result.patch, /tdd-flow\/runs\/12-csv-simplify-1\.patch$/);
  assert.strictEqual(read('src/a.js'), 'one\n');
  assert.ok(!fs.existsSync(path.join(dir, 'src/new.js')));
  assert.strictEqual(g('status', '--porcelain').toString(), '');
  g('apply', r.result.patch);
  assert.strictEqual(read('src/a.js'), 'two\n');
});

test('commit with includeDeletions also commits tracked files the agent did not list', () => {
  const { dir, g, write } = trackedRepo();
  write('src/old.js', 'x\n');
  g('add', 'src/old.js');
  g('commit', '-qm', 'old');
  g('switch', '-q', '-c', 'feature/12-csv');
  fs.rmSync(path.join(dir, 'src/old.js'));
  write('src/new.js', 'x\n');
  const r = run(dir, 'commit', { message: 'refactor: move', files: ['src/new.js'], includeDeletions: true });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.committed, true);
  assert.strictEqual(g('status', '--porcelain').toString(), '');
});

/** The shared cli() helper of a workflow, run against scripted script-runner replies (null = agent failed). */
function cliWithReplies(replies, args) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'tdd-implement.js'), 'utf8');
  const block = src.match(/\/\/ Deterministic steps[\s\S]*?\nasync function cli\([\s\S]*?\n}\n/)[0];
  const labels = [], prompts = [];
  // A scripted reply gets the shapeHash the CLI prints unless the test sets one.
  const withHash = (r) => (r && typeof r === 'object' && !('shapeHash' in r) ? { ...r, shapeHash: hashOf(r.shape || '') } : r);
  const fakeRun = async (prompt, opts) => { labels.push(opts.label); prompts.push(prompt); return withHash(replies.shift()); };
  const cli = new Function('str', 'run', 'log', 'A', 'M', 'args', `${block}\nreturn cli;`)({ type: 'string' }, fakeRun, () => {}, (n) => n, { light: 'haiku', worker: 'sonnet' }, args);
  return { cli, labels, prompts };
}
const COMMIT_SCHEMA = { type: 'object', properties: { committed: { type: 'boolean' }, unexpected: { type: 'array' } } };

test('cli() relays the saved output again when the relay drops the result', async () => {
  const { cli, labels } = cliWithReplies([{ ok: true, shape: '' }, { ok: true, shape: '', result: { committed: true } }]);
  const r = await cli('commit', {}, COMMIT_SCHEMA, { label: 'T-2 commit' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.result.committed, true);
  assert.deepStrictEqual(labels, ['T-2 commit', 'T-2 commit (relay retry)']);
});

test('cli() saves under an id of its own run: runs with different args never share a saved output', async () => {
  /** The relay ids one run sends: the first call, the replay of the first call, the second call. */
  const ids = async (args) => {
    const { cli, prompts } = cliWithReplies([{ ok: true, shape: '' }, { ok: true, shape: '', result: {} }, { ok: true, shape: '', result: {} }], args);
    await cli('context', {}, COMMIT_SCHEMA);
    await cli('context', {}, COMMIT_SCHEMA);
    assert.match(prompts[1], /^Run with the Bash tool[^\n]*\n\ntdd-flow replay <</);
    return prompts.map((p) => JSON.parse(p.split('\n')[3])).map((stdin) => stdin._relay || stdin.id);
  };
  const a = await ids('#65'), b = await ids('#50'), c = await ids({ input: '#65', size: 'small' }), none = await ids(undefined);
  // The replay asks for the id the first call saved under; the next call gets a new one.
  assert.strictEqual(a[1], a[0]);
  assert.notStrictEqual(a[2], a[0]);
  assert.strictEqual(new Set([a[0], b[0], c[0], none[0]]).size, 4);
  // A resumed run repeats its prompts: the same args give the same ids.
  assert.deepStrictEqual(await ids('#65'), a);
  for (const id of [...a, ...b, ...c, ...none]) assert.match(id, /^context-[0-9a-z]{1,7}-\d+$/);
});

test('a saved output older than a week is removed by the next save, a fresh one stays', () => {
  const { dir } = repo();
  assert.strictEqual(run(dir, 'plan', { _relay: 'plan-old-1' }).ok, true);
  assert.strictEqual(run(dir, 'plan', { _relay: 'plan-fresh-1' }).ok, true);
  const relayDir = path.join(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: dir }).toString().trim(), 'tdd-flow', 'relay');
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  fs.utimesSync(path.join(relayDir, 'plan-old-1.json'), eightDaysAgo, eightDaysAgo);
  assert.strictEqual(run(dir, 'plan', { _relay: 'plan-new-1' }).ok, true);
  assert.deepStrictEqual(fs.readdirSync(relayDir).sort(), ['plan-fresh-1.json', 'plan-new-1.json']);
  assert.strictEqual(run(dir, 'replay', { id: 'plan-old-1' }).ok, false);
});

test('cli() marks a relay that never brings the result as relayFailed, but not an error the CLI reported', async () => {
  const dropped = await cliWithReplies([{ ok: true, shape: '' }, { ok: true, shape: '' }]).cli('commit', {}, COMMIT_SCHEMA);
  assert.strictEqual(dropped.ok, false);
  assert.strictEqual(dropped.relayFailed, true);
  const agentDied = await cliWithReplies([null]).cli('commit', {}, COMMIT_SCHEMA);
  assert.strictEqual(agentDied.relayFailed, true);
  const cliError = await cliWithReplies([{ ok: false, shape: '', error: 'git commit failed' }]).cli('commit', {}, COMMIT_SCHEMA);
  assert.strictEqual(cliError.ok, false);
  assert.strictEqual(cliError.relayFailed, undefined);
});

test('a failed run is refused unchanged: a change to the tree or a retryReason lets it start', () => {
  const { dir, write } = repo();
  const runInfo = { workflow: 'analyze-requirements', args: { feature: '55-x', mode: 'recheck' } };
  assert.strictEqual(run(dir, 'run-failed', { ...runInfo, error: 'context not relayed completely' }).ok, true);
  // The same args in another key order or as a JSON string are the same run.
  for (const args of [{ mode: 'recheck', feature: '55-x' }, '{"feature": "55-x", "mode": "recheck"}']) {
    const r = run(dir, 'plan', { _run: { workflow: 'analyze-requirements', args } });
    assert.strictEqual(r.repeatBlocked, true);
    assert.match(r.error, /failed with these args .* context not relayed completely/s);
    assert.match(r.error, /review-run/);
  }
  // Other args, or no _run (every later call of a run), are not checked.
  assert.strictEqual(run(dir, 'plan', { _run: { workflow: 'analyze-requirements', args: { feature: '56-y', mode: 'recheck' } } }).repeatBlocked, undefined);
  assert.strictEqual(run(dir, 'plan', {}).repeatBlocked, undefined);
  // A changed file lets it start.
  write('notes.txt', 'changed\n');
  assert.strictEqual(run(dir, 'plan', { _run: runInfo }).repeatBlocked, undefined);
  fs.rmSync(path.join(dir, 'notes.txt'));
  assert.strictEqual(run(dir, 'plan', { _run: runInfo }).repeatBlocked, true);
  // A retryReason lets it start once and uses the record up.
  const retry = { workflow: 'analyze-requirements', args: { feature: '55-x', mode: 'recheck', retryReason: 'rate limit' } };
  assert.strictEqual(run(dir, 'plan', { _run: retry }).repeatBlocked, undefined);
  assert.strictEqual(run(dir, 'plan', { _run: runInfo }).repeatBlocked, undefined);
});

test('cli() sends _run only with the first call of a run and throws a refused repeat', async () => {
  const { cli, prompts } = cliWithReplies([{ ok: true, shape: '', result: {} }, { ok: true, shape: '', result: {} }], { feature: 'a' });
  await cli('context', {}, COMMIT_SCHEMA);
  await cli('commit', {}, COMMIT_SCHEMA);
  const stdins = prompts.map((p) => JSON.parse(p.split('\n')[3]));
  assert.deepStrictEqual(stdins[0]._run.args, { feature: 'a' });
  assert.strictEqual(stdins[1]._run, undefined);
  const refused = cliWithReplies([{ ok: false, repeatBlocked: true, shape: '', error: 'tdd-flow: x failed with these args' }]);
  await assert.rejects(refused.cli('context', {}, COMMIT_SCHEMA), (e) => e.repeatBlocked === true && /failed with these args/.test(e.message));
});

test('a workflow that throws records the failure, and a refused repeat is not recorded again', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'deploy.js'), 'utf8').replace(/^export const meta/m, 'const meta');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const go = async (first) => {
    const sent = [];
    const agent = async (prompt) => {
      const cmd = prompt.match(/tdd-flow (\S+) <</)[1];
      sent.push({ cmd, stdin: JSON.parse(prompt.split('\n')[3]) });
      const out = cmd === 'run-failed' ? { ok: true, shape: '', result: { recorded: 'x' } } : first;
      return { ...out, shapeHash: hashOf(out.shape || '') };
    };
    await assert.rejects(new AsyncFunction('args', 'agent', 'phase', 'log', src)({ feature: '12-csv' }, agent, () => {}, () => {}));
    return sent;
  };
  const failed = await go({ ok: false, shape: '', error: 'not a git repository' });
  assert.deepStrictEqual(failed.map((x) => x.cmd), ['preflight', 'run-failed']);
  assert.strictEqual(failed[1].stdin.workflow, 'deploy');
  assert.deepStrictEqual(failed[1].stdin.args, { feature: '12-csv' });
  assert.match(failed[1].stdin.error, /preflight failed/);
  const refused = await go({ ok: false, repeatBlocked: true, shape: '', error: 'tdd-flow: deploy failed with these args' });
  assert.deepStrictEqual(refused.map((x) => x.cmd), ['preflight']);
});

test('commit run again after it went through reports the existing commit and keeps the tick', () => {
  const { dir, g, write } = repo();
  g('switch', '-q', '-c', 'feature/12-csv');
  write('a.js', 'x\n');
  const input = { message: 'feat(12-csv): T-2 Export header\n\nbody', files: ['a.js'], tick: { file: '.tdd-flow/features/12-csv/tasks.md', task: 'T-2' } };
  const first = run(dir, 'commit', input);
  assert.strictEqual(first.result.committed, true);
  const again = run(dir, 'commit', input);
  assert.strictEqual(again.result.nothingToCommit, true);
  assert.strictEqual(again.result.ticked, true);
  assert.strictEqual(again.result.already, true);
  assert.strictEqual(again.result.sha, first.result.sha);
  write('b.js', 'y\n');
  g('add', 'b.js');
  g('commit', '-qm', 'other');
  assert.strictEqual(run(dir, 'commit', input).result.already, undefined, 'only HEAD counts, not an older commit');
});

test('block keeps the tick when the task commit is already HEAD', () => {
  const { dir, g, read, write } = repo();
  g('switch', '-q', '-c', 'feature/12-csv');
  write('a.js', 'x\n');
  g('add', 'a.js');
  g('commit', '-qm', 'feat(12-csv): T-2 Export header');
  write('.tdd-flow/features/12-csv/tasks.md', TASKS.replace('[ ] T-2', '[x] T-2'));
  const inp = { dir: '.tdd-flow/features/12-csv', task: 'T-2', step: 'COMMIT', details: 'relay failed', untick: true };
  const kept = run(dir, 'block', { ...inp, commitMessage: 'feat(12-csv): T-2 Export header' });
  assert.deepStrictEqual(kept.result, { logged: true, unticked: false, alreadyCommitted: true });
  assert.match(read('.tdd-flow/features/12-csv/tasks.md'), /\[x\] T-2/);
  const other = run(dir, 'block', { ...inp, commitMessage: 'feat(12-csv): T-3 Something else' });
  assert.deepStrictEqual(other.result, { logged: true, unticked: true });
});

/** trackedRepo on feature/12-csv with tracked src/a.js, src/b.js and a root testreport.md. */
function taskRepo() {
  const r = trackedRepo();
  r.write('src/a.js', 'a\n');
  r.write('src/b.js', 'b\n');
  r.write('testreport.md', 'old\n');
  r.g('add', 'src', 'testreport.md');
  r.g('commit', '-qm', 'src');
  r.g('switch', '-q', '-c', 'feature/12-csv');
  return r;
}
const committedFiles = (g) => g('show', '--name-only', '--format=', 'HEAD').toString().trim().split('\n').sort();

test('commit with stageChanged also stages unlisted changes and new files in the directories the task touched', () => {
  const { dir, g, write } = taskRepo();
  write('src/a.js', 'a2\n');
  write('src/b.js', 'b2\n');
  write('src/new file.js', 'n\n');
  write('testreport.md', 'new\n');
  write('.tdd-flow/features/12-csv/review.md', 'approved\n');
  write('notes.md', 'loose note\n');
  write('other/x.js', 'x\n');
  write('.tdd-flow/state.json', '{"phase":"IDLE"}\n');
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-2 Export header', files: ['src/a.js', '.tdd-flow/features/12-csv/tasks.md'],
    tick: { file: '.tdd-flow/features/12-csv/tasks.md', task: 'T-2' }, stageChanged: true });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.committed, true);
  assert.deepStrictEqual(committedFiles(g), ['.tdd-flow/features/12-csv/review.md', '.tdd-flow/features/12-csv/tasks.md', 'src/a.js', 'src/b.js', 'src/new file.js', 'testreport.md']);
  assert.deepStrictEqual(r.result.extraStaged.sort(), ['.tdd-flow/features/12-csv/review.md', 'src/b.js', 'src/new file.js', 'testreport.md']);
  assert.deepStrictEqual(r.result.unstaged.sort(), ['notes.md', 'other/x.js']);
  assert.match(r.shape, /extraStaged=4/);
});

test('commit with stageChanged also takes a new file in a new directory that a file of the commit names', () => {
  const { dir, g, write } = taskRepo();
  write('src/a.js', "const h = require('../test/helpers/makeTenant');\n");
  write('test/helpers/makeTenant.js', 'module.exports = 1;\n');
  write('test/fixtures/data.json', '{}\n');
  write('scratch/unrelated.txt', 'x\n');
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-2 Export header', files: ['src/a.js'], stageChanged: true });
  assert.strictEqual(r.result.committed, true, r.error);
  assert.ok(committedFiles(g).includes('test/helpers/makeTenant.js'));
  assert.deepStrictEqual(r.result.unstaged.sort(), ['scratch/unrelated.txt', 'test/fixtures/data.json']);
});

test('commit with stageChanged does not take a new file whose name is only a word or a substring in a file of the commit', () => {
  const { dir, g, write } = taskRepo();
  write('src/a.js', "// index of types; see config and test modules\nimport x from './data.ts';\nimport y from './schema.ts';\n"
    + "import z from './feature/index.ts';\nconst config = {}; // types\ntest('x', () => {});\n");
  const loose = ['scratch/index.ts', 'tmp/config.json', '.idea/modules.xml', 'data/types.ts', 'notes/test.md', 'scratch/a.ts', 'junk/ma.ts', 'old/x.ts', 'tmp/index.ts'];
  for (const p of loose) write(p, 'x\n');
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-2 Export header', files: ['src/a.js'], stageChanged: true });
  assert.strictEqual(r.result.committed, true, r.result.reason || r.error);
  assert.deepStrictEqual(committedFiles(g), ['src/a.js']);
  assert.deepStrictEqual(r.result.unstaged.sort(), [...loose].sort());
});

test('commit with stageChanged takes a new file a path of the commit points to, and a new test that points to the commit', () => {
  const { dir, g, write } = taskRepo();
  write('src/a.js', "import { make } from '@/test/helpers/makeTenant';\nimport u from './utils/index';\nimport h from \"./helpers/index\";\n");
  write('test/helpers/makeTenant.ts', 'export const make = 1;\n');
  write('src/utils/index.ts', 'export default 1;\n');
  write('other/utils/index.ts', 'export default 2;\n');
  write('lib/helpers/index.ts', 'export default 3;\n');
  write('tests/unit/exportCsv.test.js', "const a = require('../../src/a');\n");
  write('tests/unit/other.test.js', "const b = require('../../src/c');\n");
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-2 Export header', files: ['src/a.js'], stageChanged: true });
  assert.strictEqual(r.result.committed, true, r.result.reason || r.error);
  assert.deepStrictEqual(committedFiles(g), ['src/a.js', 'src/utils/index.ts', 'test/helpers/makeTenant.ts', 'tests/unit/exportCsv.test.js']);
  assert.deepStrictEqual(r.result.unstaged.sort(), ['lib/helpers/index.ts', 'other/utils/index.ts', 'tests/unit/other.test.js']);
});

test('commit with stageChanged takes a new file whose dotted name the path writes without the extension', () => {
  const { dir, g, write } = taskRepo();
  write('src/a.js', "import { UsersService } from './users/users.service';\nimport t from '../test/factories/tenant.factory';\n");
  write('src/users/users.service.ts', 'export class UsersService {}\n');
  write('test/factories/tenant.factory.ts', 'export default 1;\n');
  write('test/unit/a.spec.ts', "import a from '../../src/a';\n");
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-2 Export header', files: ['src/a.js'], stageChanged: true });
  assert.strictEqual(r.result.committed, true, r.result.reason || r.error);
  assert.deepStrictEqual(committedFiles(g), ['src/a.js', 'src/users/users.service.ts', 'test/factories/tenant.factory.ts', 'test/unit/a.spec.ts']);
});

test('left-out with commit runs the secret check and leaves a file with a secret out', () => {
  const { dir, g, write } = trackedRepo();
  write('src/App.java', 'class App { String c = "config.json"; String f = "raynet-sample.json"; }\n');
  g('add', '-A');
  g('commit', '-qm', 'app');
  g('switch', '-qc', 'feature/12-csv');
  write('tmp/config.json', '{"db":"postgres://user:hunter22@host/db"}\n');
  write('fixtures/raynet-sample.json', '{}\n');
  const r = run(dir, 'left-out', { commit: true }).result;
  assert.deepStrictEqual(r.referenced, ['fixtures/raynet-sample.json']);
  assert.deepStrictEqual(r.other, ['tmp/config.json']);
  assert.deepStrictEqual(r.withheld, [{ path: 'tmp/config.json', why: 'possible secret in added lines' }]);
  assert.deepStrictEqual(committedFiles(g), ['fixtures/raynet-sample.json']);
  assert.strictEqual(g('status', '--porcelain').toString(), '?? tmp/\n');
});

test('left-out with commit commits nothing when gitleaks flags the staged changes without a file', () => {
  const { dir, g, write } = trackedRepo();
  write('src/App.java', 'class App { String f = "raynet-sample.json"; }\n');
  g('add', '-A');
  g('commit', '-qm', 'app');
  g('switch', '-qc', 'feature/12-csv');
  write('fixtures/raynet-sample.json', '{}\n');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gitleaks-'));
  fs.writeFileSync(path.join(bin, 'gitleaks'), '#!/bin/sh\necho "leak found"\nexit 3\n', { mode: 0o755 });
  const head = g('rev-parse', 'HEAD').toString();
  const r = run(dir, 'left-out', { commit: true }, { PATH: `${bin}:${process.env.PATH}` }).result;
  assert.deepStrictEqual([r.referenced, r.other, r.sha], [[], ['fixtures/raynet-sample.json'], undefined]);
  assert.match(r.reason, /^nothing committed - \(staged changes\): gitleaks: leak found/);
  assert.strictEqual(g('rev-parse', 'HEAD').toString(), head);
  assert.strictEqual(g('status', '--porcelain').toString(), '?? fixtures/\n');
});

test('commit without stageChanged stages only listed files, but a listed new file in a tracked .tdd-flow/ folder too', () => {
  const { dir, g, write } = taskRepo();
  write('src/a.js', 'a2\n');
  write('src/b.js', 'b2\n');
  write('.tdd-flow/features/12-csv/review.md', 'approved\n');
  write('.tdd-flow/features/99-new/spec.md', 'not tracked yet\n');
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-2', files: ['src/a.js', '.tdd-flow/features/12-csv/review.md', '.tdd-flow/features/99-new/spec.md', '.tdd-flow/state.json'] });
  assert.strictEqual(r.result.committed, true);
  assert.deepStrictEqual(committedFiles(g), ['.tdd-flow/features/12-csv/review.md', 'src/a.js']);
  assert.strictEqual(r.result.extraStaged, undefined);
});

test('commands called from a subdirectory work from the repo root', () => {
  const { dir, g, read, write } = repo();
  g('switch', '-q', '-c', 'feature/12-csv');
  write('a.js', 'x\n');
  fs.mkdirSync(path.join(dir, 'apps/web'), { recursive: true });
  const r = run(path.join(dir, 'apps/web'), 'commit', {
    message: 'feat(12-csv): T-2 Export header', files: ['a.js'], tick: { file: '.tdd-flow/features/12-csv/tasks.md', task: 'T-2' },
    state: { feature: '12-csv', phase: 'IDLE', task: 'T-20' },
  });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.committed, true);
  assert.strictEqual(r.result.ticked, true);
  assert.deepStrictEqual(JSON.parse(read('.tdd-flow/state.json')), { feature: '12-csv', phase: 'IDLE', task: 'T-20' });
  assert.ok(!fs.existsSync(path.join(dir, 'apps/web/.tdd-flow')), 'nothing written below the subdirectory');
});

test('test runs the stack.md command at the repo root and a command after -- in the caller directory', () => {
  const { dir, write } = repo();
  const mark = 'node -e "require(\'fs\').writeFileSync(\'ran-here.txt\', \'x\')"';
  write('.tdd-flow/stack.md', `test command (all): \`${mark}\`\ndefault branch: main\n`);
  const sub = path.join(dir, 'apps/web');
  fs.mkdirSync(sub, { recursive: true });
  const env = { ...process.env, TDD_FLOW_TEST_CACHE: 'off' };
  const own = spawnSync(process.execPath, [CLI, 'test'], { cwd: sub, encoding: 'utf8', env });
  assert.match(own.stdout, /^PASS/, own.stdout);
  assert.ok(fs.existsSync(path.join(dir, 'ran-here.txt')) && !fs.existsSync(path.join(sub, 'ran-here.txt')));
  fs.rmSync(path.join(dir, 'ran-here.txt'));
  const given = spawnSync(process.execPath, [CLI, 'test', '--', mark], { cwd: sub, encoding: 'utf8', env });
  assert.match(given.stdout, /^PASS/, given.stdout);
  assert.ok(fs.existsSync(path.join(sub, 'ran-here.txt')) && !fs.existsSync(path.join(dir, 'ran-here.txt')));
});

test('plan passes the stack profile type check command on, and leaves it out when there is none', () => {
  const { dir, read, write } = repo();
  write('.tdd-flow/stack.md', read('.tdd-flow/stack.md') + 'type check command: `(cd apps/web && npx tsc --noEmit)`\n');
  assert.strictEqual(run(dir, 'plan', {}).result.typeCheck, '(cd apps/web && npx tsc --noEmit)');
  write('.tdd-flow/stack.md', read('.tdd-flow/stack.md').replace(/type check command: .*\n/, 'type check command: none (Python)\n'));
  assert.strictEqual(run(dir, 'plan', {}).result.typeCheck, undefined);
});

/** Runs the CLI with no git identity from config or the environment (git then falls back to user@hostname). */
function runWithoutIdentity(dir, cmd, input, env) {
  const clean = { ...process.env, ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  ['EMAIL', 'GIT_COMMITTER_EMAIL', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_AUTHOR_NAME'].forEach((k) => delete clean[k]);
  const r = spawnSync(process.execPath, [CLI, cmd], { cwd: dir, input: JSON.stringify(input || {}), encoding: 'utf8', env: clean });
  return JSON.parse(r.stdout.trim());
}

test('specs warns about an automatic git identity and stops when git has none', () => {
  const { dir, g } = trackedRepo();
  assert.strictEqual(run(dir, 'specs', {}, fakeClaude([])).result.warnings, undefined);
  g('config', '--unset', 'user.email');
  g('config', '--unset', 'user.name');
  const auto = runWithoutIdentity(dir, 'specs', {}, fakeClaude([]));
  assert.strictEqual(auto.ok, true, auto.error);
  assert.match(auto.result.warnings.join('\n'), /user\.email is not set.*git config --global user\.email/);
  g('config', 'user.useConfigOnly', 'true');
  const none = runWithoutIdentity(dir, 'specs', {}, fakeClaude([]));
  assert.strictEqual(none.ok, false);
  assert.match(none.error, /no git identity.*git config --global user\.email/);
});

test('commit with stageChanged commits a staged deletion and leaves a new secret-looking file out', () => {
  const { dir, g, write } = taskRepo();
  g('rm', '-q', 'src/b.js');
  write('src/a.js', 'a2\n');
  write('src/.env.local', 'TOKEN=x\n');
  const r = run(dir, 'commit', { message: 'feat(12-csv): T-2', files: ['src/a.js'], stageChanged: true });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.committed, true, r.result.reason);
  assert.deepStrictEqual(committedFiles(g), ['src/a.js', 'src/b.js']);
  assert.ok(!fs.existsSync(path.join(dir, 'src/b.js')));
  assert.strictEqual(g('ls-files', 'src/b.js').toString(), '');
  assert.deepStrictEqual(r.result.unstaged, ['src/.env.local']);
});

/** Executable `name` in a temp dir running the given shell body. */
function fakeBin(name, body) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `tdd-flow-${name}-`)), name);
  fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return f;
}
/** autopilot-check with a logged-in gh, a claude of the given version and HOME holding the given user settings. */
function autopilotCheck(dir, input, { settings, version = '2.1.200', env = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-'));
  if (settings) { fs.mkdirSync(path.join(home, '.claude')); fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings)); }
  const r = run(dir, 'autopilot-check', input, { HOME: home, ...fakeGh([]), TDD_FLOW_CLAUDE_BIN: fakeBin('claude', `echo '${version} (Claude Code)'`), TDD_FLOW_PLATFORM: 'darwin', TDD_FLOW_PMSET_BIN: fakeBin('pmset', 'echo " lowpowermode 0"'), ...env });
  assert.strictEqual(r.ok, true, r.error);
  return { ...r.result, check: (name) => r.result.checks.find((c) => c.name === name) };
}
const SESSION_ALLOW = ['Workflow', 'Bash(tdd-flow:*)', 'Bash(git *)', 'Bash(gh pr:*)', 'Bash(gh issue view *)', 'Edit', 'Write'];

test('autopilot-check: tests need from the stack.md field, else inferred from its test lines only', () => {
  const { dir, write } = repo();
  const need = (txt) => {
    write('.tdd-flow/stack.md', txt);
    const r = autopilotCheck(dir, { runnable: 1 }, { settings: { permissions: { defaultMode: 'auto' } }, env: { TDD_FLOW_DOCKER_BIN: fakeBin('docker', 'exit 0') } });
    const c = r.check('tests need') || {};
    return [r.testsNeed, /inferred/.test(c.details || ''), c.status];
  };
  assert.deepStrictEqual(need('tests need: docker (Testcontainers)\n'), ['docker (Testcontainers)', false, 'ok']);
  assert.deepStrictEqual(need('tests need: none\ntest command (all): ./mvnw verify\n  note: needs Docker\n'), ['none', false, undefined]);
  assert.deepStrictEqual(need('test command (all): ./mvnw verify\n  note: ITs use Testcontainers, need Docker\nbuild command: npm run build\n'), ['docker', true, 'warn']);
  assert.deepStrictEqual(need('test command (all): npm test\nbuild command: docker build .\nci system: GitHub Actions builds a docker image\n'), ['none', false, undefined]);
});

test('autopilot-check: gh login is required', () => {
  const { dir } = trackedRepo();
  const r = run(dir, 'autopilot-check', { runnable: 1 }, { ...fakeGh(null), TDD_FLOW_CLAUDE_BIN: fakeBin('claude', 'echo 2.1.300') });
  assert.strictEqual(r.result.ok, false);
  assert.deepStrictEqual(r.result.checks.find((c) => c.name === 'gh'), { name: 'gh', status: 'fail', details: 'not logged in; every session opens its PR with it', fix: 'run `! gh auth login`' });
  assert.strictEqual(autopilotCheck(dir, { runnable: 1 }, { settings: { permissions: { allow: SESSION_ALLOW } } }).ok, true);
});

test('autopilot-check: permissions from user and local settings, broader rules cover, auto mode needs no rules', () => {
  const { dir, g, write } = trackedRepo();
  const perms = (opts) => autopilotCheck(dir, { runnable: 1 }, opts).check('permissions');
  const missing = perms({ settings: { permissions: { allow: ['Bash(git push *)', 'Edit(src/**)'] } } });
  assert.strictEqual(missing.status, 'warn');
  assert.match(missing.details, /stop at a permission prompt until you attach for: Workflow, Bash\(tdd-flow \*\), Bash\(git \*\), Bash\(gh pr \*\), Bash\(gh issue view \*\), Edit, Write \(mode default, Claude Code default\)/);
  assert.match(missing.fix, /settings\.local\.json or ~\/\.claude\/settings\.json/);
  assert.strictEqual(perms({ settings: { permissions: { allow: ['Workflow', 'Bash', 'Edit'] } } }).status, 'warn');
  assert.strictEqual(perms({ settings: { permissions: { allow: ['Workflow', 'Bash', 'Edit', 'Write'] } } }).status, 'ok');
  assert.strictEqual(perms({ settings: { permissions: { allow: ['Workflow', 'Bash(*)'], defaultMode: 'acceptEdits' } } }).status, 'ok');
  assert.match(perms({ settings: { permissions: { allow: ['Workflow'], defaultMode: 'dontAsk' } } }).details, /deny without asking for: Bash/);
  assert.strictEqual(perms({ settings: { permissions: { defaultMode: 'auto' } } }).status, 'ok');
  assert.match(perms({ version: '2.1.300' }).details, /^mode auto \(Claude Code default\)/);
  // The main checkout's settings.local.json applies to worktree sessions, but cannot switch to auto mode.
  write('.claude/settings.local.json', JSON.stringify({ permissions: { allow: SESSION_ALLOW, defaultMode: 'auto' } }));
  assert.match(perms({}).details, /rules background sessions need are allowed/);
  write('.claude/settings.local.json', JSON.stringify({ permissions: { defaultMode: 'auto' } }));
  assert.strictEqual(perms({}).status, 'warn');
  write('.claude/settings.local.json', '{ not json');
  assert.match(perms({ settings: { permissions: { defaultMode: 'auto' } } }).details, /settings\.local\.json is not valid JSON/);
  // implement-spec installs the dependencies of a fresh worktree: a tracked lockfile needs its frozen install command.
  fs.rmSync(path.join(dir, '.claude/settings.local.json'));
  write('apps/web/package-lock.json', '{}\n');
  g('add', 'apps/web/package-lock.json');
  g('commit', '-qm', 'lockfile');
  assert.match(perms({ settings: { permissions: { allow: SESSION_ALLOW } } }).details, /for: Bash\(npm ci\) \(mode default/);
  assert.strictEqual(perms({ settings: { permissions: { allow: [...SESSION_ALLOW, 'Bash(npm *)'] } } }).status, 'ok');
});

test('autopilot-check: tests that need Docker check the engine and run one spec at a time', () => {
  const { dir, write, g } = trackedRepo();
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ntests need: docker (Testcontainers)\n');
  g('commit', '-qam', 'docker');
  const opts = (code) => ({ settings: { permissions: { defaultMode: 'auto' } }, env: { TDD_FLOW_DOCKER_BIN: fakeBin('docker', `exit ${code}`) } });
  const up = autopilotCheck(dir, { runnable: 1 }, opts(0));
  assert.deepStrictEqual([up.ok, up.parallel, up.testsNeed, up.check('docker').status], [true, 1, 'docker (Testcontainers)', 'ok']);
  assert.deepStrictEqual([up.check('tests need').status, up.check('parallel').status], ['ok', 'ok']);
  assert.match(up.check('tests need').details, /parallel sessions share it/);
  assert.match(up.check('parallel').details, /^1 at a time, because the tests need docker/);
  const down = autopilotCheck(dir, { runnable: 1 }, opts(1));
  assert.deepStrictEqual([down.ok, down.check('docker').status], [false, 'fail']);
  assert.match(down.check('docker').fix, /start Docker Desktop/);
  const given = autopilotCheck(dir, { runnable: 1, parallel: 2 }, opts(0));
  assert.deepStrictEqual([given.parallel, given.check('parallel').status], [2, 'warn']);
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\n');
  g('commit', '-qam', 'no docker');
  const plain = autopilotCheck(dir, { runnable: 1 }, opts(1));
  assert.deepStrictEqual([plain.ok, plain.parallel, plain.check('docker'), plain.check('tests need')], [true, 3, undefined, undefined]);
  const bad = run(dir, 'autopilot-check', { parallel: 0 }, fakeGh([]));
  assert.match(bad.error, /parallel must be a positive whole number/);
});

test('autopilot-check: AC-10 warns when macOS Low Power Mode is on, calls only pmset -g, and stays silent otherwise', () => {
  const { dir } = trackedRepo();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-pmlog-')), 'args');
  const pmset = (out, code = 0) => fakeBin('pmset', `echo "$@" >> '${log}'\necho '${out}'\nexit ${code}`);
  const check = (env) => autopilotCheck(dir, { runnable: 1 }, { settings: { permissions: { defaultMode: 'auto' } }, env });
  const base = check({});
  const on = check({ TDD_FLOW_PMSET_BIN: pmset(' lowpowermode         1') });
  const c = on.checks.find((x) => x.status === 'warn' && /low power mode/i.test(`${x.name} ${x.details}`));
  assert.ok(c, 'a warn check about Low Power Mode');
  assert.match(c.details, /345 s/);
  assert.match(c.details, /580 s/);
  assert.ok(c.fix, 'has a fix');
  assert.deepStrictEqual([on.ok, on.parallel], [base.ok, base.parallel]);
  assert.deepStrictEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['-g']);
  const none = (env) => !/low power mode/i.test(JSON.stringify(check(env).checks));
  assert.ok(none({ TDD_FLOW_PMSET_BIN: pmset(' lowpowermode         0') }));
  assert.ok(none({ TDD_FLOW_PMSET_BIN: pmset(' sleep 1') }));
  assert.ok(none({ TDD_FLOW_PMSET_BIN: pmset(' lowpowermode 1', 1) }));
  assert.ok(none({ TDD_FLOW_PMSET_BIN: '/nonexistent/pmset' }));
  fs.rmSync(log);
  assert.ok(none({ TDD_FLOW_PLATFORM: 'linux', TDD_FLOW_PMSET_BIN: pmset(' lowpowermode 1') }));
  assert.strictEqual(fs.existsSync(log), false, 'pmset not called on other systems');
});

/** autopilot-check on a tracked repo with the given stack.md extra lines and tracked files ({path: text}), committed. */
function composeCheck(stackLines, files, input = { runnable: 1 }) {
  const { dir, write, g } = trackedRepo();
  write('.tdd-flow/stack.md', `test command (all): \`node -e 0\`\ntests need: none\n${stackLines}`);
  for (const [p, text] of Object.entries(files)) write(p, text);
  g('add', '-A');
  g('commit', '-qm', 'compose');
  return autopilotCheck(dir, input, { settings: { permissions: { defaultMode: 'auto' } }, env: { TDD_FLOW_DOCKER_BIN: fakeBin('docker', 'exit 0') } });
}
const PINNED_DB = 'services:\n  db:\n    image: postgres:18\n    container_name: app-db\n    volumes:\n      - ./storage/postgres:/var/lib/postgresql/data\n';

test('autopilot-check: a pinned compose file must not bind-mount an undeclared relative path', () => {
  const missing = composeCheck('', { 'docker-compose.yml': PINNED_DB });
  assert.deepStrictEqual([missing.ok, missing.check('shared paths').status], [false, 'fail']);
  assert.match(missing.check('shared paths').details, /docker-compose\.yml.*storage\/postgres/);
  assert.match(missing.check('shared paths').fix, /`shared paths: storage\/postgres`/);
  const declared = composeCheck('shared paths: storage/postgres\n', { 'docker-compose.yml': PINNED_DB });
  assert.deepStrictEqual([declared.ok, declared.check('shared paths').status], [true, 'ok']);
  const parent = composeCheck('shared paths: storage\n', { 'docker-compose.yml': PINNED_DB });
  assert.deepStrictEqual([parent.ok, parent.check('shared paths').status], [true, 'ok']);
});

test('autopilot-check: top-level name, long bind syntax, a subdirectory, an override file and short-syntax variants are read', () => {
  const r = composeCheck('', {
    'compose.yaml': 'name: app\nservices:\n  web:\n    volumes:\n      - type: bind\n        source: ./data\n        target: /data\n      - "./a:/x"\n      - ./b:/x:ro\n      - ./c\n',
    'compose.override.yml': 'services:\n  web:\n    volumes:\n      - ./d:/d\n',
    'docker/compose.yml': 'services:\n  db:\n    container_name: db\n    volumes:\n      - ../storage/postgres:/data\n',
    'svc/docker-compose.yml': 'services:\n  q:\n    volumes:\n      - ./e:/e\n',
    'svc/.env': 'COMPOSE_PROJECT_NAME=svc\n',
  });
  assert.strictEqual(r.check('shared paths').status, 'fail');
  assert.match(r.check('shared paths').fix, /`shared paths: a, b, c, d, data, storage\/postgres, svc\/e`/);
});

test('autopilot-check: an unpinned compose file, named volumes and absolute host paths pass with nothing declared', () => {
  const r = composeCheck('', {
    'docker-compose.yml': 'services:\n  db:\n    volumes:\n      - ./storage/postgres:/data\n',
    'infra/compose.yml': 'services:\n  db:\n    container_name: db\n    volumes:\n      - pgdata:/var/lib/x\n      - /srv/x:/x\nvolumes:\n  pgdata:\n',
  });
  assert.strictEqual(r.ok, true);
  assert.ok(!r.check('shared paths') || r.check('shared paths').status === 'ok');
});

test('autopilot-check: a ${VAR} source or an unreadable volumes value warns; a rejected declared path fails', () => {
  const vars = composeCheck('', { 'docker-compose.yml': 'services:\n  db:\n    container_name: db\n    volumes:\n      - ${DATA_DIR}:/data\n' });
  assert.deepStrictEqual([vars.ok, vars.check('shared paths').status], [true, 'warn']);
  assert.match(vars.check('shared paths').details, /\$\{DATA_DIR\}/);
  const flow = composeCheck('', { 'docker-compose.yml': 'services:\n  db:\n    container_name: db\n    volumes: ["./x:/x"]\n' });
  assert.deepStrictEqual([flow.ok, flow.check('shared paths').status], [true, 'warn']);
  const bad = composeCheck('shared paths: /srv/x\n', {});
  assert.deepStrictEqual([bad.ok, bad.check('shared paths').status], [false, 'fail']);
  assert.match(bad.check('shared paths').details, /shared path \/srv\/x: absolute/);
});

test('autopilot-check: tracked mounts and the repo root are code, not data; a placeholder-only data directory warns', () => {
  const r = composeCheck('', {
    'docker-compose.yml': 'services:\n  db:\n    container_name: db\n    volumes:\n      - ./nginx.conf:/etc/nginx/nginx.conf:ro\n      - .:/app\n      - ./db/init:/docker-entrypoint-initdb.d\n      - ./data/pg:/var/lib/postgresql/data\n',
    'nginx.conf': 'events {}\n', 'db/init/01.sql': 'select 1;\n', 'data/pg/.gitkeep': '',
  });
  assert.deepStrictEqual([r.ok, r.check('shared paths').status], [true, 'warn']);
  assert.match(r.check('shared paths').details, /data\/pg holds only tracked placeholders.*git rm --cached/);
  assert.doesNotMatch(r.check('shared paths').details, /nginx\.conf|db\/init/);
});

test('autopilot-check: a list at the indent of volumes:, a long entry starting with source:, and a compose file in a subdirectory are read', () => {
  const r = composeCheck('', {
    'docker-compose.yml': 'services:\n  db:\n    container_name: db\n    volumes:\n    - ./storage/postgres:/var/lib/postgresql/data\n    - source: ./storage/uploads\n      type: bind\n      target: /u\n',
    'infra/compose.yaml': 'services:\n  cache:\n    volumes:\n      - ./redis:/data\n', // project name "infra" in every worktree
  });
  assert.strictEqual(r.check('shared paths').status, 'fail');
  assert.match(r.check('shared paths').fix, /`shared paths: infra\/redis, storage\/postgres, storage\/uploads`/);
});

test('shared paths inside another one are dropped; backticks are stripped; a path with spaces or parentheses is rejected', () => {
  const { dir, write } = sharedRepo('`storage`, `storage/postgres`');
  write('storage/postgres/PG_VERSION', '18\n');
  const r = run(dir, 'worktree', { slug: '12-csv' }, fakeClaude([]));
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.shared, [{ path: 'storage', linked: true }]);
  assert.strictEqual(fs.lstatSync(path.join(dir, 'storage/postgres')).isDirectory(), true); // the main checkout is untouched
  assert.strictEqual(fs.readFileSync(path.join(r.result.path, 'storage/postgres/PG_VERSION'), 'utf8'), '18\n');
  const bad = sharedRepo('storage/postgres (database data)');
  assert.match(run(bad.dir, 'worktree', { slug: '12-csv' }, fakeClaude([])).error, /shared path storage\/postgres \(database data\): not a plain path/);
  const nested = composeCheck('', { 'docker-compose.yml': 'services:\n  db:\n    container_name: db\n    volumes:\n      - ./storage:/s\n      - ./storage/postgres:/p\n' });
  assert.match(nested.check('shared paths').fix, /`shared paths: storage`/);
});

test('autopilot-check: shared paths run one spec at a time unless --parallel is passed', () => {
  const one = composeCheck('shared paths: storage/postgres\n', {});
  assert.strictEqual(one.parallel, 1);
  assert.match(one.check('parallel').details, /^1 at a time, because worktrees share storage\/postgres/);
  const two = composeCheck('shared paths: storage/postgres\n', {}, { runnable: 1, parallel: 2 });
  assert.deepStrictEqual([two.parallel, two.check('parallel').status], [2, 'warn']);
});

test('autopilot-check: base suite runs once for two or more specs on a clean base checkout', () => {
  const { dir, write, g } = trackedRepo();
  const suite = (runnable) => autopilotCheck(dir, { runnable }, { settings: { permissions: { defaultMode: 'auto' } } });
  assert.match(suite(1).check('base suite').details, /^one spec; each session runs its own baseline/);
  assert.deepStrictEqual([suite(2).check('base suite').status, suite(2).ok], ['ok', true]);
  write('scratch.txt', 'x\n');
  assert.match(suite(2).check('base suite').details, /local changes/);
  fs.rmSync(path.join(dir, 'scratch.txt'));
  write('.tdd-flow/stack.md', 'test command (all): `node -e "process.exit(1)"`\n');
  g('commit', '-qam', 'red');
  const red = suite(2);
  assert.deepStrictEqual([red.ok, red.check('base suite').status], [false, 'fail']);
  assert.match(red.check('base suite').details, /fails on main, so every session would stop at its baseline/);
  g('switch', '-qc', 'other');
  assert.match(suite(2).check('base suite').details, /main checkout is on other, not main/);
});

test('autopilot-check: the local base must have what origin has, else the worktrees start from old code', () => {
  const { dir, g, write } = trackedRepo();
  const check = (runnable = 2) => autopilotCheck(dir, { runnable }, { settings: { permissions: { defaultMode: 'auto' } } });
  const noRemote = check();
  assert.deepStrictEqual([noRemote.ok, noRemote.check('base').status, noRemote.check('base suite').status], [true, 'warn', 'ok']);
  assert.match(noRemote.check('base').details, /^cannot fetch origin\/main \(.+\): worktrees start from the local main/);

  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-remote-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  g('remote', 'add', 'origin', remote);
  g('push', '-q', 'origin', 'main');
  assert.deepStrictEqual(check().check('base'), { name: 'base', status: 'ok', details: 'main is up to date with origin/main' });

  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-other-'));
  execFileSync('git', ['clone', '-q', remote, other]);
  const og = (...a) => execFileSync('git', a, { cwd: other, stdio: 'pipe' });
  og('-c', 'user.email=o@example.com', '-c', 'user.name=O', 'commit', '-q', '--allow-empty', '-m', 'merged on GitHub');
  og('push', '-q', 'origin', 'main');
  const behind = check();
  assert.deepStrictEqual([behind.ok, behind.check('base').status, behind.check('base').fix], [false, 'fail', 'run `! git pull --ff-only` in the main checkout']);
  assert.match(behind.check('base').details, /^main is 1 commit\(s\) behind origin\/main/);
  assert.match(behind.check('base suite').details, /^main is not in line with origin\/main/);
  g('switch', '-qc', 'other');
  assert.strictEqual(check().check('base').fix, 'run `! git fetch origin main:main`');
  g('switch', '-q', 'main');

  write('local.txt', 'x\n');
  g('add', 'local.txt');
  g('commit', '-qm', 'local only');
  const diverged = check().check('base');
  assert.strictEqual(diverged.status, 'fail');
  assert.match(diverged.details, /^main and origin\/main have diverged \(1 local, 1 on origin\)/);

  g('pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main');
  const ahead = check().check('base');
  assert.strictEqual(ahead.status, 'warn');
  assert.match(ahead.details, /^main has 2 commit\(s\) that are not on origin\/main, and every feature branch and PR gets them: \w+ Merge branch/);

  g('switch', '-q', 'other');
  g('branch', '-q', '-D', 'main');
  assert.deepStrictEqual(check(1).check('base'), { name: 'base', status: 'fail', details: 'there is no local main, only origin/main; worktrees branch from the local one', fix: 'run `! git branch main origin/main`' });
});

test('stack-fill writes tests need into stack.md when the detector left it out or kept the template hint', () => {
  const { dir, write, read } = repo();
  write('.tdd-flow/stack.md', 'test command (all): `npm test`\nci system: GitHub Actions\nnotes: x\n');
  assert.deepStrictEqual(run(dir, 'stack-fill', { testsNeed: 'docker (Testcontainers)' }).result, { added: true });
  assert.strictEqual(read('.tdd-flow/stack.md'), 'test command (all): `npm test`\ntests need: docker (Testcontainers)\nci system: GitHub Actions\nnotes: x\n');
  assert.deepStrictEqual(run(dir, 'stack-fill', { testsNeed: 'none' }).result, { added: false, reason: 'stack.md already has tests need' });
  write('.tdd-flow/stack.md', 'test command (all): `npm test`\ntests need:         (none | docker (...) | database (...))\n');
  run(dir, 'stack-fill', { testsNeed: 'none' });
  assert.strictEqual(read('.tdd-flow/stack.md'), 'test command (all): `npm test`\ntests need: none\n');
  write('.tdd-flow/stack.md', 'test command (all): `npm test`');
  run(dir, 'stack-fill', { testsNeed: 'database (local PostgreSQL)' });
  assert.strictEqual(read('.tdd-flow/stack.md'), 'test command (all): `npm test`\ntests need: database (local PostgreSQL)\n');
  assert.match(run(dir, 'stack-fill', {}).error, /testsNeed is required/);
  fs.rmSync(path.join(dir, '.tdd-flow/stack.md'));
  assert.deepStrictEqual(run(dir, 'stack-fill', { testsNeed: 'none' }).result, { added: false, reason: '.tdd-flow/stack.md is missing' });
});

/** Repo with an origin (bare) and a second clone that moves origin/main; on feature/12-csv. gen.js writes gen.json from src/. */
function syncRepo(generate = true) {
  const r = repo();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-remote-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  r.write('gen.js', "const fs = require('fs'); fs.writeFileSync('gen.json', JSON.stringify(fs.readdirSync('src').sort()) + '\\n');\n");
  r.write('src/a.txt', 'a\n');
  r.write('gen.json', '["a.txt"]\n');
  r.g('add', 'gen.js', 'src', 'gen.json');
  r.g('commit', '-qm', 'base');
  r.g('remote', 'add', 'origin', remote);
  r.g('push', '-q', 'origin', 'main');
  r.write('.tdd-flow/stack.md', `test command (all): \`node -e 0\`\n${generate ? 'generate command: `node gen.js`\ngenerated files: gen.json\n' : ''}`);
  r.g('switch', '-qc', 'feature/12-csv');
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-other-'));
  execFileSync('git', ['clone', '-q', remote, other]);
  const og = (...a) => execFileSync('git', a, { cwd: other, stdio: 'pipe' });
  og('config', 'user.email', 'o@example.com');
  og('config', 'user.name', 'O');
  const onBase = (files) => {
    for (const [p, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(other, p)), { recursive: true }); fs.writeFileSync(path.join(other, p), s); }
    og('add', '-A');
    og('commit', '-qm', 'base moves');
    og('push', '-q', 'origin', 'main');
  };
  const commitHere = (files, msg = 'feature work') => {
    for (const [p, s] of Object.entries(files)) r.write(p, s);
    r.g('add', '-A', '--', ...Object.keys(files));
    r.g('commit', '-qm', msg);
  };
  const onBaseAfterPull = (files) => { og('pull', '-q', 'origin', 'main'); onBase(files); };
  const parents = () => r.g('log', '-1', '--format=%P').toString().trim().split(' ').length;
  return { ...r, onBase, onBaseAfterPull, commitHere, parents, head: () => r.g('rev-parse', 'HEAD').toString().trim() };
}

test('sync-base merges a moved base, and leaves an up-to-date branch alone', () => {
  const s = syncRepo(false);
  s.commitHere({ 'src/b.txt': 'b\n' });
  const head = s.head();
  assert.deepStrictEqual(run(s.dir, 'sync-base', { base: 'main' }).result, { base: 'main', merged: false, upToDate: true, regenerated: [] });
  assert.strictEqual(s.head(), head);
  s.onBase({ 'src/c.txt': 'c\n' });
  const r = run(s.dir, 'sync-base', { base: 'main' });
  assert.deepStrictEqual(r.result, { base: 'main', merged: true, upToDate: false, regenerated: [] });
  assert.strictEqual(s.parents(), 2);
  assert.strictEqual(s.read('src/c.txt'), 'c\n');
});

test('sync-base aborts on a conflict outside the generated files', () => {
  const s = syncRepo();
  s.commitHere({ 'src/a.txt': 'mine\n' });
  s.onBase({ 'src/a.txt': 'theirs\n' });
  const head = s.head();
  const r = run(s.dir, 'sync-base', { base: 'main' }).result;
  assert.deepStrictEqual([r.conflict, r.files, r.merged], [true, ['src/a.txt'], false]);
  assert.match(r.reason, /origin\/main conflicts with this branch in src\/a\.txt/);
  assert.strictEqual(s.head(), head);
  assert.strictEqual(s.read('src/a.txt'), 'mine\n');
  assert.strictEqual(s.g('status', '--porcelain', '--untracked-files=no').toString(), '');
});

test('sync-base keeps both sides of a CHANGELOG and of a listed append-only file when each side only added lines', () => {
  const s = syncRepo(false);
  s.write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\nappend-only files: docs/log.txt\n');
  s.commitHere({ 'CHANGELOG.md': '# Changelog\n\n- old\n', 'docs/log.txt': 'one\n' }, 'seed');
  s.g('push', '-q', 'origin', 'HEAD:main');
  s.commitHere({ 'CHANGELOG.md': '# Changelog\n\n- mine\n- old\n', 'docs/log.txt': 'one\nmine\n' });
  s.onBaseAfterPull({ 'CHANGELOG.md': '# Changelog\n\n- theirs\n- old\n', 'docs/log.txt': 'one\ntheirs\n' });
  const r = run(s.dir, 'sync-base', { base: 'main' }).result;
  assert.deepStrictEqual(r, { base: 'main', merged: true, upToDate: false, regenerated: [], unioned: ['CHANGELOG.md', 'docs/log.txt'] });
  assert.strictEqual(s.read('CHANGELOG.md'), '# Changelog\n\n- mine\n- theirs\n- old\n');
  assert.strictEqual(s.read('docs/log.txt'), 'one\nmine\ntheirs\n');
  assert.deepStrictEqual([s.parents(), s.g('status', '--porcelain', '--untracked-files=no').toString()], [2, '']);
});

test('sync-base keeps both sides of a CHANGELOG and regenerates a conflicting generated file in the same merge', () => {
  const s = syncRepo();
  s.commitHere({ 'CHANGELOG.md': '# Changelog\n\n- old\n' }, 'seed');
  s.g('push', '-q', 'origin', 'HEAD:main');
  s.commitHere({ 'CHANGELOG.md': '# Changelog\n\n- mine\n- old\n', 'src/b.txt': 'b\n', 'gen.json': '["a.txt","b.txt"]\n' });
  s.onBaseAfterPull({ 'CHANGELOG.md': '# Changelog\n\n- theirs\n- old\n', 'src/c.txt': 'c\n', 'gen.json': '["a.txt","c.txt"]\n' });
  const r = run(s.dir, 'sync-base', { base: 'main' }).result;
  assert.deepStrictEqual(r, { base: 'main', merged: true, upToDate: false, regenerated: ['gen.json'], unioned: ['CHANGELOG.md'] });
  assert.strictEqual(s.read('CHANGELOG.md'), '# Changelog\n\n- mine\n- theirs\n- old\n');
  assert.strictEqual(s.read('gen.json'), '["a.txt","b.txt","c.txt"]\n');
  assert.deepStrictEqual([s.parents(), s.g('status', '--porcelain').toString()], [2, '']);
});

test('sync-base does not union a CHANGELOG whose line one side changed, a deleted one, or one next to a real conflict', () => {
  for (const [mine, theirs, alsoConflict] of [
    ['# Changelog\n\n- old, reworded\n', '# Changelog\n\n- theirs\n- old\n', false],
    [null, '# Changelog\n\n- theirs\n- old\n', false],
    ['# Changelog\n\n- mine\n- old\n', '# Changelog\n\n- theirs\n- old\n', true],
  ]) {
    const s = syncRepo(false);
    s.commitHere({ 'CHANGELOG.md': '# Changelog\n\n- old\n' }, 'seed');
    s.g('push', '-q', 'origin', 'HEAD:main');
    if (mine === null) { s.g('rm', '-q', 'CHANGELOG.md'); s.g('commit', '-qm', 'drop'); } else s.commitHere({ 'CHANGELOG.md': mine });
    if (alsoConflict) s.commitHere({ 'src/a.txt': 'mine\n' });
    s.onBaseAfterPull({ 'CHANGELOG.md': theirs, ...(alsoConflict ? { 'src/a.txt': 'theirs\n' } : {}) });
    const head = s.head();
    const r = run(s.dir, 'sync-base', { base: 'main' }).result;
    assert.deepStrictEqual([r.conflict, r.merged, r.unioned], [true, false, undefined]);
    assert.match(r.reason, alsoConflict ? /in src\/a\.txt$/ : /in CHANGELOG\.md$/);
    assert.deepStrictEqual([s.head(), s.g('status', '--porcelain', '--untracked-files=no').toString()], [head, '']);
  }
});

test('sync-base resolves a conflict in a generated file by regenerating it in the merge commit', () => {
  const s = syncRepo();
  s.commitHere({ 'src/b.txt': 'b\n', 'gen.json': '["a.txt","b.txt"]\n' });
  s.onBase({ 'src/c.txt': 'c\n', 'gen.json': '["a.txt","c.txt"]\n' });
  const r = run(s.dir, 'sync-base', { base: 'main' }).result;
  assert.deepStrictEqual(r, { base: 'main', merged: true, upToDate: false, regenerated: ['gen.json'] });
  assert.strictEqual(s.read('gen.json'), '["a.txt","b.txt","c.txt"]\n');
  assert.strictEqual(s.parents(), 2);
  assert.strictEqual(s.g('status', '--porcelain').toString(), '');
});

test('sync-base without a merge commits stale generated files, and refuses a generate that touches other files', () => {
  const s = syncRepo();
  s.commitHere({ 'src/b.txt': 'b\n' });
  const r = run(s.dir, 'sync-base', { base: 'main' }).result;
  assert.deepStrictEqual(r, { base: 'main', merged: false, upToDate: true, regenerated: ['gen.json'] });
  assert.strictEqual(s.g('log', '-1', '--format=%s').toString().trim(), 'chore(12-csv): regenerate gen.json');
  s.commitHere({ 'gen.js': "require('fs').writeFileSync('src/a.txt', 'touched\\n');\n" }, 'bad generator');
  s.onBase({ 'src/c.txt': 'c\n' });
  const head = s.head();
  const bad = run(s.dir, 'sync-base', { base: 'main' }).result;
  assert.deepStrictEqual([bad.generateFailed, bad.merged], [true, false]);
  assert.match(bad.reason, /changed files outside generated files: src\/a\.txt/);
  assert.strictEqual(s.head(), head);
  assert.strictEqual(s.read('src/a.txt'), 'a\n');
  assert.strictEqual(s.g('status', '--porcelain', '--untracked-files=no').toString(), '');
});

test('sync-base: an untracked file that was there before the generate command is not counted as its change', () => {
  const s = syncRepo();
  s.write('notes/todo.txt', 'later\n');
  s.commitHere({ 'src/b.txt': 'b\n', 'gen.json': '["a.txt","b.txt"]\n' });
  s.onBase({ 'src/c.txt': 'c\n', 'gen.json': '["a.txt","c.txt"]\n' });
  const r = run(s.dir, 'sync-base', { base: 'main' }).result;
  assert.deepStrictEqual(r, { base: 'main', merged: true, upToDate: false, regenerated: ['gen.json'] });
  assert.strictEqual(s.g('status', '--porcelain').toString(), '?? notes/\n');
  // Resumed after `again`: the list is the one taken before the generator started, so a file it wrote still counts.
  s.commitHere({ 'gen.js': "require('fs').writeFileSync('stray.txt', 'x\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);\n" }, 'slow generator');
  s.onBaseAfterPull({ 'src/d.txt': 'd\n' });
  const first = run(s.dir, 'sync-base', { base: 'main' }, { TDD_FLOW_CALL_MS: '300' }).result;
  assert.strictEqual(first.running, true);
  let next = first;
  for (let i = 0; i < 20 && next.running; i++) next = run(s.dir, 'sync-base', { base: 'main' }, { TDD_FLOW_CALL_MS: '300' }).result;
  assert.strictEqual(next.generateFailed, true);
  assert.match(next.reason, /outside generated files: stray\.txt$/);
});

test('sync-base: a CHANGELOG union followed by a failing generate command leaves the branch as it was', () => {
  const s = syncRepo();
  s.commitHere({ 'CHANGELOG.md': '# Changelog\n\n- old\n' }, 'seed');
  s.g('push', '-q', 'origin', 'HEAD:main');
  s.commitHere({ 'CHANGELOG.md': '# Changelog\n\n- mine\n- old\n', 'gen.js': 'process.exit(3);\n' });
  s.onBaseAfterPull({ 'CHANGELOG.md': '# Changelog\n\n- theirs\n- old\n' });
  const head = s.head();
  const r = run(s.dir, 'sync-base', { base: 'main' }).result;
  assert.deepStrictEqual([r.generateFailed, r.merged], [true, false]);
  assert.strictEqual(s.head(), head);
  assert.strictEqual(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: s.dir }).status, 1);
  assert.strictEqual(s.g('status', '--porcelain').toString(), '');
  assert.strictEqual(s.read('CHANGELOG.md'), '# Changelog\n\n- mine\n- old\n');
});

test('sync-base refuses the base branch and uncommitted changes', () => {
  const s = syncRepo(false);
  s.write('src/a.txt', 'dirty\n');
  assert.match(run(s.dir, 'sync-base', { base: 'main' }).error, /uncommitted changes/);
  s.g('checkout', '-q', '--', 'src/a.txt');
  s.g('switch', '-q', 'main');
  assert.match(run(s.dir, 'sync-base', { base: 'main' }).error, /runs on a feature branch, not on main/);
});

test('a blocked run can carry a decision: run-report checks it, board and runs-wait show it', () => {
  const { dir } = trackedRepo();
  const env = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'done', status: 'idle' }]);
  const decision = { id: 'Q-3', question: 'Should an empty report export only the header?', recommendation: 'yes, header only',
    options: ['header only', 'no file, 204'], tasks: ['T-2'] };
  const r = run(dir, 'run-report', { slug: '12-csv', status: 'blocked', session: 's-1', details: 'T-2: AC-1 allows two behaviours', decision });
  assert.deepStrictEqual(r.result.decision, decision);
  assert.match(run(dir, 'run-report', { slug: '12-csv', status: 'blocked', decision: { ...decision, id: '3' } }).error, /decision\.id must be the spec's question id/);
  assert.match(run(dir, 'run-report', { slug: '12-csv', status: 'blocked', decision: { id: 'Q-3', question: 'x' } }).error, /decision\.recommendation is required/);
  assert.match(run(dir, 'run-report', { slug: '12-csv', status: 'done', decision }).error, /decision goes with status blocked/);
  const b = run(dir, 'board', { slugs: ['12-csv'] }, env).result;
  assert.deepStrictEqual(b.rows[0].decision, decision);
  assert.match(b.table, /\| 12-csv \| blocked \| 0\/3 · T-1 Docker compose \| decision Q-3: Should an empty report export only the header\? \|/);
  const w = run(dir, 'runs-wait', { slugs: ['12-csv'] }, env).result;
  assert.deepStrictEqual([w.finished[0].status, w.finished[0].decision], ['blocked', decision]);
});

test('branch resets a phase an earlier run left behind, also when already on the feature branch', () => {
  const { dir, read, write } = repo();
  write('.tdd-flow/state.json', '{"feature":"12-csv","phase":"RED","task":"T-2"}\n');
  assert.deepStrictEqual(run(dir, 'branch', { slug: '12-csv' }).result, { branch: 'feature/12-csv', phaseReset: 'RED' });
  assert.deepStrictEqual(JSON.parse(read('.tdd-flow/state.json')), { feature: '12-csv', phase: 'IDLE', task: 'T-2' });
  write('.tdd-flow/state.json', '{"feature":"12-csv","phase":"GREEN","task":"T-2"}\n');
  assert.deepStrictEqual(run(dir, 'branch', { slug: '12-csv' }).result, { branch: 'feature/12-csv', phaseReset: 'GREEN' });
  assert.deepStrictEqual(run(dir, 'branch', { slug: '12-csv' }).result, { branch: 'feature/12-csv' });
  // No state.json: none is created.
  fs.rmSync(path.join(dir, '.tdd-flow/state.json'));
  run(dir, 'branch', { slug: '12-csv' });
  assert.ok(!fs.existsSync(path.join(dir, '.tdd-flow/state.json')));
});

test('add-secret-scan removes the file again when its commit fails, and commits its own leftover', () => {
  const { dir, g } = trackedRepo();
  g('switch', '-q', '-c', 'feature/12-csv');
  const file = path.join(dir, '.github/workflows/secret-scan.yml');
  const hook = path.join(dir, '.git/hooks/pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
  const failed = run(dir, 'add-secret-scan', {}).result;
  assert.strictEqual(failed.committed, false);
  assert.match(failed.reason, /git commit failed: hook says no/);
  assert.ok(!fs.existsSync(file));
  assert.strictEqual(g('status', '--porcelain').toString(), '');
  fs.rmSync(hook);
  assert.strictEqual(run(dir, 'add-secret-scan', {}).result.committed, true);
  assert.match(run(dir, 'add-secret-scan', {}).result.reason, /already exists/);
  // A leftover of an earlier failed run (untracked, same content) is committed; another untracked file is left alone.
  g('reset', '-q', 'HEAD~1');
  assert.strictEqual(run(dir, 'add-secret-scan', {}).result.committed, true);
  g('reset', '-q', 'HEAD~1');
  fs.appendFileSync(file, '# my own scan\n');
  const other = run(dir, 'add-secret-scan', {}).result;
  assert.strictEqual(other.committed, false);
  assert.match(other.reason, /exists but is not committed/);
  assert.match(fs.readFileSync(file, 'utf8'), /# my own scan/);
});

/** Fake `gh` answering by its first two arguments: {'pr checks': {out, err, code}}; a key may end in `*`. */
function scriptedGh(answers) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const cases = Object.entries(answers).map(([k, a]) => `  ${k.replace(/ /g, '\\ ')}) ${a.out != null ? `printf '%s\\n' ${q(a.out)};` : ''} ${a.err ? `printf '%s\\n' ${q(a.err)} >&2;` : ''} exit ${a.code || 0} ;;`);
  return { TDD_FLOW_GH_BIN: fakeBin('gh', `case "$1 $2" in\n${cases.join('\n')}\n  *) echo "unexpected: gh $*" >&2; exit 1 ;;\nesac`) };
}
/** The test repo with a GitHub origin (nothing is fetched). */
function githubRepo() {
  const r = repo();
  r.g('remote', 'add', 'origin', 'https://github.com/o/r.git');
  return r;
}

test('preflight falls back off GitHub, and reports a missing or logged-out gh', () => {
  const off = run(repo().dir, 'preflight', {});
  assert.strictEqual(off.fallback, true);
  assert.match(off.error, /tracker is none; the script handles GitHub only/);
  const { dir } = githubRepo();
  const missing = run(dir, 'preflight', {}, { TDD_FLOW_GH_BIN: path.join(os.tmpdir(), 'tdd-flow-no-gh-here') }).result;
  assert.deepStrictEqual([missing.cliReady, missing.cliFix], [false, 'Install the GitHub CLI (https://cli.github.com), then run: gh auth login']);
  const out = run(dir, 'preflight', {}, scriptedGh({ 'auth status': { err: 'You are not logged into any GitHub hosts.', code: 1 } })).result;
  assert.deepStrictEqual([out.cliReady, out.cliFix], [false, 'gh auth login']);
});

test('preflight reads tasks, issue, token scope, the open PR and counts only a committed secret scan', () => {
  const { dir, g, write } = githubRepo();
  g('switch', '-q', '-c', 'feature/12-csv');
  const env = scriptedGh({
    'auth status': { err: "  - Token scopes: 'gist', 'repo', 'workflow'" },
    'pr view': { out: JSON.stringify({ url: 'https://github.com/o/r/pull/9', state: 'OPEN', reviewDecision: '' }) },
  });
  const p = run(dir, 'preflight', {}, env).result;
  assert.deepStrictEqual(
    [p.slug, p.base, p.branch, p.openTasks, p.issueId, p.cliReady, p.workflowScope, p.existingPr, p.reviewDecision, p.secretScan, p.hasCi],
    ['12-csv', 'main', 'feature/12-csv', ['T-1', 'T-2', 'T-20'], '12', true, true, 'https://github.com/o/r/pull/9', 'NONE', 'not_github', false]);
  write('.github/workflows/ci.yml', 'on: push\n');
  g('add', '.github');
  g('commit', '-qm', 'ci');
  const scan = () => run(dir, 'preflight', {}, env).result.secretScan;
  assert.strictEqual(scan(), 'missing');
  write('.github/workflows/secret-scan.yml', 'jobs:\n  gitleaks:\n');
  assert.strictEqual(scan(), 'missing'); // not committed: it does not run in CI
  g('add', '.github');
  g('commit', '-qm', 'scan');
  assert.strictEqual(scan(), 'present');
});

test('pr-status: an open PR counts only when it shows the local HEAD', () => {
  const { dir, g } = githubRepo();
  g('switch', '-q', '-c', 'feature/12-csv');
  const head = g('rev-parse', 'HEAD').toString().trim();
  const view = (p) => scriptedGh({ 'pr view': { out: JSON.stringify(p) } });
  const ok = run(dir, 'pr-status', { branch: 'feature/12-csv' }, view({ url: 'https://github.com/o/r/pull/9', state: 'OPEN', headRefOid: head })).result;
  assert.deepStrictEqual([ok.open, ok.pushed, ok.prUrl, ok.reason], [true, true, 'https://github.com/o/r/pull/9', undefined]);
  // An older PR of the branch is open, but the refused push left it on an earlier commit. (https is not allowed here:
  // the ls-remote check fails at once instead of reaching the network, and the reason stays.)
  const stale = run(dir, 'pr-status', { branch: 'feature/12-csv' }, { ...view({ url: 'https://github.com/o/r/pull/9', state: 'OPEN', headRefOid: 'abc1234def' }), GIT_ALLOW_PROTOCOL: 'file' }).result;
  assert.deepStrictEqual([stale.open, stale.pushed], [true, false]);
  assert.match(stale.reason, /the push did not reach origin/);
  const merged = run(dir, 'pr-status', { branch: 'feature/12-csv' }, view({ url: 'https://github.com/o/r/pull/9', state: 'MERGED', headRefOid: head })).result;
  assert.strictEqual(merged.open, false);
  assert.match(merged.reason, /is MERGED, not open/);
  const none = run(dir, 'pr-status', { branch: 'feature/12-csv' }, scriptedGh({ 'pr view': { err: 'no pull requests found for branch "feature/12-csv"', code: 1 } })).result;
  assert.deepStrictEqual([none.open, none.pushed, none.prUrl], [false, false, undefined]);
  assert.match(none.reason, /no pull request exists for feature\/12-csv/);
  assert.match(run(dir, 'pr-status', {}, scriptedGh({ 'pr view': { err: 'HTTP 502', code: 1 } })).error, /HTTP 502/);
  assert.strictEqual(run(repo().dir, 'pr-status', {}).fallback, true);
});

test('pr-status: when origin already has HEAD but the PR lags, it asks GitHub once more', () => {
  const { dir, g } = repo();
  // A local bare repo whose path reads as GitHub: ls-remote works without the network.
  const origin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-origin-')), 'github.com', 'o', 'r.git');
  fs.mkdirSync(origin, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', origin]);
  g('remote', 'add', 'origin', origin);
  g('switch', '-q', '-c', 'feature/12-csv');
  const head = g('rev-parse', 'HEAD').toString().trim();
  // gh answers with the old commit first, then with `second`; the count of calls is kept in a file.
  const ghLagging = (second) => {
    const n = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghn-')), 'n');
    const view = (oid) => `printf '%s\\n' '${JSON.stringify({ url: 'https://github.com/o/r/pull/9', state: 'OPEN', headRefOid: oid })}'`;
    return { TDD_FLOW_PR_RETRY_MS: '1', TDD_FLOW_GH_BIN: fakeBin('gh', `echo x >> '${n}'\nif [ "$(wc -l < '${n}')" -gt 1 ]; then ${view(second)}; else ${view('abc1234def')}; fi`), N: n };
  };
  const calls = (env) => fs.readFileSync(env.N, 'utf8').split('\n').filter(Boolean).length;
  // The branch is not on origin: the push did not arrive, no second question.
  const notPushed = ghLagging(head);
  const missing = run(dir, 'pr-status', { branch: 'feature/12-csv' }, notPushed).result;
  assert.deepStrictEqual([missing.pushed, calls(notPushed)], [false, 1]);
  assert.match(missing.reason, /the push did not reach origin/);
  g('push', '-q', origin, 'feature/12-csv');
  // Origin has HEAD and the PR catches up: pushed.
  const catchesUp = ghLagging(head);
  const ok = run(dir, 'pr-status', { branch: 'feature/12-csv' }, catchesUp).result;
  assert.deepStrictEqual([ok.open, ok.pushed, ok.reason, calls(catchesUp)], [true, true, undefined, 2]);
  // Origin has HEAD, the PR still shows the old commit: a reason that says so, not "the push did not reach origin".
  const stays = ghLagging('abc1234def');
  const lag = run(dir, 'pr-status', { branch: 'feature/12-csv' }, stays).result;
  assert.deepStrictEqual([lag.pushed, calls(stays)], [false, 2]);
  assert.match(lag.reason, /origin has .* but the pull request .* still shows abc1234; run pr-status again/);
});

/** Runs workflows/deploy.js (mode "pr") with scripted CLI outputs (by command) and agent replies (by label). */
async function runDeploy({ cliOut, agents }) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'deploy.js'), 'utf8').replace(/^export const meta/m, 'const meta');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const calls = [];
  const agent = async (prompt, o) => {
    if (o.agentType === 'tdd-flow:script-runner') {
      const cmd = prompt.match(/tdd-flow (\S+) <</)[1];
      calls.push(cmd);
      const r = cliOut[cmd];
      const out = r && r.ok ? { ...r, shape: shapeOf(r.result).join(' ') } : r || { ok: false, shape: '', error: `no scripted output for ${cmd}` };
      return { ...out, shapeHash: hashOf(out.shape || '') };
    }
    calls.push(o.label);
    return agents[o.label];
  };
  const result = await new AsyncFunction('args', 'agent', 'phase', 'log', src)({ feature: '12-csv' }, agent, () => {}, () => {});
  return { result, calls };
}
const PREFLIGHT_OK = { ok: true, result: { slug: '12-csv', base: 'main', branch: 'feature/12-csv', cliReady: true, hasCi: true, openTasks: [], secretScan: 'present' } };

test('deploy: a refused push never reports pr_open, even when the agent reports a PR URL', async () => {
  // symple-crm 04.12.2026: the push-gate refused the push (tsc TS2740), deploy still said pr_open.
  const { result, calls } = await runDeploy({
    cliOut: { preflight: PREFLIGHT_OK, 'pr-status': { ok: true, result: { open: false, pushed: false, reason: 'no pull request exists for feature/12-csv' } } },
    agents: { 'open PR': { pushed: true, prUrl: 'https://github.com/o/r/pull/5' } },
  });
  assert.deepStrictEqual(calls, ['preflight', 'open PR', 'pr-status']);
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.prUrl, undefined);
  assert.match(result.details, /no pull request exists for feature\/12-csv/);
});

test('deploy: the agent reporting a refused push is blocked with its reason', async () => {
  const { result } = await runDeploy({
    cliOut: { preflight: PREFLIGHT_OK },
    agents: { 'open PR': { pushed: false, blockReason: 'push-gate: tsc failed (TS2740 in apps/web/tests/unit/e2e-stack.test.ts)' } },
  });
  assert.strictEqual(result.status, 'blocked');
  assert.match(result.details, /TS2740/);
  assert.match(result.next, /run \/tdd-flow:deploy again/);
});

test('deploy off GitHub: an agent reporting pushed false with a PR URL is blocked, not pr_open', async () => {
  // The 04.12.2026 incident's reply shape. Off GitHub there is no pr-status, so the agent's `pushed` is the only check.
  const { result, calls } = await runDeploy({
    cliOut: { preflight: { ok: false, shape: '', fallback: true, error: 'tracker is azure-devops; the script handles GitHub only' } },
    agents: {
      'preflight (agent)': { slug: '12-csv', base: 'main', branch: 'feature/12-csv', cliReady: true, hasCi: true, openTasks: [], secretScan: 'not_github' },
      'open PR': { pushed: false, prUrl: 'https://dev.azure.com/o/p/_git/r/pullrequest/9', blockReason: 'pre-push hook: lint failed' },
    },
  });
  assert.ok(!calls.includes('pr-status'));
  assert.strictEqual(result.status, 'blocked');
  assert.match(result.details, /lint failed/);
});

test('deploy: an older open PR whose head is not the local HEAD is blocked; a confirmed PR is pr_open', async () => {
  const open = (pushed) => runDeploy({
    cliOut: { preflight: PREFLIGHT_OK, 'pr-status': { ok: true, result: { open: true, pushed, prUrl: 'https://github.com/o/r/pull/9', ...(pushed ? {} : { reason: 'the push did not reach origin' }) } } },
    agents: { 'open PR': { pushed: true, prUrl: 'https://github.com/o/r/pull/9' } },
  });
  const stale = (await open(false)).result;
  assert.strictEqual(stale.status, 'blocked');
  assert.match(stale.details, /the push did not reach origin/);
  const ok = (await open(true)).result;
  assert.deepStrictEqual([ok.status, ok.prUrl], ['pr_open', 'https://github.com/o/r/pull/9']);
  assert.match(ok.next, /\/steward 9/);
});

/** Runs workflows/tdd-implement.js with one setup task. CLI replies come by command; like the real relay agent, a reply keeps only the fields of the schema it is given. */
async function runImplement({ cliOut, agents, args }) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'tdd-implement.js'), 'utf8').replace(/^export const meta/m, 'const meta');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const prompts = {}, calls = [], logs = [];
  const agent = async (prompt, o) => {
    prompts[o.label] = prompt;
    calls.push(o.label);
    if (o.agentType === 'tdd-flow:script-runner') {
      const cmd = prompt.match(/tdd-flow (\S+) <</)[1];
      const r = cliOut[cmd];
      if (!r) return { ok: false, shape: '', error: `no scripted output for ${cmd}`, shapeHash: hashOf('') };
      const props = o.schema.properties.result.properties;
      const result = Object.fromEntries(Object.entries(r.result).filter(([k]) => k in props));
      return { ok: true, result, shape: shapeOf(r.result).join(' '), shapeHash: hashOf(shapeOf(r.result).join(' ')) };
    }
    // An array answers the calls with this label one after the other (the last answer repeats).
    const a = agents[o.label];
    return Array.isArray(a) ? (a.length > 1 ? a.shift() : a[0]) : a;
  };
  const result = await new AsyncFunction('args', 'agent', 'phase', 'log', src)(args || { feature: '12-csv' }, agent, () => {}, (m) => logs.push(String(m)));
  return { result, prompts, calls, logs };
}

test('R1-1 the review prompt names the test areas the suite answered from an earlier pass', async () => {
  const task = { id: 'T-1', title: 'Setup', done: false, kind: 'setup', behaviours: [{ ref: 'AC-1', text: 'x' }], verify: [] };
  const { result, prompts } = await runImplement({
    cliOut: {
      plan: { result: { slug: '12-csv', status: 'approved', approved: true, testAll: 'npm test', testSingle: 'npm test', baselinePass: true, taskCount: 1, openIds: ['T-1'], tasks: [task] } },
      branch: { result: { branch: 'feature/12-csv' } },
      suite: { result: { ran: true, pass: true, command: 'cmd-b', areas: ['a/', 'b/'], cachedAreas: ['a/'] } },
      commit: { result: { committed: true, ticked: true, sha: 'abc1234' } },
    },
    agents: {
      'T-1 SETUP': { suitePass: true, filesChanged: [], summary: 'done', verifyResults: [] },
      'T-1 review 1': { verdict: 'APPROVE', testsPass: true, findings: [], uncoveredAcs: [] },
    },
  });
  assert.strictEqual(result.status, 'implemented');
  assert.match(prompts['T-1 review 1'], /a\/ answered by an earlier pass/);
});

test('ci-watch: pending returns again and keeps its state, a failure brings the log, review status and what merging runs', () => {
  const { dir, write } = githubRepo();
  const stFile = path.join(dir, '.git', 'tdd-flow-ci-watch.json');
  const checks = (bucket) => ({ out: JSON.stringify([{ name: 't', state: 'X', bucket, link: 'https://github.com/o/r/actions/runs/1/job/2', workflow: 'ci' }]), code: bucket === 'pending' ? 8 : 0 });
  const pending = run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, scriptedGh({ 'pr checks': checks('pending') }));
  assert.strictEqual(pending.again, true);
  assert.deepStrictEqual(pending.result, { status: 'pending', pendingChecks: ['ci / t'] });
  assert.strictEqual(JSON.parse(fs.readFileSync(stFile, 'utf8')).key, 'pr:5');
  write('.github/workflows/deploy.yml', 'name: deploy\non:\n  push:\n    branches: [main]\njobs:\n  d:\n    steps:\n      - run: ./deploy.sh\n');
  const failed = run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, scriptedGh({
    'pr checks': checks('fail'),
    'run view': { out: 't\tstep\t2026-01-01T10:00:00.1234567Z Error: boom' },
    'pr view': { out: '{"reviewDecision":"CHANGES_REQUESTED"}' },
  })).result;
  const { onMerge, ...rest } = failed;
  assert.deepStrictEqual(rest, { status: 'failed', runUrl: 'https://github.com/o/r/actions/runs/1', failingJob: 'ci / t', log: 'Error: boom', reviewDecision: 'CHANGES_REQUESTED' });
  assert.match(onMerge, /^Merging into main runs: deploy \(has deploy\/release steps\)/);
  assert.ok(!fs.existsSync(stFile));
});

test('ci-watch: GitHub not reachable returns again and keeps the watch, a real gh error still ends it', () => {
  const { dir } = githubRepo();
  const stFile = path.join(dir, '.git', 'tdd-flow-ci-watch.json');
  const off = run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, scriptedGh({ 'pr checks': { err: 'error connecting to api.github.com\ncheck your internet connection', code: 1 } }));
  assert.strictEqual(off.again, true);
  assert.strictEqual(off.result.status, 'pending');
  assert.match(off.result.offline, /error connecting to api\.github\.com/);
  assert.ok(fs.existsSync(stFile));
  const denied = run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, scriptedGh({ 'pr checks': { err: 'HTTP 404: Not Found', code: 1 } })).result;
  assert.deepStrictEqual(denied, { status: 'unknown', error: 'HTTP 404: Not Found' });
});

test('ci-watch: no checks after the grace period, a timeout, a stale state file and a commit watch', () => {
  const { dir, g } = githubRepo();
  const stFile = path.join(dir, '.git', 'tdd-flow-ci-watch.json');
  const seed = (key, agoMs) => fs.writeFileSync(stFile, JSON.stringify({ key, start: Date.now() - agoMs }));
  seed('pr:5', 200000);
  const none = run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, scriptedGh({ 'pr checks': { err: 'no checks reported on the feature/x branch', code: 1 } })).result;
  assert.strictEqual(none.status, 'none');
  assert.ok(!fs.existsSync(stFile));
  const pending = scriptedGh({ 'pr checks': { out: JSON.stringify([{ name: 't', bucket: 'pending', link: '', workflow: '' }]), code: 8 } });
  seed('pr:5', 31 * 60000);
  assert.deepStrictEqual(run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, pending).result, { status: 'timeout' });
  assert.ok(!fs.existsSync(stFile));
  // A state file left by an aborted run (older than the watch plus 10 minutes) starts a new watch.
  seed('pr:5', 41 * 60000);
  assert.strictEqual(run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, pending).again, true);
  assert.ok(JSON.parse(fs.readFileSync(stFile, 'utf8')).start > Date.now() - 60000);
  // After the merge: the runs of the commit, skipped counts as passed, plus its deployments.
  const sha = g('rev-parse', 'HEAD').toString().trim();
  const c = run(dir, 'ci-watch', { commit: sha, callSeconds: 1 }, scriptedGh({
    'run list': { out: JSON.stringify([{ databaseId: 3, name: 'd', workflowName: 'deploy', status: 'completed', conclusion: 'skipped', url: 'https://github.com/o/r/actions/runs/3' }]) },
    'api *': { out: '[]' },
  })).result;
  assert.deepStrictEqual(c, { status: 'passed', runUrl: 'https://github.com/o/r/actions/runs/3', commit: sha, deployments: [] });
});

test('context fetches a GitHub issue, reads a spec file, keeps text, and reports the feature state.json names', () => {
  const { dir, write } = githubRepo();
  const issue = { number: 12, title: 'CSV export', body: 'Export the report.', labels: [{ name: 'feature' }],
    comments: [{ author: { login: 'ann' }, body: 'Header too' }], url: 'https://github.com/o/r/issues/12' };
  const r = run(dir, 'context', { input: '#12' }, scriptedGh({ 'issue view': { out: JSON.stringify(issue) } })).result;
  assert.strictEqual(r.kind, 'issue');
  assert.deepStrictEqual(r.req, { ok: true, title: 'CSV export', source: 'https://github.com/o/r/issues/12', issueId: '12', slug: '12-csv-export',
    text: 'CSV export\n\nExport the report.\n\nLabels: feature\n\nComment by @ann:\nHeader too' });
  assert.deepStrictEqual(r.state, { feature: '12-csv', specStatus: 'approved' });
  const gone = run(dir, 'context', { input: 'https://github.com/o/r/issues/99' }, scriptedGh({ 'issue view': { err: 'GraphQL: Could not resolve to an issue', code: 1 } })).result;
  assert.match(gone.note, /^gh issue view failed: GraphQL/);
  write('docs/req.md', '# Bulk import\n\nUsers upload a CSV.\n');
  const f = run(dir, 'context', { input: 'docs/req.md' }).result;
  assert.deepStrictEqual([f.kind, f.req.title, f.req.slug, f.req.source], ['file', 'Bulk import', 'bulk-import', 'docs/req.md']);
  const t = run(dir, 'context', { input: 'Users export the report as CSV' }).result;
  assert.deepStrictEqual([t.kind, t.req], ['text', undefined]);
  write('.tdd-flow/state.json', '{"feature":"99-gone","phase":"IDLE","task":"T-1"}\n');
  assert.deepStrictEqual(run(dir, 'context', { input: 'x' }).result.state, { feature: '99-gone', specStatus: 'missing' });
  write('.tdd-flow/state.json', '{"feature":null,"phase":"IDLE","task":null}\n');
  assert.strictEqual(run(dir, 'context', { input: 'x' }).result.state, undefined);
  assert.strictEqual(run(repo().dir, 'context', { input: '#12' }).result.note, 'not a GitHub issue in this repo');
});

test('board keeps the other specs when one worktree entry cannot be read', () => {
  const { dir } = trackedRepo();
  run(dir, 'worktree', { slug: '12-csv' });
  run(dir, 'run-report', { slug: '12-csv', status: 'done', prUrl: 'https://github.com/o/r/pull/7' });
  fs.symlinkSync(path.join(dir, 'no-such-dir'), path.join(dir, '.claude/worktrees/zz-dangling'));
  assert.deepStrictEqual(run(dir, 'board', {}, fakeClaude([])).result.rows.map((r) => [r.slug, r.status]), [['12-csv', 'done']]);
});

/** A spec with a title, one AC, out of scope items and the given `## Resolved questions` lines. */
const decidedSpec = (title, resolved) => `# ${title}\n\n- Slug: x\n- Status: approved\n\n## Acceptance criteria\n\n### AC-1 Export works\n- **Given** a report\n- **When** exported\n- **Then** a file\n\n## Out of scope\n\n- PDF export\n- Scheduling\n\n## Open questions\n\n## Resolved questions\n\n${resolved}\n\n## Task breakdown\n\n- Q-9 not in the section - **Answer:** ignored (01.01.2026) → no change\n`;

test('decisions parses resolved questions with continuation lines, skips malformed lines, leaves out the asking slug', () => {
  const { dir, g, write } = trackedRepo();
  write('.tdd-flow/features/a-export/spec.md', decidedSpec('CSV export', [
    '- Q-1 Include hidden columns? - **Answer:** no, only visible ones (03.11.2026) → AC-1',
    '- Q-2 Which delimiter',
    '  for European locales? - **Answer:** semicolon, as decided in b-import Q-1 (04.11.2026) → EC-1, T-2',
    '- Q-3 Malformed, no answer here',
    '- Q-4 Sort - by name or date? - **Answer:** assumption accepted: by name (see AC-1 (old)) (05.11.2026) → no change',
    'stray prose line',
  ].join('\n')));
  write('.tdd-flow/features/b-import/spec.md', decidedSpec('CSV import', '- Q-1 Delimiter? - **Answer:** semicolon (01.11.2026) → AC-1'));
  g('add', '.tdd-flow');
  g('commit', '-qm', 'specs with decisions');
  const r = run(dir, 'decisions', { slug: 'b-import' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.decisions, [
    { slug: 'a-export', title: 'CSV export', id: 'Q-1', question: 'Include hidden columns?', answer: 'no, only visible ones', date: '03.11.2026', where: 'AC-1' },
    { slug: 'a-export', title: 'CSV export', id: 'Q-2', question: 'Which delimiter for European locales?', answer: 'semicolon, as decided in b-import Q-1', date: '04.11.2026', where: 'EC-1, T-2' },
    { slug: 'a-export', title: 'CSV export', id: 'Q-4', question: 'Sort - by name or date?', answer: 'assumption accepted: by name (see AC-1 (old))', date: '05.11.2026', where: 'no change' },
  ]);
  assert.deepStrictEqual(r.result.conflicts, []);
  assert.strictEqual(r.result.skippedLines, 2);
  assert.deepStrictEqual(run(dir, 'decisions', {}).result.decisions.map((d) => `${d.slug} ${d.id}`), ['a-export Q-1', 'a-export Q-2', 'a-export Q-4', 'b-import Q-1']);
  assert.match(run(dir, 'decisions', { slug: '../x' }).error, /invalid feature slug/);
});

test('decisions leaves out the answers a background session decided itself', () => {
  const { dir, g, write } = trackedRepo();
  write('.tdd-flow/features/a-export/spec.md', decidedSpec('CSV export', [
    '- Q-1 Delimiter? - **Answer:** semicolon (03.11.2026) → AC-1',
    '- Q-2 How are T-2 and T-3 cut? - **Answer:** decided by the session: merge T-2 and T-3 (04.11.2026) → T-2',
    '  Not taken: keep both and weaken the test.',
  ].join('\n')));
  g('add', '.tdd-flow');
  g('commit', '-qm', 'spec with a session decision');
  const r = run(dir, 'decisions', {});
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.decisions.filter((d) => d.slug === 'a-export').map((d) => d.id), ['Q-1']);
  assert.strictEqual(r.result.skippedLines, 0);
});

test('context with a feature reads the requirement from the spec Source and keeps the folder slug', () => {
  const { dir, g, write } = trackedRepo();
  write('docs/req.md', '# CSV export renamed\n\nUsers export a report.\n');
  write('.tdd-flow/features/a-export/spec.md', decidedSpec('CSV export', '- Q-1 Delimiter? - **Answer:** semicolon (03.11.2026) → AC-1').replace('- Slug: x', '- Source: docs/req.md\n- Slug: a-export'));
  write('.tdd-flow/features/b-text/spec.md', decidedSpec('From a prompt', '').replace('- Slug: x', '- Source: prompt\n- Slug: b-text'));
  g('add', '.tdd-flow', 'docs');
  g('commit', '-qm', 'specs');
  const r = run(dir, 'context', { feature: 'a-export' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.spec, { slug: 'a-export', title: 'CSV export', status: 'approved', source: 'docs/req.md' });
  assert.deepStrictEqual([r.result.req.slug, r.result.req.text], ['a-export', '# CSV export renamed\n\nUsers export a report.\n']);
  const [specs, decisions] = digestOf(r.result);
  assert.ok(!specs.some((s) => s.slug === 'a-export'));
  assert.deepStrictEqual(decisions.map((d) => d.slug), []);
  // A spec written from prompt text has no requirement to fetch.
  const t = run(dir, 'context', { feature: 'b-text' }).result;
  assert.deepStrictEqual([t.spec.source, t.req], ['prompt', undefined]);
  assert.match(run(dir, 'context', { feature: 'missing' }).error, /no spec at/);
  assert.match(run(dir, 'context', { feature: '../x' }).error, /invalid feature slug/);
});

test('decisions prefers the worktree copy, reads feature/* branches, and works from a worktree', () => {
  const { dir, g, wt } = withWorktree();
  // A spec that exists only on its branch (spec-branch / an interactive run).
  g('switch', '-qc', 'feature/c-branch');
  fs.mkdirSync(path.join(dir, '.tdd-flow/features/c-branch'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.tdd-flow/features/c-branch/spec.md'), decidedSpec('Branch only', '- Q-1 Branch? - **Answer:** yes (02.11.2026) → no change'));
  g('add', '.tdd-flow/features/c-branch');
  g('commit', '-qm', 'branch spec');
  g('switch', '-q', 'main');
  assert.ok(!fs.existsSync(path.join(dir, '.tdd-flow/features/c-branch')));
  // The worktree's uncommitted answer is newer than the committed spec.
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/spec.md'), decidedSpec('CSV', '- Q-1 Header row? - **Answer:** always (05.11.2026) → AC-1'));
  const fromMain = run(dir, 'decisions', {}).result.decisions.map((d) => `${d.slug} ${d.id} ${d.answer}`);
  assert.deepStrictEqual(fromMain, ['12-csv Q-1 always', 'c-branch Q-1 yes']);
  const fromWt = run(wt, 'decisions', { slug: '12-csv' });
  assert.strictEqual(fromWt.ok, true, fromWt.error);
  assert.deepStrictEqual(fromWt.result.decisions.map((d) => `${d.slug} ${d.id}`), ['c-branch Q-1']);
  assert.deepStrictEqual(run(wt, 'decisions', {}).result.decisions.map((d) => d.slug), ['12-csv', 'c-branch']);
});

/** The digest files of a context result: [specs, decisions] as parsed JSON Lines. */
const digestOf = (r) => [r.digest.specsFile, r.digest.decisionsFile].map((f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('context writes the other specs and their decisions to digest files, without the spec being analysed', () => {
  const { dir, g, write } = trackedRepo();
  write('.tdd-flow/features/a-export/spec.md', decidedSpec('CSV export', '- Q-1 Delimiter? - **Answer:** semicolon (03.11.2026) → AC-1'));
  write('.tdd-flow/features/a-export/tasks.md', '- [ ] T-1 Export (AC-1)\n');
  g('add', '.tdd-flow');
  g('commit', '-qm', 'spec');
  write('docs/req.md', '# CSV export\n\nAgain.\n');
  const r = run(dir, 'context', { input: 'Users import a CSV' });
  assert.strictEqual(r.ok, true, r.error);
  // The output names the files and counts; the lists themselves are not in it (the relay agent cannot retype 150 KB).
  assert.strictEqual(r.result.otherSpecs, undefined);
  assert.strictEqual(r.result.decisions, undefined);
  assert.deepStrictEqual([r.result.digest.otherSpecs, r.result.digest.decisions], [2, 1]);
  assert.strictEqual(r.shape, '');
  const [specs, decisions] = digestOf(r.result);
  const byslug = Object.fromEntries(specs.map((x) => [x.slug, x]));
  assert.deepStrictEqual(Object.keys(byslug), ['12-csv', 'a-export']);
  const a = byslug['a-export'];
  assert.deepStrictEqual([a.title, a.status, a.acs, a.outOfScope], ['CSV export', 'approved', [{ id: 'AC-1', name: 'Export works' }], ['PDF export', 'Scheduling']]);
  assert.strictEqual(a.path, 'main:.tdd-flow/features/a-export/spec.md');
  assert.deepStrictEqual(byslug['12-csv'].acs.map((c) => c.id), ['AC-1', 'AC-2']);
  assert.deepStrictEqual(decisions.map((d) => `${d.slug} ${d.id} ${d.answer}`), ['a-export Q-1 semicolon']);
  // The files are in the checkout, ignored by a .gitignore of their own: git status stays clean.
  assert.ok(r.result.digest.specsFile.startsWith(fs.realpathSync(dir)) || r.result.digest.specsFile.startsWith(dir));
  assert.strictEqual(g('status', '--porcelain', '--untracked-files=all').toString().split('\n').filter((l) => l.includes('digest')).length, 0);
  // A file input whose slug names an existing spec leaves that spec out.
  const f = run(dir, 'context', { input: 'docs/req.md' }).result;
  assert.strictEqual(f.req.slug, 'csv-export');
  write('docs/req.md', '# A export\n\nAgain.\n');
  const again = run(dir, 'context', { input: 'docs/req.md' }).result;
  const [s2, d2] = digestOf(again);
  assert.deepStrictEqual([s2.map((x) => x.slug), d2], [['12-csv'], []]);
});

test('context of a repo with many specs stays small: the relayed output does not grow with the specs', () => {
  const { dir, g, write } = trackedRepo();
  for (let i = 0; i < 60; i++) {
    write(`.tdd-flow/features/s${i}-x/spec.md`, decidedSpec(`Spec ${i}`, `- Q-1 Long question ${'x'.repeat(300)}? - **Answer:** ${'y'.repeat(300)} (03.11.2026) → AC-1`));
  }
  g('add', '.tdd-flow');
  g('commit', '-qm', 'specs');
  const out = execFileSync(process.execPath, [CLI, 'context'], { cwd: dir, input: JSON.stringify({ feature: 's0-x' }) }).toString();
  assert.ok(out.length < 4000, `context printed ${out.length} bytes`);
  const r = JSON.parse(out);
  assert.deepStrictEqual([r.result.digest.otherSpecs, r.result.digest.decisions], [60, 59]);
  assert.strictEqual(digestOf(r.result)[0].some((x) => x.slug === 's0-x'), false);
});

// ---------- phase, suite {phase}, answer-decision (0.25.0) ----------
const PHASE_VALUES = ['RED', 'GREEN', 'REFACTOR', 'SETUP', 'REVIEW', 'IDLE'];

test('phase writes each allowed value and keeps feature and task, through a rename', () => {
  const { dir, read } = repo();
  const file = path.join(dir, '.tdd-flow/state.json');
  let previous = 'IDLE';
  for (const phase of PHASE_VALUES) {
    const ino = fs.statSync(file).ino;
    const r = run(dir, 'phase', { phase });
    assert.strictEqual(r.ok, true, r.error);
    assert.deepStrictEqual(r.result, { phase, previous });
    assert.deepStrictEqual(JSON.parse(read('.tdd-flow/state.json')), { feature: '12-csv', phase, task: 'T-1' });
    assert.notStrictEqual(fs.statSync(file).ino, ino); // a new file renamed over the old one: never half written
    previous = phase;
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, '.tdd-flow')).filter((f) => f.endsWith('.tmp')), []);
});

test('phase refuses other values and a broken state.json, and creates no state.json', () => {
  const { dir, read, write } = repo();
  const bad = run(dir, 'phase', { phase: 'review' });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /RED, GREEN, REFACTOR, SETUP, REVIEW, IDLE/);
  assert.match(run(dir, 'phase', {}).error, /RED, GREEN, REFACTOR, SETUP, REVIEW, IDLE/);
  assert.strictEqual(JSON.parse(read('.tdd-flow/state.json')).phase, 'IDLE');
  write('.tdd-flow/state.json', '{"feature":');
  assert.match(run(dir, 'phase', { phase: 'RED' }).error, /state\.json/);
  fs.rmSync(path.join(dir, '.tdd-flow/state.json'));
  assert.deepStrictEqual(run(dir, 'phase', { phase: 'RED' }).result, { skipped: 'no state.json' });
  assert.ok(!fs.existsSync(path.join(dir, '.tdd-flow/state.json')));
});

test('suite with phase REVIEW leaves REVIEW in state.json, and status shows it as review', () => {
  const { dir, read } = repo();
  assert.strictEqual(run(dir, 'suite', { phase: 'REVIEW' }).result.pass, true);
  assert.deepStrictEqual(JSON.parse(read('.tdd-flow/state.json')), { feature: '12-csv', phase: 'REVIEW', task: 'T-1' });
  assert.match(run(dir, 'suite', { phase: 'LATER' }).error, /RED, GREEN, REFACTOR, SETUP, REVIEW, IDLE/);
  // status: REVIEW shows as review, also for a blocked spec; IDLE keeps the older fallback.
  const t = trackedRepo();
  const env = fakeClaude([{ id: 's-1', kind: 'background', name: 'csv-export-flow', state: 'working' }]);
  run(t.dir, 'run-report', { slug: '12-csv', status: 'running', session: 's-1' });
  const wt = run(t.dir, 'worktree', { slug: '12-csv' }).result.path;
  const stateFile = path.join(wt, '.tdd-flow/state.json');
  fs.writeFileSync(stateFile, '{"feature":"12-csv","phase":"REVIEW","task":"T-1"}\n');
  assert.strictEqual(run(t.dir, 'status', {}, env).result.rows[0].phase, 'review');
  fs.writeFileSync(stateFile, '{"feature":"12-csv","phase":"IDLE","task":"T-1"}\n');
  assert.strictEqual(run(t.dir, 'status', {}, env).result.rows[0].phase, 'review');
  run(t.dir, 'run-report', { slug: '12-csv', status: 'blocked', details: 'x' });
  assert.strictEqual(run(t.dir, 'status', {}, env).result.rows[0].phase, '');
  fs.writeFileSync(stateFile, '{"feature":"12-csv","phase":"REVIEW","task":"T-1"}\n');
  assert.strictEqual(run(t.dir, 'status', {}, env).result.rows[0].phase, 'review');
});

test('tdd-implement takes an implemented spec from the planning agent as it does from the CLI plan', () => {
  const wf = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'tdd-implement.js'), 'utf8');
  assert.match(wf, /approved = true if it is "approved" or "implemented"/);
  assert.match(wf, /if \(!plan\.approved && plan\.status !== 'implemented' && !opt\.force\) throw/);
  const { dir, write } = repo();
  write('.tdd-flow/features/12-csv/spec.md', SPEC.replace('Status: approved', 'Status: implemented'));
  assert.strictEqual(run(dir, 'plan', { feature: '12-csv' }).result.approved, true);
});

test('the agents set the phase through tdd-flow phase, and the workflow passes phase REVIEW to suite', () => {
  const agents = path.join(__dirname, '..', 'agents');
  const calls = (f) => [...fs.readFileSync(path.join(agents, f), 'utf8').matchAll(/tdd-flow phase <<'TDD_FLOW_JSON'\n\s*\{"phase": "([A-Z]+)"\}\n\s*TDD_FLOW_JSON/g)].map((m) => m[1]);
  for (const f of fs.readdirSync(agents)) {
    const text = fs.readFileSync(path.join(agents, f), 'utf8');
    for (const re of [/set (its )?`phase`/i, /`phase`[^.\n]*state\.json/i, /state\.json[^.\n]*\b(set|write|change)\b[^.\n]*phase/i]) {
      assert.doesNotMatch(text, re, `${f} still edits the phase in state.json by hand`);
    }
  }
  assert.deepStrictEqual(calls('test-writer.md'), ['RED', 'RED', 'RED']);
  assert.deepStrictEqual(calls('implementer.md'), ['GREEN', 'REFACTOR', 'REFACTOR', 'SETUP']);
  const wf = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'tdd-implement.js'), 'utf8');
  assert.match(wf, /cli\('suite', \{ phase: 'REVIEW' \}/);
});

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const today = () => { const d = new Date(); return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`; };
const OPEN_QUESTIONS = '## Open questions\n\n- Q-1 Keep the header row? - *assumption if unanswered:* yes\n' +
  '- Q-2 Should an empty report export only the header? - *assumption if unanswered:* header only\n  - Options: header only / no file, 204\n  - Blocks: T-2\n\n';
const Q2_DECISION = { id: 'Q-2', question: 'Should an empty report export only the header?', recommendation: 'header only', options: ['header only', 'no file, 204'], tasks: ['T-2'] };

/** A spec blocked on Q-2 in its worktree (spec committed on feature/12-csv), with the given fake claude. */
function blockedSpec({ spec = SPEC.replace('## Edge cases', `${OPEN_QUESTIONS}## Edge cases`), tasks = TASKS, sessions } = {}) {
  const w = withWorktree();
  const wg = (...a) => execFileSync('git', ['-C', w.wt, ...a], { stdio: 'pipe' }).toString().trim();
  const specFile = path.join(w.wt, '.tdd-flow/features/12-csv/spec.md');
  fs.writeFileSync(specFile, spec);
  fs.writeFileSync(path.join(w.wt, '.tdd-flow/features/12-csv/tasks.md'), tasks);
  wg('commit', '-qam', 'docs(12-csv): open Q-2');
  run(w.dir, 'run-report', { slug: '12-csv', status: 'blocked', session: 'old-1', details: 'T-2 needs a decision', decision: Q2_DECISION });
  const claude = loggingClaude(sessions || [{ id: 'old-1', kind: 'background', name: 'csv-export-flow', state: 'done', cwd: w.wt }]);
  const runFileJson = () => JSON.parse(fs.readFileSync(path.join(w.dir, '.git/tdd-flow/runs/12-csv.json'), 'utf8'));
  return { ...w, wg, specFile, claude, runFileJson, answer: (inp, env = claude.env) => run(w.dir, 'answer-decision', { slug: '12-csv', id: 'Q-2', answer: 'header only', ...inp }, env) };
}

test('answer-decision moves the entry to a new Resolved questions section, commits, replaces the session and reports running', () => {
  const b = blockedSpec();
  const r = b.answer({ where: 'AC-1' });
  assert.strictEqual(r.ok, true, r.error);
  const spec = fs.readFileSync(b.specFile, 'utf8');
  assert.ok(spec.includes('## Open questions\n\n- Q-1 Keep the header row? - *assumption if unanswered:* yes\n\n' +
    `## Resolved questions\n\n- Q-2 Should an empty report export only the header? - **Answer:** header only (${today()}) → AC-1\n  - Options: header only / no file, 204\n  - Blocks: T-2\n\n## Edge cases`), spec);
  assert.match(spec, /Status: approved/);
  // decisions parses the moved entry.
  const d = run(b.dir, 'decisions', {}).result.decisions.find((x) => x.slug === '12-csv');
  assert.deepStrictEqual([d.id, d.question, d.answer, d.date], ['Q-2', 'Should an empty report export only the header?', 'header only', today()]);
  assert.match(d.where, /^AC-1\b/);
  // The commit holds the spec folder only.
  assert.strictEqual(b.wg('log', '-1', '--format=%s'), 'docs(12-csv): answer Q-2');
  assert.strictEqual(b.wg('show', '--name-only', '--format=', 'HEAD'), '.tdd-flow/features/12-csv/spec.md');
  // The old session (done) is removed and its free name reused; the new one starts in the worktree.
  assert.match(b.claude.log(), /^rm old-1$/m);
  assert.match(b.claude.log(), new RegExp(`^--bg -n csv-export-flow /tdd-flow:implement-spec 12-csv main in ${esc(b.wt)}$`, 'm'));
  assert.deepStrictEqual(r.result, { slug: '12-csv', id: 'Q-2', answer: 'header only', session: 'new-7', name: 'csv-export-flow', attach: 'claude attach new-7', notes: [] });
  const runNow = b.runFileJson();
  assert.deepStrictEqual([runNow.status, runNow.session, runNow.decision], ['running', 'new-7', undefined]);
  // Answered: a second call errors and changes nothing.
  const again = b.answer({});
  assert.match(again.error, /already answered or another question/);
  assert.strictEqual(fs.readFileSync(b.specFile, 'utf8'), spec);
});

test('answer-decision appends to an existing Resolved questions section, where defaults to no change', () => {
  const resolved = '## Resolved questions\n\n- Q-1 Delimiter? - **Answer:** semicolon (03.11.2026) → AC-1\n\n';
  const b = blockedSpec({ spec: SPEC.replace('## Edge cases', `${OPEN_QUESTIONS}${resolved}## Edge cases`).replace('- Q-1 Keep the header row? - *assumption if unanswered:* yes\n', '') });
  const r = b.answer({ name: 'csv-header-answer' });
  assert.strictEqual(r.ok, true, r.error);
  const spec = fs.readFileSync(b.specFile, 'utf8');
  assert.ok(spec.includes('## Open questions\n\n## Resolved questions\n\n- Q-1 Delimiter? - **Answer:** semicolon (03.11.2026) → AC-1\n' +
    `- Q-2 Should an empty report export only the header? - **Answer:** header only (${today()}) → no change\n  - Options: header only / no file, 204\n  - Blocks: T-2\n\n## Edge cases`), spec);
  assert.strictEqual((spec.match(/## Resolved questions/g) || []).length, 1);
  assert.strictEqual(r.result.name, 'csv-header-answer');
  assert.match(b.claude.log(), /^--bg -n csv-header-answer /m);
});

test('answer-decision for an implemented spec needs an open task first, then sets approved', () => {
  const ticked = TASKS.replace(/\[ \]/g, '[x]');
  const b = blockedSpec({ spec: SPEC.replace('## Edge cases', `${OPEN_QUESTIONS}## Edge cases`).replace('Status: approved', 'Status: implemented'), tasks: ticked });
  const head = b.wg('rev-parse', 'HEAD');
  const before = fs.readFileSync(b.specFile, 'utf8');
  const r = b.answer({});
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /add the task for the answer first/);
  assert.strictEqual(fs.readFileSync(b.specFile, 'utf8'), before);
  assert.strictEqual(b.wg('rev-parse', 'HEAD'), head);
  assert.strictEqual(b.claude.log(), '');
  assert.strictEqual(b.runFileJson().status, 'blocked');
  // The model adds the task for the answer (uncommitted); then the spec goes back to approved in the same commit.
  fs.writeFileSync(path.join(b.wt, '.tdd-flow/features/12-csv/tasks.md'), `${ticked}- [ ] T-21 Header-only export (AC-1)\n`);
  const ok = b.answer({});
  assert.strictEqual(ok.ok, true, ok.error);
  assert.match(fs.readFileSync(b.specFile, 'utf8'), /Status: approved/);
  assert.strictEqual(b.wg('show', '--name-only', '--format=', 'HEAD'), '.tdd-flow/features/12-csv/spec.md\n.tdd-flow/features/12-csv/tasks.md');
});

test('answer-decision keeps a working session and picks a name from the slug', () => {
  const b = blockedSpec({ sessions: [{ id: 'old-1', kind: 'background', name: 'csv-export-flow', state: 'working', cwd: '/elsewhere' }] });
  const r = b.answer({});
  assert.strictEqual(r.ok, true, r.error);
  assert.doesNotMatch(b.claude.log(), /^rm /m);
  assert.strictEqual(r.result.name, 'csv');
  assert.match(r.result.notes.join('\n'), /old-1.*working/);
  // Unknown session list: no rm either.
  const u = blockedSpec();
  const broken = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-claude-')), 'claude');
  fs.writeFileSync(broken, `#!/bin/sh\nif [ "$1" = agents ]; then exit 1; fi\necho "$@" >> "${broken}.log"\necho "backgrounded · new-8 · $3"\n`, { mode: 0o755 });
  const ru = u.answer({}, { TDD_FLOW_CLAUDE_BIN: broken });
  assert.strictEqual(ru.ok, true, ru.error);
  assert.doesNotMatch(fs.readFileSync(`${broken}.log`, 'utf8'), /^rm /m);
  assert.match(ru.result.notes.join('\n'), /not removed/);
  assert.strictEqual(ru.result.session, 'new-8');
});

test('answer-decision errors on a wrong id or a run that is not blocked, without touching files', () => {
  const b = blockedSpec();
  const before = fs.readFileSync(b.specFile, 'utf8');
  for (const inp of [{ id: 'Q-9' }, { id: '2' }, { answer: ' ' }]) {
    const r = b.answer(inp);
    assert.strictEqual(r.ok, false, JSON.stringify(inp));
  }
  assert.match(b.answer({ id: 'Q-9' }).error, /already answered or another question/);
  run(b.dir, 'run-report', { slug: '12-csv', status: 'running', session: 'old-1' });
  assert.match(b.answer({}).error, /already answered or another question/);
  assert.strictEqual(fs.readFileSync(b.specFile, 'utf8'), before);
  assert.strictEqual(b.wg('log', '-1', '--format=%s'), 'docs(12-csv): open Q-2');
  assert.strictEqual(b.claude.log(), '');
});

test('answer-decision stops at the restart when claude --bg prints no id, and a rerun finishes the job', () => {
  const b = blockedSpec();
  const noId = loggingClaude([{ id: 'old-1', kind: 'background', name: 'csv-export-flow', state: 'done', cwd: '/x' }], { bgOut: 'something went wrong' });
  const r = b.answer({}, noId.env);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /step 6.*backgrounded/);
  assert.strictEqual(b.wg('log', '-1', '--format=%s'), 'docs(12-csv): answer Q-2'); // earlier steps stay
  assert.strictEqual(b.runFileJson().status, 'blocked');
  const again = b.answer({});
  assert.strictEqual(again.ok, true, again.error);
  assert.strictEqual(b.wg('log', '-2', '--format=%s'), 'docs(12-csv): answer Q-2\ndocs(12-csv): open Q-2'); // no second commit
  assert.strictEqual((fs.readFileSync(b.specFile, 'utf8').match(/Q-2 /g) || []).length, 1);
  assert.strictEqual(b.runFileJson().session, 'new-7');
});

// ---------- status position and link numbers, restart (0.27.0) ----------
const RENUMBERED = Array.from({ length: 16 }, (_, i) => `- [${i === 0 ? 'x' : ' '}] T-${10 + i} Task number ${10 + i} (AC-1)`).join('\n') + '\n';

test('status returns the open task position of a renumbered list, null when all are ticked, and the issue and PR numbers', () => {
  const { dir, wt } = withWorktree();
  const tasksFile = path.join(wt, '.tdd-flow/features/12-csv/tasks.md');
  fs.writeFileSync(tasksFile, RENUMBERED);
  run(dir, 'run-report', { slug: '12-csv', status: 'blocked', details: 'tests fail', prUrl: 'https://github.com/o/r/pull/24' });
  const row = () => run(dir, 'status', {}, fakeClaude([])).result.rows[0];
  const r = row();
  assert.deepStrictEqual([r.done, r.total, r.current, r.position], [1, 16, 'T-11 Task number 11', 2]);
  assert.deepStrictEqual([r.issueNumber, r.prNumber], [12, 24]);
  fs.writeFileSync(tasksFile, RENUMBERED.replace(/\[ \]/g, '[x]'));
  assert.deepStrictEqual([row().current, row().position], ['', null]);
  // URLs without /issues/<n> or /pull/<n> give no number.
  fs.writeFileSync(path.join(wt, '.tdd-flow/features/12-csv/spec.md'), SPEC.replace(/Source: .*/, 'Source: https://dev.azure.com/o/p/_workitems/edit/25'));
  run(dir, 'run-report', { slug: '12-csv', status: 'blocked', details: 'tests fail', prUrl: 'https://example.test/pr/7' });
  assert.deepStrictEqual([row().issueUrl, row().issueNumber, row().prNumber], ['https://dev.azure.com/o/p/_workitems/edit/25', null, null]);
});

/** Main checkout with the 12-csv worktree, a run file from `report` (none when null) and a logging fake claude. */
function restartable(report, sessions = [{ id: 'old-1', kind: 'background', name: 'csv-export-flow', state: 'done', status: 'idle' }]) {
  const w = withWorktree();
  if (report) run(w.dir, 'run-report', { slug: '12-csv', ...report });
  const claude = loggingClaude(sessions);
  const runFile = path.join(w.dir, '.git/tdd-flow/runs/12-csv.json');
  const runFileJson = () => (fs.existsSync(runFile) ? JSON.parse(fs.readFileSync(runFile, 'utf8')) : null);
  return { ...w, claude, runFileJson, restart: (inp = {}, env = claude.env) => run(w.dir, 'restart', { slug: '12-csv', ...inp }, env) };
}

test('restart refuses a running or done run and a run with a decision, and changes nothing', () => {
  const cases = [
    [{ status: 'running', session: 'old-1' }, [{ id: 'old-1', kind: 'background', name: 'csv-export-flow', state: 'working' }], /running/],
    [{ status: 'done', session: 'old-1', prUrl: 'https://github.com/o/r/pull/7' }, undefined, /done/],
    [{ status: 'blocked', session: 'old-1', details: 'T-2 needs a decision', decision: Q2_DECISION }, undefined, /decision Q-2.*answer-decision/],
  ];
  for (const [report, sessions, why] of cases) {
    const r = restartable(report, sessions);
    const before = r.runFileJson();
    const out = r.restart();
    assert.strictEqual(out.ok, false, report.status);
    assert.match(out.error, why);
    assert.strictEqual(r.claude.log(), '');
    assert.deepStrictEqual(r.runFileJson(), before);
  }
  // Without the session list it cannot tell whether the session still works: refused too.
  const r = restartable({ status: 'blocked', session: 'old-1', details: 'tests fail' });
  const broken = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-claude-')), 'claude');
  fs.writeFileSync(broken, `#!/bin/sh\necho "$@" >> "${broken}.log"\nexit 1\n`, { mode: 0o755 });
  const out = r.restart({}, { TDD_FLOW_CLAUDE_BIN: broken });
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /claude agents/);
  assert.doesNotMatch(fs.readFileSync(`${broken}.log`, 'utf8'), /^(rm|--bg) /m);
  // A slug that is not a spec.
  assert.match(r.restart({ slug: '99-nothing' }).error, /no spec/);
});

test('restart starts a blocked run without decision again: old session removed, run running with the new id', () => {
  const r = restartable({ status: 'blocked', session: 'old-1', details: 'tests fail' });
  const out = r.restart();
  assert.strictEqual(out.ok, true, out.error);
  assert.deepStrictEqual(out.result, { slug: '12-csv', session: 'new-7', name: 'csv-export-flow', attach: 'claude attach new-7', notes: [] });
  assert.match(r.claude.log(), /^rm old-1$/m);
  assert.match(r.claude.log(), new RegExp(`^--bg -n csv-export-flow /tdd-flow:implement-spec 12-csv main in ${esc(r.wt)}$`, 'm'));
  assert.deepStrictEqual([r.runFileJson().status, r.runFileJson().session], ['running', 'new-7']);
  // A second restart is refused: the new session is starting.
  assert.match(r.restart().error, /is starting/);
});

test('restart with a rejected shared path stops before the old session is removed', () => {
  const r = restartable({ status: 'blocked', session: 'old-1', details: 'tests fail' });
  fs.appendFileSync(path.join(r.dir, '.tdd-flow/stack.md'), 'shared paths: /srv/x\n');
  const before = r.runFileJson();
  const out = r.restart();
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /restart step 4 \(prepare the worktree\): shared path \/srv\/x: absolute/);
  assert.doesNotMatch(r.claude.log(), /^(rm|--bg) /m);
  assert.deepStrictEqual(r.runFileJson(), before);
});

test('restart refuses a young starting run file and restarts one older than the grace', () => {
  const r = restartable(null, []); // withWorktree() ran the worktree command: the run file says starting
  assert.strictEqual(r.runFileJson().status, 'starting');
  assert.match(r.restart().error, /is starting/);
  age(r.dir, '12-csv', 5);
  const out = r.restart();
  assert.strictEqual(out.ok, true, out.error);
  assert.deepStrictEqual([r.runFileJson().status, r.runFileJson().session], ['running', 'new-7']);
});

test('restart keeps a working old session, takes a given name, and restarts a stalled run or one without any session', () => {
  const working = restartable({ status: 'blocked', session: 'old-1', details: 'tests fail' }, [{ id: 'old-1', kind: 'background', name: 'csv-export-flow', state: 'working' }]);
  const w = working.restart({ name: 'csv-again' });
  assert.strictEqual(w.ok, true, w.error);
  assert.doesNotMatch(working.claude.log(), /^rm /m);
  assert.match(w.result.notes.join('\n'), /old-1.*working/);
  assert.match(working.claude.log(), /^--bg -n csv-again /m);
  assert.strictEqual(working.restart({ name: 'Not Kebab' }).ok, false);

  // Stalled: the run says running, its session is idle without a report.
  const stalled = restartable({ status: 'running', session: 'old-1' }, [{ id: 'old-1', kind: 'background', name: 'csv-export-flow', state: 'done', status: 'idle' }]);
  const old = new Date(Date.now() - 10 * 60000).toISOString();
  const file = path.join(stalled.dir, '.git/tdd-flow/runs/12-csv.json');
  fs.writeFileSync(file, JSON.stringify({ ...stalled.runFileJson(), at: old }));
  assert.strictEqual(run(stalled.dir, 'status', {}, stalled.claude.env).result.rows[0].status, 'stalled');
  const s = stalled.restart();
  assert.strictEqual(s.ok, true, s.error);
  assert.match(stalled.claude.log(), /^rm old-1$/m);
  assert.deepStrictEqual([stalled.runFileJson().status, stalled.runFileJson().session], ['running', 'new-7']);

  // No run file and no session at all: the worktree's spec starts, with a name from the slug.
  const none = restartable(null, []);
  fs.rmSync(runFilePath(none.dir, '12-csv')); // made by the worktree command, as for a worktree from before 0.28.0
  const n = none.restart();
  assert.strictEqual(n.ok, true, n.error);
  assert.strictEqual(n.result.name, 'csv');
  assert.match(n.result.notes.join('\n'), /no session/);
  assert.deepStrictEqual([none.runFileJson().status, none.runFileJson().session], ['running', 'new-7']);
});

test('conflicts predicts clashes between spec branches and with the base, as if every branch sat on the current base', () => {
  const { dir, g, write } = trackedRepo();
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ndefault branch: main\ngenerated files: gen/**\n');
  write('shared.txt', 'one\n'); write('base.txt', 'one\n'); write('gen/api.txt', 'one\n'); write('done.txt', 'one\n');
  g('add', '-A'); g('commit', '-qm', 'files');
  const branch = (slug, files) => {
    g('switch', '-q', '-c', `feature/${slug}`, 'main');
    for (const [f, text] of Object.entries(files)) write(f, text);
    g('add', '-A'); g('commit', '-qm', slug);
    g('switch', '-q', 'main');
  };
  branch('a', { 'shared.txt': 'from a\n', 'gen/api.txt': 'from a\n' });
  branch('b', { 'shared.txt': 'from b\n', 'gen/api.txt': 'from b\n' });
  branch('c', { 'other.txt': 'from c\n', 'gen/api.txt': 'from c\n' });
  branch('d', { 'base.txt': 'from d\n' });
  branch('e', { 'done.txt': 'from e\n' });
  g('switch', '-q', '-c', 'feature/empty', 'main'); g('switch', '-q', 'main');
  // The base moves on after the branches were cut: it changes what d changed, and takes e's change (a squash merge).
  write('base.txt', 'from main\n'); write('done.txt', 'from e\n');
  g('add', '-A'); g('commit', '-qm', 'main moves');
  const all = { slugs: ['a', 'b', 'c', 'd', 'e', 'empty', 'no-branch'] };
  const r = run(dir, 'conflicts', all).result;
  assert.strictEqual(r.base, 'main');
  assert.deepStrictEqual(r.withBase, [{ slug: 'd', files: ['base.txt'] }]);
  assert.deepStrictEqual(r.pairs, [{ a: 'a', b: 'b', files: ['shared.txt'] }]); // gen/api.txt is generated: not counted
  assert.deepStrictEqual(r.merged, ['e']);
  assert.deepStrictEqual(r.unknown, []);
  assert.match(r.text, /- d conflicts with main: base\.txt\n- a and b conflict with each other: shared\.txt\n/);
  assert.strictEqual(r.bySlug, undefined);
  // Nothing was written to the checkout, and no ref was added.
  assert.strictEqual(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }), '');
  assert.strictEqual(execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: dir, encoding: 'utf8' }).trim().split('\n').length, 7);
  assert.deepStrictEqual(run(dir, 'conflicts', all).result, r); // from the cache
  const table = run(dir, 'board', { slugs: ['a', 'c', 'd'] }, fakeClaude([])).result;
  assert.deepStrictEqual(table.rows.map((row) => row.conflicts), [[], [], ['main']]); // b was not asked for: a has no partner
  assert.match(table.table, /\| d \| [a-z]+ \| – \| .*conflicts with main \|/);
  assert.deepStrictEqual(run(dir, 'board', { slugs: ['a', 'b'] }, fakeClaude([])).result.rows.map((row) => row.conflicts), [['b'], ['a']]);
  // A call for other slugs keeps the cached checks; a broken cache file and a pruned in-memory commit are rebuilt at once.
  const cacheFile = path.join(dir, '.git/tdd-flow/conflicts.json');
  const entries = () => Object.keys(JSON.parse(fs.readFileSync(cacheFile, 'utf8'))).length;
  const full = entries();
  run(dir, 'conflicts', { slugs: ['c'] });
  assert.strictEqual(entries(), full);
  fs.writeFileSync(cacheFile, '"broken"');
  assert.deepStrictEqual(run(dir, 'conflicts', all).result, r);
  g('gc', '-q', '--prune=now');
  assert.deepStrictEqual(run(dir, 'conflicts', all).result, r);
  // The generated-files setting is applied when reading, not cached.
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ndefault branch: main\n');
  assert.deepStrictEqual(run(dir, 'conflicts', { slugs: ['a', 'c'] }).result.pairs, [{ a: 'a', b: 'c', files: ['gen/api.txt'] }]);
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ndefault branch: main\ngenerated files: gen/**\n');
  // A branch with an unrelated history cannot be merged in memory: it is named, not reported as clean.
  g('switch', '-q', '--orphan', 'feature/orphan'); write('shared.txt', 'orphan\n'); g('add', 'shared.txt'); g('commit', '-qm', 'orphan'); g('switch', '-q', 'main');
  const withOrphan = run(dir, 'conflicts', { slugs: ['c', 'orphan'] }).result;
  assert.deepStrictEqual(withOrphan.unknown, ['orphan']);
  assert.match(withOrphan.text, /not checked \(git could not merge them in memory\): orphan/);
  g('branch', '-q', '-D', 'feature/orphan');
  // Resolving the conflict on a branch clears the prediction.
  g('switch', '-q', 'feature/d'); g('merge', '-q', '-X', 'ours', 'main', '-m', 'merge main'); g('switch', '-q', 'main');
  const after = run(dir, 'conflicts', all).result;
  assert.deepStrictEqual(after.withBase, []);
  assert.strictEqual(run(dir, 'conflicts', { slugs: ['c'] }).result.text, 'No merge conflicts predicted between the spec branches and main (as last fetched).');
});

test('plan splits a [ui] task into behaviours and browser checks, and refuses a browser check elsewhere', () => {
  const { dir, write } = repo();
  const ui = SPEC.replace('## Edge cases and error handling', `### AC-3 Dialog closes on Escape
- **Given** the open dialog
- **When** Escape is pressed
- **Then** it closes and focus returns to the button

### AC-4 Dialog fits a phone
- **Given** the open dialog
- **When** the viewport is 375 px wide
- **Then** nothing scrolls sideways
- **Check (browser):** /reports, open the dialog, @375 and @1280

## Edge cases and error handling`);
  write('.tdd-flow/features/12-csv/spec.md', ui);
  write('.tdd-flow/features/12-csv/tasks.md', '- [ ] T-1 Dialog (AC-3, AC-4) [ui]\n- [ ] T-2 Restyle the guide (AC-4) [ui]\n- [ ] T-3 Build (AC-1)\n');
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ntest command (single file / filter): `node --test <file>`\ndefault branch: main\ndev server command: `npm run dev`\ndev server url: http://localhost:5173\n');
  const p = run(dir, 'plan', { baseline: false }).result;
  assert.deepStrictEqual(p.tasks.map((t) => [t.id, t.kind, t.behaviours.map((b) => b.ref), (t.browserChecks || []).map((c) => c.ref)]), [
    ['T-1', 'ui', ['AC-3'], ['AC-4']], ['T-2', 'ui', [], ['AC-4']], ['T-3', 'tdd', ['AC-1'], []], // "Build" and "guide" are not ui
  ]);
  assert.strictEqual(p.tasks[0].browserChecks[0].check, '/reports, open the dialog, @375 and @1280');
  assert.match(p.tasks[0].browserChecks[0].text, /nothing scrolls sideways$/); // the check line is not part of the criterion text
  assert.deepStrictEqual([p.devServer, p.devUrl], ['npm run dev', 'http://localhost:5173']);
  write('.tdd-flow/features/12-csv/tasks.md', '- [ ] T-1 Dialog (AC-3, AC-4)\n');
  const bad = run(dir, 'plan', { baseline: false });
  assert.match(bad.error, /T-1: AC-4 has a "Check \(browser\)" line, but T-1 is not a \[ui\] task/);
  // The marker counts at the end of the line only, and a check line must say what to check.
  write('.tdd-flow/features/12-csv/tasks.md', '- [ ] T-5 Fix the [ui] flag parser (AC-1)\n- [ ] T-6 Dialog (AC-4) [ui]\n');
  assert.deepStrictEqual(run(dir, 'plan', { baseline: false }).result.tasks.map((t) => [t.title, t.kind]), [['Fix the [ui] flag parser', 'tdd'], ['Dialog', 'ui']]);
  write('.tdd-flow/features/12-csv/spec.md', ui.replace('- **Check (browser):** /reports, open the dialog, @375 and @1280', '- **Check (browser):**'));
  assert.match(run(dir, 'plan', { baseline: false }).error, /T-6: AC-4 has a "Check \(browser\)" line that says nothing to check/);
});

const runStateHook = require('../hooks/scripts/run-state.cjs');
/** The run file of 12-csv as an old report (past the start grace), so a missing or idle session counts as stalled. */
function oldRun(dir, fields) {
  const file = path.join(dir, '.git/tdd-flow/runs/12-csv.json');
  fs.writeFileSync(file, JSON.stringify({ slug: '12-csv', status: 'running', at: new Date(Date.now() - 10 * 60000).toISOString(), ...fields }) + '\n');
}

test('run-state hook notes why a spec session waits, only for a spec the autopilot runs', () => {
  const w = withWorktree();
  const event = (fields, cwd = path.join(w.wt, 'src')) => runStateHook.record({ session_id: 's-1-uuid', cwd, ...fields });
  const file = event({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm ci' } });
  assert.strictEqual(fs.realpathSync(file), fs.realpathSync(path.join(w.dir, '.git/tdd-flow/waiting/12-csv.json')));
  const note = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual([note().kind, note().detail, note().session], ['permission', 'Bash(npm ci)', 's-1-uuid']);
  event({ hook_event_name: 'StopFailure', error: 'rate_limit' });
  assert.deepStrictEqual([note().kind, note().detail], ['limit', 'rate_limit']);
  event({ hook_event_name: 'StopFailure', error: 'server_error' });
  assert.strictEqual(note().kind, 'error');
  event({ hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: 'Which  port?' });
  assert.deepStrictEqual([note().kind, note().detail], ['question', 'Which port?']);
  // Not written: a subagent's own stop or end, an event that says nothing, a folder that is no spec worktree, a spec without a run.
  assert.strictEqual(event({ hook_event_name: 'SessionEnd', reason: 'other', agent_id: 'a-1' }), '');
  assert.strictEqual(event({ hook_event_name: 'Notification', notification_type: 'auth_success' }), '');
  assert.strictEqual(event({ hook_event_name: 'SessionEnd', reason: 'other' }, w.dir), '');
  assert.strictEqual(event({ hook_event_name: 'SessionEnd', reason: 'other' }, path.join(w.dir, '.claude/worktrees/99-none')), '');
  assert.strictEqual(note().kind, 'question');
  // The run file is never touched by the hook.
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.dir, '.git/tdd-flow/runs/12-csv.json'), 'utf8')).status, 'starting');
});

test('board shows the reason a stalled session waits, from its own session and newer than the last report', () => {
  const w = withWorktree();
  oldRun(w.dir, { session: 's-1abc' });
  // `blocked`: listed, not working, its turn not over (it waits for something).
  const idle = [{ id: 's-1abc', sessionId: 's-1abc-uuid', kind: 'background', name: 'csv-export-flow', state: 'blocked', status: 'idle' }];
  const row = (sessions) => run(w.dir, 'board', { slugs: ['12-csv'] }, fakeClaude(sessions)).result.rows[0];
  const hook = (fields) => runStateHook.record({ cwd: w.wt, session_id: 's-1abc-uuid', ...fields });
  assert.deepStrictEqual([row(idle).status, row(idle).details, row(idle).waiting], ['stalled', 'session is blocked without a report', undefined]);
  hook({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm ci' } });
  assert.deepStrictEqual([row(idle).status, row(idle).details, row(idle).waiting, row(idle).waitingDetail], ['stalled', 'needs permission: Bash(npm ci)', 'permission', 'Bash(npm ci)']);
  assert.match(run(w.dir, 'board', { slugs: ['12-csv'] }, fakeClaude(idle)).result.table, /\| 12-csv \| stalled \| 0\/3 · T-1 Docker compose \| needs permission: Bash\(npm ci\) · `claude attach s-1abc` \|/);
  // A working session is running whatever the note says; a gone session is not explained by a permission note.
  assert.deepStrictEqual([row([{ ...idle[0], state: 'working' }]).status, row([{ ...idle[0], state: 'working' }]).waiting], ['running', undefined]);
  assert.deepStrictEqual([row([]).details, row([]).waiting], ['no session found', undefined]);
  // Another session in the same worktree (a person's) does not speak for the run.
  runStateHook.record({ cwd: w.wt, session_id: 'other-uuid', hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
  assert.strictEqual(row(idle).details, 'session is blocked without a report');
  // Once the session finished its turn, a permission note is history; the idle prompt after a failure keeps the failure.
  hook({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm ci' } });
  assert.strictEqual(row([{ ...idle[0], state: 'done' }]).details, 'session is done without a report');
  // A note older than the last report is history.
  hook({ hook_event_name: 'StopFailure', error: 'rate_limit' });
  assert.strictEqual(hook({ hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'idle' }), '');
  assert.strictEqual(hook({ hook_event_name: 'SessionEnd', reason: 'other' }), '');
  assert.strictEqual(row([]).details, 'usage limit reached: rate_limit');
  run(w.dir, 'run-report', { slug: '12-csv', status: 'blocked', session: 's-1abc', details: 'tests fail' });
  assert.deepStrictEqual([row(idle).status, row(idle).details], ['blocked', 'tests fail']);
});

test('runs-wait restarts a session that is gone, at most twice, and never at the usage limit or without a session list', () => {
  const w = withWorktree();
  const claude = loggingClaude([]);
  const wait = (env = claude.env) => run(w.dir, 'runs-wait', { slugs: ['12-csv'], maxMinutes: 0.003 }, env).result;
  const starts = () => (claude.log().match(/^--bg /gm) || []).length;
  // At the usage limit: reported, not restarted.
  oldRun(w.dir, { session: 's-1abc' });
  runStateHook.record({ cwd: w.wt, session_id: 's-1abc-uuid', hook_event_name: 'StopFailure', error: 'rate_limit' });
  let r = wait();
  assert.deepStrictEqual([r.limited, r.finished.map((f) => [f.status, f.waiting]), starts()], [true, [['stalled', 'limit']], 0]);
  fs.rmSync(path.join(w.dir, '.git/tdd-flow/waiting/12-csv.json'));
  // The session list cannot be read: nothing is restarted.
  const broken = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-claude-')), 'claude');
  fs.writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  wait({ TDD_FLOW_CLAUDE_BIN: broken });
  assert.strictEqual(starts(), 0);
  // Gone: restarted, and the spec counts as running again.
  r = wait();
  assert.deepStrictEqual([r.restarted, r.finished, r.timedOut, starts()], [[{ slug: '12-csv', session: 'new-7', name: 'csv', attempt: 1 }], [], true, 1]);
  oldRun(w.dir, { session: 'new-7' });
  assert.deepStrictEqual([wait().restarted[0].attempt, starts()], [2, 2]);
  // The cap: a third time it stays stalled for a person.
  oldRun(w.dir, { session: 'new-7' });
  r = wait();
  assert.deepStrictEqual([r.restarted, r.finished.map((f) => f.status), starts()], [undefined, ['stalled'], 2]);
  // A slug that was never started is not a lost session, and a restart that fails before a session starts is not counted.
  assert.deepStrictEqual([run(w.dir, 'runs-wait', { slugs: ['later'], maxMinutes: 0.003 }, claude.env).result.restarted, starts()], [undefined, 2]);
  // A restart by a person starts the count afresh.
  assert.strictEqual(run(w.dir, 'restart', { slug: '12-csv' }, claude.env).ok, true);
  oldRun(w.dir, { session: 'new-7' });
  assert.strictEqual(wait().restarted[0].attempt, 1);
});

test('note and notes: a note is delivered once, to the spec it was written for', () => {
  const w = withWorktree();
  const note = (inp) => run(w.dir, 'note', inp);
  assert.deepStrictEqual([note({ slug: '12-csv', text: ' spec 9 was merged:\n run sync-base ' }).result.n, note({ slug: '12-csv', text: 'second' }).result.n], [1, 2]);
  // A deleted note does not make the next one replace an unread one.
  fs.rmSync(path.join(w.dir, '.git/tdd-flow/notes/12-csv/1.json'));
  assert.strictEqual(note({ slug: '12-csv', text: 'first again' }).result.n, 3);
  fs.renameSync(path.join(w.dir, '.git/tdd-flow/notes/12-csv/3.json'), path.join(w.dir, '.git/tdd-flow/notes/12-csv/1.json'));
  assert.match(note({ slug: '12-csv', text: '' }).error, /text is required/);
  assert.match(note({ slug: '12-csv', text: 'x'.repeat(601) }).error, /at most 600 characters/);
  assert.match(note({ slug: 'later', text: 'x' }).error, /no autopilot run recorded for later/);
  assert.match(run(w.wt, 'note', { slug: '12-csv', text: 'x' }).error, /main checkout/);
  // Read from the worktree, where the session runs; the slug comes from the worktree.
  assert.deepStrictEqual(run(w.wt, 'notes', {}).result.notes.map((n) => [n.n, n.text]), [[3, 'first again'], [2, 'second']]);
  assert.deepStrictEqual(run(w.wt, 'notes', {}).result.notes, []);
  note({ slug: '12-csv', text: 'third' });
  assert.deepStrictEqual(run(w.dir, 'notes', { slug: '12-csv' }).result.notes.map((n) => n.n), [3]);
});

// ---------- open-session: the status pane's open button (0.39.0) ----------
/**
 * open-session against a fake `ps` (the given lines) and a fake `osascript` that logs `<app> <focus|open> <arg>` and
 * prints "focused" for a focus call of `focused` ("<app> <tty>"). `apps`: the bundles in the Applications folder.
 */
function openSession(input, { psLines = [], focused = '', apps = ['iTerm.app'], termProgram = '', osascriptBody = '', sessions = [] } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-open-'));
  const appsDir = path.join(d, 'Applications');
  for (const a of apps) fs.mkdirSync(path.join(appsDir, a), { recursive: true });
  const log = path.join(d, 'log');
  const ps = fakeBin('ps', `cat <<'PS'\n${psLines.join('\n')}\nPS`);
  const osascript = fakeBin('osascript', osascriptBody || [
    'case "$2" in *com.googlecode.iterm2*) app=iTerm ;; *) app=Terminal ;; esac',
    'case "$2" in *"tty of"*) kind=focus ;; *) kind=open ;; esac',
    `echo "$app $kind $3" >> '${log}'`,
    `if [ "$kind" = focus ] && [ "$app $3" = '${focused}' ]; then echo focused; elif [ "$kind" = open ]; then echo opened; fi`,
  ].join('\n'));
  const out = run(d, 'open-session', input, { TDD_FLOW_PS_BIN: ps, TDD_FLOW_OSASCRIPT_BIN: osascript, TDD_FLOW_APPS_DIRS: appsDir, TERM_PROGRAM: termProgram, ...fakeClaude(sessions) });
  return { out, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('the attach command always uses the id, never a name that other sessions or task texts may also match, and open-session finds a tab under either ref', () => {
  const { dir } = trackedRepo();
  run(dir, 'run-report', { slug: 'a', status: 'running', session: 's-new' });
  run(dir, 'run-report', { slug: 'b', status: 'running', session: 's-b' });
  const sessions = fakeClaude([
    { id: 's-old', kind: 'background', name: 'web-on-api-105', state: 'stopped' },
    { id: 's-new', kind: 'background', name: 'web-on-api', state: 'working' },
    { id: 's-b', kind: 'background', name: 'csv-export-flow', state: 'working' },
  ]);
  const r = run(dir, 'runs-wait', { slugs: ['a', 'b'], maxMinutes: 0.005 }, sessions).result;
  assert.deepStrictEqual(r.running, [{ slug: 'a', attach: 'claude attach s-new' }, { slug: 'b', attach: 'claude attach s-b' }]);
  const { out } = openSession({ attach: 'claude attach s-new' },
    { psLines: ['ttys004  claude attach web-on-api'], focused: 'iTerm /dev/ttys004', sessions: [{ id: 's-new', name: 'web-on-api' }] });
  assert.deepStrictEqual(out.result, { attach: 'claude attach s-new', app: 'iTerm', action: 'focused' });
});

test('open-session refuses anything but "claude attach <ref>", before running ps or osascript', () => {
  for (const attach of [undefined, 'claude attach', 'claude attach a b', 'claude attach x; rm -rf ~', 'claude attach "x"', 'ls']) {
    const { out, calls } = openSession({ attach });
    assert.strictEqual(out.ok, false, String(attach));
    assert.match(out.error, /attach must be "claude attach <name or id>"/);
    assert.deepStrictEqual(calls, []);
  }
});

test('open-session focuses the tab where the session is attached, in whichever app holds it', () => {
  const psLines = [
    '??       /Users/x/.local/bin/claude daemon run',
    'ttys001  claude attach other-session',
    'ttys004  -zsh',
    'ttys007  /Users/x/.local/bin/claude attach csv-export-flow',
  ];
  const { out, calls } = openSession({ attach: 'claude attach csv-export-flow' }, { psLines, focused: 'Terminal /dev/ttys007' });
  assert.deepStrictEqual(out.result, { attach: 'claude attach csv-export-flow', app: 'Terminal', action: 'focused' });
  assert.deepStrictEqual(calls, ['iTerm focus /dev/ttys007', 'Terminal focus /dev/ttys007']);
});

test('open-session finds claude run under node and skips a process without a terminal', () => {
  const psLines = ['??       claude attach csv-export-flow', 'ttys002  node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js attach csv-export-flow'];
  const { out, calls } = openSession({ attach: 'claude attach csv-export-flow' }, { psLines, focused: 'iTerm /dev/ttys002' });
  assert.strictEqual(out.result.action, 'focused');
  assert.deepStrictEqual(calls, ['iTerm focus /dev/ttys002']);
});

test('open-session opens a new tab where no tab holds it: the TERM_PROGRAM app, else iTerm2 when installed, else Terminal', () => {
  const attach = 'claude attach csv-export-flow';
  const notFocused = openSession({ attach }, { psLines: ['ttys003  claude attach csv-export-flow'] });
  assert.deepStrictEqual(notFocused.out.result, { attach, app: 'iTerm', action: 'opened' });
  assert.deepStrictEqual(notFocused.calls, ['iTerm focus /dev/ttys003', 'Terminal focus /dev/ttys003', `iTerm open ${attach}`]);
  assert.deepStrictEqual(openSession({ attach }, { termProgram: 'Apple_Terminal' }).calls, [`Terminal open ${attach}`]);
  assert.deepStrictEqual(openSession({ attach }, { termProgram: 'tmux' }).calls, [`iTerm open ${attach}`]);
  // Without iTerm2 installed it is never asked, also not to focus.
  const noITerm = openSession({ attach }, { apps: [], termProgram: 'iTerm.app', psLines: ['ttys003  claude attach csv-export-flow'] });
  assert.deepStrictEqual(noITerm.out.result, { attach, app: 'Terminal', action: 'opened' });
  assert.deepStrictEqual(noITerm.calls, ['Terminal focus /dev/ttys003', `Terminal open ${attach}`]);
});

test('open-session turns a refused Automation permission and a failed osascript into errors', () => {
  const attach = 'claude attach csv-export-flow';
  const denied = openSession({ attach }, { osascriptBody: 'echo "execution error: Not authorized to send Apple events to iTerm. (-1743)" >&2; exit 1' });
  assert.strictEqual(denied.out.ok, false);
  assert.match(denied.out.error, /not allowed to control iTerm: allow it in System Settings > Privacy & Security > Automation/);
  const broken = openSession({ attach }, { osascriptBody: 'echo "syntax error" >&2; exit 1' });
  assert.match(broken.out.error, /osascript for iTerm failed: syntax error/);
});

// ---------- palette (0.40.0) ----------

const { palette } = require(CLI);
const TOKENS = ['background','foreground','card','card-foreground','popover','popover-foreground','primary','primary-foreground','secondary','secondary-foreground','muted','muted-foreground','accent','accent-foreground','destructive','border','input','ring','chart-1','chart-2','chart-3','chart-4','chart-5'];

test('palette: every contrast pair passes for 500 seeds, in light and dark', () => {
  for (let s = 0; s < 500; s++) {
    const p = palette({ seed: s });
    assert.deepStrictEqual(Object.keys(p.light).sort(), [...TOKENS].sort());
    assert.deepStrictEqual(Object.keys(p.dark).sort(), [...TOKENS].sort());
    assert.strictEqual(p.contrast.length, 28, `seed ${s}`); // 14 pairs × 2 modes
    for (const c of p.contrast) assert.ok(c.pass && c.ratio >= c.min, `seed ${s} ${c.mode} ${c.pair} ${c.ratio}`);
  }
});

test('palette: the same seed gives the same scheme, and the primary hue avoids the default-blue band', () => {
  assert.deepStrictEqual(palette({ seed: 'fridge' }), palette({ seed: 'fridge' }));
  const hues = Array.from({ length: 500 }, (_, s) => palette({ seed: s }).primaryHue);
  assert.ok(hues.every((h) => h < 235 || h > 275));
  assert.ok(new Set(hues.map((h) => Math.floor(h / 30))).size >= 9); // spread over the wheel
});

test('palette: without a seed it picks one and returns it; values are oklch()', () => {
  const p = palette({});
  assert.match(p.seed, /^[0-9a-z]+$/);
  assert.deepStrictEqual(palette({ seed: p.seed }).light, p.light);
  assert.match(p.light.primary, /^oklch\(0\.\d{3} 0\.\d{3} \d{1,3}\.\d\)$/);
  assert.strictEqual(run(os.tmpdir(), 'palette', { seed: 7 }).result.seed, '7');
});

// Independent reference: parse the printed oklch() strings, convert with the published Ottosson matrices (as matrices,
// not the folded coefficients of the CLI), go through sRGB gamma and back with the WCAG formula, and recompute every pair.
function refLuminance(css) {
  const [L, C, H] = css.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/).slice(1).map(Number);
  const lab = [L, C * Math.cos((H * Math.PI) / 180), C * Math.sin((H * Math.PI) / 180)];
  const M2inv = [[1, 0.3963377774, 0.2158037573], [1, -0.1055613458, -0.0638541728], [1, -0.0894841775, -1.2914855480]];
  const M1inv = [[4.0767416621, -3.3077115913, 0.2309699292], [-1.2684380046, 2.6097574011, -0.3413193965], [-0.0041960863, -0.7034186147, 1.7076147010]];
  const mul = (M, v) => M.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);
  const rgb = mul(M1inv, mul(M2inv, lab).map((x) => x ** 3));
  const srgb = rgb.map((v) => Math.min(1, Math.max(0, v))).map((v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
  const [r, g, b] = srgb.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const refRatio = (a, b) => { const [x, y] = [refLuminance(a), refLuminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const REF_PAIRS = [
  ['foreground', 'background', 4.5], ['card-foreground', 'card', 4.5], ['popover-foreground', 'popover', 4.5], ['primary-foreground', 'primary', 4.5], ['secondary-foreground', 'secondary', 4.5],
  ['muted-foreground', 'muted', 4.5], ['muted-foreground', 'background', 4.5], ['accent-foreground', 'accent', 4.5], ['background', 'destructive', 4.5],
  ['border', 'background', 3], ['input', 'background', 3], ['ring', 'background', 3], ['primary', 'background', 3], ['destructive', 'background', 3],
];

test('palette: an independent conversion of the printed colours confirms every WCAG pair for 500 seeds', () => {
  assert.ok(Math.abs(refLuminance('oklch(0.628 0.258 29.23)') - 0.2126) < 0.002); // sRGB red
  assert.ok(Math.abs(refLuminance('oklch(1.000 0.000 0.0)') - 1) < 0.002);
  for (let s = 0; s < 500; s++) {
    const p = palette({ seed: s });
    for (const mode of ['light', 'dark']) for (const [a, b, min] of REF_PAIRS) {
      const r = refRatio(p[mode][a], p[mode][b]);
      assert.ok(r >= min - 0.005, `seed ${s} ${mode} ${a}/${b} ${r}`);
    }
  }
});

const EPIC = { key: 'E1', short: 'Gmail', title: 'EPIC: Gmail integration - inquiries', body: 'Why.', phase: 7, dependsOn: [],
  children: [{ key: 'E1a', summary: 'connect mailboxes', area: 'backend', goal: 'Connect.', scope: ['Poll the label'], outOfScope: [], dependsOn: ['#36'] },
             { key: 'E1b', summary: 'web | queue', area: 'web', goal: 'Show.', scope: ['Queue page'], outOfScope: ['Push'], dependsOn: ['E1a'] }] };

test('checkPlan refuses duplicate keys, unknown dependencies, cycles and a bad area', () => {
  checkPlan({ repo: 'o/r', epics: [EPIC] });
  const bad = (change, re) => assert.throws(() => checkPlan(change(structuredClone({ repo: 'o/r', epics: [EPIC] }))), re);
  bad((p) => { p.repo = 'r'; return p; }, /repo must be "owner\/name"/);
  bad((p) => { p.epics[0].children[1].key = 'E1a'; return p; }, /key E1a is used twice/);
  bad((p) => { p.epics[0].children[1].dependsOn = ['E9']; return p; }, /E1b depends on unknown E9/);
  bad((p) => { p.epics[0].children[0].dependsOn = ['E1b']; return p; }, /dependency cycle: E1a → E1b → E1a/);
  bad((p) => { p.epics[0].children[0].area = 'db'; return p; }, /E1a: area must be backend, web or both/);
  bad((p) => { delete p.epics[0].short; return p; }, /E1: short is required/);
  bad((p) => { p.epics[0].children = Array.from({ length: 27 }, (_, i) => ({ ...EPIC.children[0], key: `K${i}`, dependsOn: [] })); return p; }, /E1: at most 26 children \(has 27\)/);
});

test('checkPlan refuses incomplete plans with a message naming key and field', () => {
  const rows = [
    [(p) => { p.epics = []; }, /epics must be a non-empty array/],
    [(p) => { delete p.epics[0].children[0].summary; }, /E1a: summary is required/],
    [(p) => { p.epics[0].children[0].summary = 'a\nb'; }, /E1a: summary must be one line/],
    [(p) => { delete p.epics[0].children[1].goal; }, /E1b: goal is required/],
    [(p) => { p.epics[0].children[0].scope = 'x'; }, /E1a: scope must be an array of strings/],
    [(p) => { p.epics[0].children[0].outOfScope = [1]; }, /E1a: outOfScope must be an array of strings/],
    [(p) => { p.epics[0].children[0].dependsOn = '#1'; }, /E1a: dependsOn must be an array of strings/],
    [(p) => { p.epics[0].dependsOn = 5; }, /E1: dependsOn must be an array of strings/],
    [(p) => { delete p.epics[0].title; }, /E1: title is required/],
    [(p) => { p.epics[0].title = 'a\nb'; }, /E1: title must be one line/],
    [(p) => { p.epics[0].title = 'Roadmap'; }, /E1: title must not be "Roadmap"/],
    [(p) => { p.epics[0].body = 5; }, /E1: body must be a string/],
    [(p) => { delete p.epics[0].phase; }, /E1: phase must be a positive integer/],
    [(p) => { p.epics[0].phase = 0; }, /E1: phase must be a positive integer/],
    [(p) => { p.epics[0].short = 'Gm"ail'; }, /E1: short must not contain "/],
    [(p) => { p.epics[0].short = 'a\nb'; }, /E1: short must be one line/],
    [(p) => { p.epics.push({ ...structuredClone(EPIC), key: 'E2', children: [{ ...EPIC.children[0], key: 'E2a' }] }); }, /E2: title "EPIC: Gmail integration - inquiries" is used twice/],
  ];
  for (const [change, re] of rows) {
    const plan = structuredClone({ repo: 'o/r', epics: [EPIC] });
    change(plan);
    assert.throws(() => checkPlan(plan), re, String(re));
  }
});

test('github-plan refuses an incomplete plan before any gh write', () => {
  const { env, store } = fakeGhStore({ repos: ['o/a'] });
  const epic = structuredClone(EPIC);
  delete epic.children[0].summary;
  const out = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/a', epics: [epic] } }, env);
  assert.match(out.error, /E1a: summary is required/);
  assert.deepStrictEqual(store().repos['o/a'].issues, []);
});

test('github-plan reports an unreadable plan file with its path', () => {
  const out = run(os.tmpdir(), 'github-plan', { file: '/nonexistent/plan.json' }, {});
  assert.match(out.error, /cannot read plan file \/nonexistent\/plan\.json: /);
});

test('child title, code and body follow symple-crm #77', () => {
  assert.strictEqual(childCode(EPIC, 0), 'Ga');
  assert.strictEqual(childTitle(EPIC, 76, 0, EPIC.children[0]), 'Gmail #76a: connect mailboxes (epic #76)');
  assert.strictEqual(childBody(76, 'Ga', ['#36', '#27'], EPIC.children[0]),
    '**Epic:** #76 · **Epic child:** Ga · **Depends on:** #36, #27\n\n## Goal\nConnect.\n\n## Scope\n- Poll the label\n\n## Out of scope\n–\n');
});

test('render escapes pipes in table cells', () => {
  const t = childrenTable(EPIC, [{ code: 'Ga', number: 77, depends: ['#36'] }, { code: 'Gb', number: 78, depends: ['#77'] }]);
  assert.match(t, /\| 2 \| Gb web \\\| queue \| #78 \| #77 \|/);
});

test('roadmapAppend adds nodes, overview rows and a phase without changing existing lines', () => {
  const fresh = roadmapBody([{ epic: EPIC, number: 76, children: [{ number: 77, code: 'Ga', summary: 'connect mailboxes', depends: ['#36'] }] }]);
  assert.match(fresh, /^## Epic dependencies$/m);
  assert.match(fresh, /^\*\*Legend:\*\* ✅ merged · 🔨 in progress \(autopilot\) · 📋 spec approved, waiting · 🔎 needs analysis · ⏸ blocked by a dependency$/m);
  assert.ok(fresh.startsWith('Order in which the epics and their children are implemented. Update this issue when an item is merged or the order changes.\n'));
  assert.match(fresh, /E76\["#76 Gmail<br\/>\(phase 7\)"\]/);
  assert.match(fresh, /^\| 1 \| #77 connect mailboxes \(Ga\) \| 🔎 \| #36 \|$/m);
  const next = { ...EPIC, key: 'E2', short: 'Suppliers', phase: 8, dependsOn: ['#76'] };
  const appended = roadmapAppend(fresh, [{ epic: next, number: 90, children: [{ number: 91, code: 'Sa', summary: 'firm roles', depends: [] }] }]);
  for (const line of fresh.split('\n')) assert.ok(appended.split('\n').includes(line), line);
  assert.match(appended, /E76 --> E90/);
  assert.match(appended, /^## Phase 8 - #90 Suppliers$/m);
});

/**
 * Fake `gh` backed by a JSON store: repos with a bare git repo and issues. `init` seeds `{repos: [name], issues: {repo: [{number, title, body}]}}`.
 * `FAIL_CREATE_AT=<n>` makes `issue create` fail once when the next issue number is n. Returns the env, a reader of the store
 * and `calls()`, every gh call so far (one line each). Pull requests: `init` may also seed `{origin: <bare repo>, prs: [{number,
 * state, url, headRefName, headRefOid}], checks: [gh pr checks rows], runs: [gh run list rows]}`; `pr merge <branch>` marks the PR
 * MERGED, moves origin's main to the branch tip and deletes the branch there; `run rerun` only logs. `update(fn)` changes the store.
 */
function fakeGhStore(init = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghstore-'));
  // pre-receive hook: with FAIL_PUSH_ONCE set the first push is rejected
  const hookText = `#!/bin/sh\nif [ -n "$FAIL_PUSH_ONCE" ] && [ ! -f "${d}/push-failed" ]; then touch "${d}/push-failed"; echo rejected >&2; exit 1; fi\n`;
  const hook = (bare) => fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), hookText, { mode: 0o755 });
  const storeFile = path.join(d, 'store.json');
  const repos = {};
  for (const name of new Set([...(init.repos || []), ...Object.keys(init.issues || {})])) {
    const bare = path.join(d, `${name}.git`);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare], { stdio: 'ignore' });
    hook(bare);
    repos[name] = { bare, issues: ((init.issues || {})[name] || []).map((i) => ({ ...i, url: `https://github.test/${name}/issues/${i.number}` })) };
  }
  fs.writeFileSync(storeFile, JSON.stringify({ repos, origin: init.origin, prs: init.prs || [], checks: init.checks || [], runs: init.runs || [], offline: init.offline || [] }));
  const f = path.join(d, 'gh');
  fs.writeFileSync(f, `#!/usr/bin/env node
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const file = ${JSON.stringify(storeFile)}; const a = process.argv.slice(2);
const db = JSON.parse(fs.readFileSync(file, 'utf8')); const save = () => fs.writeFileSync(file, JSON.stringify(db));
const arg = (n) => a[a.indexOf(n) + 1]; const fail = (m) => { process.stderr.write(m + '\\n'); process.exit(1); };
const repoName = () => arg('-R') || a[2];
fs.appendFileSync(path.join(path.dirname(file), 'calls'), a.join(' ') + '\\n');
// db.offline: the "<cmd> <sub>" calls that fail as gh does without a network
if ((db.offline || []).includes(a[0] + ' ' + a[1])) fail('error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com');
const prOf = (ref) => db.prs.find((p) => p.url === ref || p.headRefName === ref || String(p.number) === ref);
if (a[0] === 'auth') { if (a.join(' ') !== 'auth status --active --hostname github.com') fail('fake gh: unexpected ' + a.join(' ')); process.exit(0); }
if (a[0] === 'repo' && a[1] === 'view') { if (!db.repos[a[2]]) fail('GraphQL: Could not resolve to a Repository with the name ' + a[2]); console.log(JSON.stringify({ name: a[2].split('/')[1] })); }
else if (a[0] === 'repo' && a[1] === 'create') { const bare = path.join(path.dirname(file), a[2] + '.git'); fs.mkdirSync(path.dirname(bare), { recursive: true }); execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare], { stdio: 'ignore' }); fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), ${JSON.stringify(hookText)}, { mode: 0o755 }); db.repos[a[2]] = { bare, issues: [] }; save(); console.log('https://github.test/' + a[2]); }
else if (a[0] === 'repo' && a[1] === 'clone') { execFileSync('git', ['clone', '-q', db.repos[a[2]].bare, a[3]], { stdio: 'ignore' }); }
else if (a[0] === 'issue' && a[1] === 'list') { const r = db.repos[arg('-R')]; if (!r) fail('no repo'); console.log(JSON.stringify(r.issues.slice().reverse())); } // real gh lists newest first
else if (a[0] === 'issue' && a[1] === 'create') {
  const name = arg('-R'); const r = db.repos[name]; const next = Math.max(0, ...r.issues.map((i) => i.number)) + 1;
  if (process.env.FAIL_CREATE_AT === String(next) && !db.failed) { db.failed = true; save(); fail('gh: HTTP 502 creating issue'); }
  const url = 'https://github.test/' + name + '/issues/' + next;
  r.issues.push({ number: next, title: arg('--title'), body: fs.readFileSync(arg('--body-file'), 'utf8'), url }); save(); console.log(url);
}
else if (a[0] === 'issue' && a[1] === 'edit') { const i = db.repos[arg('-R')].issues.find((x) => x.number === Number(a[2])); i.body = fs.readFileSync(arg('--body-file'), 'utf8'); save(); console.log(i.url); }
else if (a[0] === 'pr' && a[1] === 'list') { const head = a.includes('--head') ? arg('--head') : null; console.log(JSON.stringify(db.prs.filter((p) => !head || p.headRefName === head))); }
else if (a[0] === 'pr' && a[1] === 'create') {
  const head = arg('--head'); const number = Math.max(0, ...db.prs.map((p) => p.number)) + 1; const url = 'https://example.test/pr/' + number;
  let originDir = db.origin; try { originDir = execFileSync('git', ['config', '--get', 'remote.origin.url']).toString().trim() || db.origin; } catch {} // the origin of the repo gh runs in
  const oid = execFileSync('git', ['-C', originDir, 'rev-parse', 'refs/heads/' + head]).toString().trim();
  db.prs.push({ number, state: 'OPEN', url, headRefName: head, headRefOid: oid, baseRefName: arg('--base'), title: arg('--title') }); save(); console.log(url);
}
else if (a[0] === 'pr' && a[1] === 'view') { const p = prOf(a[2]); if (!p) fail('no pull requests found for branch "' + a[2] + '"'); console.log(JSON.stringify(p)); }
else if (a[0] === 'pr' && a[1] === 'checks') { if (!db.checks.length) fail('no checks reported on the ' + a[2] + ' branch'); console.log(JSON.stringify(db.checks)); }
else if (a[0] === 'pr' && a[1] === 'merge') {
  const p = prOf(a[2]); if (!p || p.state !== 'OPEN') fail('no open pull request for ' + a[2]);
  execFileSync('git', ['-C', db.origin, 'update-ref', 'refs/heads/main', 'refs/heads/' + p.headRefName]);
  execFileSync('git', ['-C', db.origin, 'update-ref', '-d', 'refs/heads/' + p.headRefName]);
  p.state = 'MERGED'; save();
}
else if (a[0] === 'run' && a[1] === 'list') { console.log(JSON.stringify(db.runs)); if (db.nextRuns) { db.runs = db.nextRuns; delete db.nextRuns; save(); } }
else if (a[0] === 'run' && a[1] === 'rerun') { /* logged above */ }
else fail('fake gh: unsupported ' + a.join(' '));
`, { mode: 0o755 });
  const calls = () => { try { return fs.readFileSync(path.join(d, 'calls'), 'utf8'); } catch { return ''; } };
  const store = () => JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  const update = (fn) => { const db = store(); fn(db); fs.writeFileSync(storeFile, JSON.stringify(db)); };
  return { env: { TDD_FLOW_GH_BIN: f }, store, update, calls };
}

test('github-plan creates the repo, commits the files, then epics, children with real numbers and the roadmap', () => {
  const { env, store } = fakeGhStore();
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-new-')), 'fridge');
  const plan = { repo: 'o/fridge', createRepo: { private: true, description: 'Fridge', dir }, files: { 'DESIGN.md': '# Design system\n' }, epics: [EPIC] };
  const out = run(os.tmpdir(), 'github-plan', { plan }, env);
  assert.strictEqual(out.ok, true, out.error);
  const issues = store().repos['o/fridge'].issues;
  assert.deepStrictEqual(issues.map((i) => i.title), ['EPIC: Gmail integration - inquiries', 'Gmail #1a: connect mailboxes (epic #1)', 'Gmail #1b: web | queue (epic #1)', 'Roadmap']);
  assert.match(issues[2].body, /^\*\*Epic:\*\* #1 · \*\*Epic child:\*\* Gb · \*\*Depends on:\*\* #2$/m);
  assert.match(issues[0].body, /## Children/);
  assert.strictEqual(execFileSync('git', ['-C', dir, 'show', 'origin/main:DESIGN.md']).toString(), '# Design system\n');
});

test('github-plan rerun after a failure creates nothing twice', () => {
  const { env, store } = fakeGhStore({ repos: ['o/app'] });
  const first = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/app', epics: [EPIC] } }, { ...env, FAIL_CREATE_AT: '3' });
  assert.strictEqual(first.ok, false);
  const second = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/app', epics: [EPIC] } }, env);
  assert.strictEqual(second.ok, true, second.error);
  const titles = store().repos['o/app'].issues.map((i) => i.title);
  assert.strictEqual(new Set(titles).size, titles.length);
  assert.deepStrictEqual(second.result.epics.map((e) => e.created), [false]);
});

test('github-plan appends to an existing roadmap without changing its lines', () => {
  const old = 'Order in which the epics are implemented.\n\n## Overview\n\n| Phase | Epic | When |\n|---|---|---|\n| 1 | #10 Backend | now |\n';
  const { env, store } = fakeGhStore({ repos: ['o/crm'], issues: { 'o/crm': [{ number: 60, title: 'Roadmap', body: old }] } });
  const out = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/crm', epics: [{ ...EPIC, phase: 2 }] } }, env);
  assert.strictEqual(out.ok, true, out.error);
  const body = store().repos['o/crm'].issues.find((i) => i.number === 60).body;
  for (const line of old.split('\n')) assert.ok(body.split('\n').includes(line), line);
  assert.match(body, /^## Phase 2 - #61 Gmail$/m);
  assert.strictEqual(out.result.roadmap.created, false);
});

test('github-plan refuses before any gh write: not logged in, createRepo for an existing repo, a bad plan', () => {
  assert.match(run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/a', epics: [EPIC] } }, fakeGh(null)).error, /gh: not logged in/);
  const { env, store } = fakeGhStore({ repos: ['o/a'] });
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-seed-'));
  execFileSync('git', ['clone', '-q', store().repos['o/a'].bare, seed], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'HEAD:main']);
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-new-')), 'a');
  const out = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/a', createRepo: { private: true, description: '', dir }, files: { 'DESIGN.md': 'x' }, epics: [EPIC] } }, env);
  assert.match(out.error, /o\/a already exists: drop createRepo to add to it/);
  assert.deepStrictEqual(store().repos['o/a'].issues, []);
  assert.match(run(os.tmpdir(), 'github-plan', { plan: { repo: 'bad', epics: [EPIC] } }, env).error, /repo must be "owner\/name"/);
});

test('github-plan finishes a createRepo run whose push failed: one plan commit, no duplicate issue', () => {
  const { env, store } = fakeGhStore();
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-new-')), 'fridge');
  const plan = { repo: 'o/fridge', createRepo: { private: true, description: 'Fridge', dir }, files: { 'DESIGN.md': '# Design system\n' }, epics: [EPIC] };
  const first = run(os.tmpdir(), 'github-plan', { plan }, { ...env, FAIL_PUSH_ONCE: '1' });
  assert.strictEqual(first.ok, false);
  assert.deepStrictEqual(store().repos['o/fridge'].issues, []);
  const second = run(os.tmpdir(), 'github-plan', { plan }, { ...env, FAIL_PUSH_ONCE: '1' });
  assert.strictEqual(second.ok, true, second.error);
  const bare = store().repos['o/fridge'].bare;
  assert.deepStrictEqual(execFileSync('git', ['-C', bare, 'log', '--format=%s', 'main']).toString().trim().split('\n'), ['docs: product brief and design system']);
  assert.strictEqual(execFileSync('git', ['-C', bare, 'show', 'main:DESIGN.md']).toString(), '# Design system\n');
  const titles = store().repos['o/fridge'].issues.map((i) => i.title);
  assert.strictEqual(new Set(titles).size, titles.length);
  assert.strictEqual(titles.length, 4);
});

test('github-plan refuses a files key outside the repo before any gh write', () => {
  const { env, store } = fakeGhStore();
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-new-')), 'x');
  const out = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/x', createRepo: { private: true, description: '', dir }, files: { '../x': 'a' }, epics: [EPIC] } }, env);
  assert.match(out.error, /file \.\.\/x is outside the repo/);
  assert.deepStrictEqual(Object.keys(store().repos), []);
  const git = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/x', createRepo: { private: true, description: '', dir }, files: { '.git/hooks/pre-commit': 'a' }, epics: [EPIC] } }, env);
  assert.match(git.error, /file \.git\/hooks\/pre-commit is outside the repo/);
  assert.deepStrictEqual(Object.keys(store().repos), []);
});

test('designApplies is false for a spec without ui tasks, true with one, always in a recheck', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'analyze-requirements.js'), 'utf8');
  const block = src.match(/\/\/ design critic: when it runs[\s\S]*?\/\/ end design critic/)[0];
  const designApplies = new Function(`${block}\nreturn designApplies;`)();
  assert.strictEqual(designApplies(false, [{ tasks: [{ kind: 'tdd' }] }], ['- [ ] T-1 Export (AC-1)']), false);
  assert.strictEqual(designApplies(false, [{ tasks: [{ kind: 'ui' }] }], []), true);
  assert.strictEqual(designApplies(false, [], ['- [ ] T-2 Form (AC-2) [ui]']), true);
  assert.strictEqual(designApplies(true, [], []), true);
  assert.match(src, /key: 'design'/);
  assert.match(src, /design: 'the spec line and the DESIGN\.md line, both quoted'/);
});

test('github-plan refuses a clone whose origin only ends with the repo name (xo/a is not o/a)', () => {
  const { env, store } = fakeGhStore({ repos: ['o/a'] });
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-new-')), 'a');
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/xo/a.git']);
  fs.writeFileSync(path.join(dir, 'f'), 'x');
  const out = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/a', createRepo: { private: true, description: '', dir }, epics: [EPIC] } }, env);
  assert.match(out.error, /is not empty and is not a clone of o\/a/);
  assert.deepStrictEqual(store().repos['o/a'].issues, []);
});

test('github-plan results carry the issue titles', () => {
  const { env } = fakeGhStore({ repos: ['o/app'] });
  const out = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/app', epics: [EPIC] } }, env);
  assert.strictEqual(out.result.epics[0].title, EPIC.title);
  assert.deepStrictEqual(out.result.children.map((c) => c.title), ['Gmail #1a: connect mailboxes (epic #1)', 'Gmail #1b: web | queue (epic #1)']);
});

test('settle-questions: a [tech] question with a real file:line moves to Resolved; the others stay open for the user', () => {
  const { dir, g, read, write } = repo();
  write('src/config.yml', 'app:\n  gcs:\n    bucket: x\n');
  write('src/untracked.yml', 'a: 1\n');
  g('add', 'src/config.yml');
  g('commit', '-qm', 'config');
  const spec = [
    '# Search', '', '- Slug: 12-csv', '- Status: draft', '', '## Open questions', '',
    '- Q-1 [tech] Names of the new properties? - *assumption if unanswered:* app.search-db.url',
    '  - option: spring.search.*',
    '- Q-2 [user] May a guest search? - *assumption if unanswered:* no',
    '- Q-3 [tech] Package of the class? - *assumption if unanswered:* db',
    '- Q-4 Old untagged question? - *assumption if unanswered:* yes',
    '- Q-5 [tech] Keep the index? - *assumption if unanswered:* keep',
    '', '## Resolved questions', '', '## Task breakdown', '',
  ].join('\n');
  write('.tdd-flow/features/12-csv/spec.md', spec);

  const listed = run(dir, 'settle-questions', { slug: '12-csv' });
  assert.strictEqual(listed.ok, true, listed.error);
  assert.deepStrictEqual(listed.result.open.map((q) => `${q.id} ${q.kind}`), ['Q-1 tech', 'Q-2 user', 'Q-3 tech', 'Q-4 user', 'Q-5 tech']);
  assert.strictEqual(listed.result.open[0].question, 'Names of the new properties?');
  assert.strictEqual(read('.tdd-flow/features/12-csv/spec.md'), spec);

  const r = run(dir, 'settle-questions', { slug: '12-csv', settled: [
    { id: 'Q-1', answer: 'app.search-db.*, like app.gcs.*', basis: 'src/config.yml:2', where: 'AC-1' },
    { id: 'Q-2', answer: 'no', basis: 'src/config.yml:1' },
    { id: 'Q-3', answer: 'db', basis: 'src/untracked.yml:1' },
    { id: 'Q-5', answer: 'keep', basis: 'src/config.yml:99' },
    { id: 'Q-8', answer: 'x', basis: 'src/config.yml:1' },
    { id: 'Q-4', answer: 'yes', basis: '../outside:1' },
  ] });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.settled, [{ id: 'Q-1', question: 'Names of the new properties?', answer: 'app.search-db.*, like app.gcs.*', basis: 'src/config.yml:2' }]);
  assert.deepStrictEqual(r.result.refused.map((x) => `${x.id}: ${x.reason}`), [
    'Q-2: not a [tech] question', 'Q-3: src/untracked.yml is not a file tracked in git', 'Q-5: src/config.yml has no line 99',
    'Q-8: not under ## Open questions', 'Q-4: not a [tech] question',
  ]);
  assert.deepStrictEqual(r.result.open.map((q) => `${q.id} ${q.kind}`), ['Q-2 user', 'Q-3 user', 'Q-4 user', 'Q-5 user']);
  const after = read('.tdd-flow/features/12-csv/spec.md');
  assert.match(after, /## Resolved questions\n\n- Q-1 Names of the new properties\? - \*\*Answer:\*\* settled from src\/config\.yml:2: app\.search-db\.\*, like app\.gcs\.\* \(\d{2}\.\d{2}\.\d{4}\) → AC-1\n {2}- option: spring\.search\.\*\n/);
  assert.match(after, /\n- Q-3 \[user\] Package of the class\?/);
  assert.match(after, /\n- Q-4 Old untagged question\?/);
  assert.match(run(dir, 'settle-questions', { slug: 'nope' }).error, /no \.tdd-flow\/features\/nope\/spec\.md/);
});

test('decisions: an answer settled from the code is no precedent, and answer-decision drops the kind tag', () => {
  const { dir, g, write } = trackedRepo();
  write('.tdd-flow/features/a-export/spec.md', decidedSpec('CSV export', '- Q-1 Names? - **Answer:** settled from src/a.yml:2: app.x.* (04.12.2026) → no change\n- Q-2 Guests? - **Answer:** no (04.12.2026) → AC-1'));
  g('add', '.tdd-flow');
  g('commit', '-qm', 'spec');
  assert.deepStrictEqual(run(dir, 'decisions', {}).result.decisions.filter((x) => x.slug === 'a-export').map((x) => x.id), ['Q-2']);
});

test('ports gives each project its own block, the same one to its worktrees, and writes the stack line once', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-'));
  const file = path.join(home, '.claude', 'dev-ports.json');
  const env = { HOME: home };
  const a = repo();
  const b = repo();
  const first = run(a.dir, 'ports', {}, env).result;
  assert.deepStrictEqual([first.base, first.end, first.web, first.backend, first.database, first.services, first.assigned],
    [10100, 10199, 10100, 10110, 10120, 10130, true]);
  assert.strictEqual(first.name, path.basename(a.dir));
  assert.deepStrictEqual([run(b.dir, 'ports', {}, env).result.base, run(a.dir, 'ports', {}, env).result.assigned], [10200, false]);

  const wt = path.join(fs.realpathSync(os.tmpdir()), `tdd-flow-ports-wt-${process.pid}`);
  a.g('worktree', 'add', '-q', '-b', 'feature/x', wt);
  assert.deepStrictEqual([run(wt, 'ports', {}, env).result.base, Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).projects).length], [10100, 2]);
  a.g('worktree', 'remove', '--force', wt);

  assert.strictEqual(run(a.dir, 'ports', { write: true }, env).result.wrote, true);
  assert.match(a.read('.tdd-flow/stack.md'), /\ndev ports: 10100-10199 \(web 10100, backend 10110, database 10120, other services from 10130\)\n$/);
  assert.strictEqual(run(a.dir, 'ports', { write: true }, env).result.wrote, false);
  assert.strictEqual(a.read('.tdd-flow/stack.md').match(/dev ports:/g).length, 1);
  b.write('.tdd-flow/stack.md', 'dev ports:  (filled by tdd-flow ports)\ndefault branch: main\n');
  run(b.dir, 'ports', { write: true }, env);
  assert.match(b.read('.tdd-flow/stack.md'), /^dev ports: 10200-10299 .*\ndefault branch: main\n$/);
});

test('ports reuses a freed block, refuses a full range and never writes over a broken file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-'));
  const file = path.join(home, '.claude', 'dev-ports.json');
  const env = { HOME: home };
  const { dir } = repo();
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ version: 1, first: 10100, blockSize: 100, projects: { '/gone/a': { name: 'a', base: 10100 }, '/gone/c': { name: 'c', base: 10300 } } }));
  assert.strictEqual(run(dir, 'ports', {}, env).result.base, 10200);

  fs.writeFileSync(file, JSON.stringify({ version: 1, first: 49000, blockSize: 100, projects: { '/gone/a': { name: 'a', base: 49000 } } }));
  assert.match(run(dir, 'ports', {}, env).error, /no free port block below 49152/);

  fs.writeFileSync(file, '{broken');
  assert.match(run(dir, 'ports', {}, env).error, /not valid JSON/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{broken');
});

test('suite with e2e takes no turn when stack.md says e2e isolated: yes', () => {
  const { dir, write } = repo();
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ntest command (e2e): `node -e 0`\ne2e isolated: yes\ndefault branch: main\n');
  const turn = path.join(dir, '.git', 'tdd-flow', 'e2e-turn.json');
  fs.mkdirSync(path.dirname(turn), { recursive: true });
  const held = JSON.stringify({ owner: os.tmpdir(), at: Date.now() });
  fs.writeFileSync(turn, held);
  const r = run(dir, 'suite', { e2e: true }, { TDD_FLOW_CALL_MS: '300' }).result;
  assert.deepStrictEqual([r.ran, r.pass, r.waiting], [true, true, undefined]);
  assert.strictEqual(fs.readFileSync(turn, 'utf8'), held);
});

test('serialGroups keeps the serial entries that prefix a touched path, all of them when no path is known', () => {
  assert.deepStrictEqual(serialGroups(['backend/src/A.java'], ['backend/', 'web/']), ['backend/']);
  assert.deepStrictEqual(serialGroups(['openapi.json'], ['openapi.json']), ['openapi.json']);
  assert.deepStrictEqual(serialGroups([], ['backend/', 'web/']), ['backend/', 'web/']);
});

test('specPaths takes backtick tokens with a slash or an extension from spec and tasks', () => {
  assert.deepStrictEqual(specPaths('Edit `backend/src/A.java` and `foo`', 'also `openapi.json`, `web/`'),
    ['backend/src/A.java', 'openapi.json', 'web/']);
});

test('readStack reads serial paths, [] when the key is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-serial-'));
  fs.mkdirSync(path.join(dir, '.tdd-flow'));
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    fs.writeFileSync('.tdd-flow/stack.md', 'default branch: main\n');
    assert.deepStrictEqual(readStack().serialPaths, []);
    fs.writeFileSync('.tdd-flow/stack.md', 'serial paths: `backend/`, web/\n');
    assert.deepStrictEqual(readStack().serialPaths, ['backend/', 'web/']);
  } finally { process.chdir(cwd); }
});

/** A tracked repo with an origin remote; `permit` is the path of its merge permit file. */
function permitRepo() {
  const r = trackedRepo();
  r.g('remote', 'add', 'origin', 'https://example.com/acme/app.git');
  const permit = path.join(path.resolve(r.dir, execFileSync('git', ['-C', r.dir, 'rev-parse', '--git-common-dir']).toString().trim()), 'tdd-flow', 'merge-permit.json');
  const inRepo = (fn) => { const cwd = process.cwd(); process.chdir(r.dir); try { return fn(); } finally { process.chdir(cwd); } };
  return { ...r, permit, inRepo };
}

test('merge-permit writes the permit and readPermit lists the branches', () => {
  const { dir, permit, inRepo } = permitRepo();
  const res = run(dir, 'merge-permit', { slugs: ['a', 'b'] });
  assert.strictEqual(res.ok, true);
  const out = res.result;
  assert.strictEqual(fs.realpathSync(out.file), fs.realpathSync(permit));
  assert.deepStrictEqual(out.branches, ['feature/a', 'feature/b']);
  const file = JSON.parse(fs.readFileSync(permit, 'utf8'));
  assert.deepStrictEqual(Object.keys(file).sort(), ['branches', 'expires', 'repo']);
  assert.strictEqual(file.repo, 'https://example.com/acme/app.git');
  const left = Date.parse(file.expires) - Date.now();
  assert.ok(left > 23.9 * 3600e3 && left <= 24 * 3600e3, `expires in ${left} ms`);
  assert.deepStrictEqual(inRepo(readPermit).branches, ['feature/a', 'feature/b']);
  // A new permit replaces the old one.
  run(dir, 'merge-permit', { slugs: ['c'] });
  assert.deepStrictEqual(inRepo(readPermit).branches, ['feature/c']);
});

test('readPermit is null when expired, for another origin, or missing', () => {
  const { dir, g, permit, inRepo } = permitRepo();
  assert.strictEqual(inRepo(readPermit), null);
  run(dir, 'merge-permit', { slugs: ['a'] });
  const file = JSON.parse(fs.readFileSync(permit, 'utf8'));
  fs.writeFileSync(permit, JSON.stringify({ ...file, expires: new Date(Date.now() - 3600e3).toISOString() }));
  assert.strictEqual(inRepo(readPermit), null);
  fs.writeFileSync(permit, JSON.stringify(file));
  assert.ok(inRepo(readPermit));
  g('remote', 'set-url', 'origin', 'https://example.com/other/app.git');
  assert.strictEqual(inRepo(readPermit), null);
});

test('merge-permit revoke deletes the file, also when there is none', () => {
  const { dir, permit } = permitRepo();
  assert.strictEqual(run(dir, 'merge-permit', { revoke: true }).ok, true);
  run(dir, 'merge-permit', { slugs: ['a'] });
  assert.ok(fs.existsSync(permit));
  assert.strictEqual(run(dir, 'merge-permit', { revoke: true }).ok, true);
  assert.ok(!fs.existsSync(permit));
});

test('merge-permit refuses bad slugs and a repo without origin', () => {
  const { dir } = permitRepo();
  for (const slugs of [undefined, [], 'a', [1]]) assert.strictEqual(run(dir, 'merge-permit', { slugs }).ok, false);
  const bare = trackedRepo();
  const out = run(bare.dir, 'merge-permit', { slugs: ['a'] });
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /origin/);
  const cwd = process.cwd(); process.chdir(bare.dir);
  try { assert.strictEqual(readPermit(), null); } finally { process.chdir(cwd); }
});

/**
 * merge-pr setup: specs 12-csv and 13-chart (depends on 12-csv) on main, a local bare origin, the worktree of 12-csv
 * with one commit pushed as feature/12-csv, its run `done` with PR #7, and a fake gh holding that open PR. `checks`:
 * the PR's check rows; `runs`: gh run list rows of the head commit; `permit`: write a merge permit for 12-csv.
 */
function mergeRepo({ checks = [{ name: 'test', state: 'SUCCESS', bucket: 'pass', link: '', workflow: 'ci' }], runs = [], permit = true, offline = [] } = {}) {
  const r = queueRepo({ '12-csv': { depends: 'none' }, '13-chart': { depends: '12-csv' } });
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
  r.g('remote', 'add', 'origin', origin);
  r.g('push', '-q', 'origin', 'main');
  const wt = run(r.dir, 'worktree', { slug: '12-csv' }).result.path;
  fs.writeFileSync(path.join(wt, 'csv.js'), 'module.exports = 1;\n');
  execFileSync('git', ['add', 'csv.js'], { cwd: wt });
  execFileSync('git', ['commit', '-qm', 'csv export'], { cwd: wt });
  execFileSync('git', ['push', '-q', 'origin', 'feature/12-csv'], { cwd: wt });
  const tip = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt }).toString().trim();
  const url = 'https://example.test/pr/7';
  run(r.dir, 'run-report', { slug: '12-csv', status: 'done', prUrl: url });
  if (permit) run(r.dir, 'merge-permit', { slugs: ['12-csv'] });
  const gh = fakeGhStore({ origin, prs: [{ number: 7, state: 'OPEN', url, headRefName: 'feature/12-csv', headRefOid: tip }], checks, runs, offline });
  const mergePr = (input = {}) => run(r.dir, 'merge-pr', { slug: '12-csv', callSeconds: 1, ...input }, { ...gh.env, ...fakeClaude([]) });
  return { ...r, wt, tip, url, gh, mergePr };
}
const mergeCall = (tip) => `pr merge feature/12-csv --squash --delete-branch --match-head-commit ${tip}`;

test('merge-pr refuses without a merge permit and never calls gh pr merge', () => {
  const { gh, mergePr, url } = mergeRepo({ permit: false });
  const out = mergePr();
  assert.strictEqual(out.ok, true, out.error);
  assert.deepStrictEqual(out.result, { slug: '12-csv', pr: url, merged: false, step: 'permit', reason: out.result.reason, unblocked: [] });
  assert.match(out.result.reason, /no valid merge permit lists feature\/12-csv/);
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
  assert.strictEqual(run(mergeRepo().dir, 'merge-pr', { slug: '../x' }).ok, false);
});

test('merge-pr with approvedByPerson merges without a permit and leaves an autopilot permit alone', () => {
  const m = mergeRepo({ permit: false });
  run(m.dir, 'merge-permit', { slugs: ['13-chart'] });
  const permitFile = path.join(path.resolve(m.dir, m.g('rev-parse', '--git-common-dir').toString().trim()), 'tdd-flow', 'merge-permit.json');
  const permit = fs.readFileSync(permitFile, 'utf8');
  const r = m.mergePr({ approvedByPerson: true });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.merged, true, r.result.reason);
  assert.strictEqual(fs.readFileSync(permitFile, 'utf8'), permit);
});

test('merge-pr merges a green PR, fast-forwards main, removes the worktree and names the unblocked spec', () => {
  const { dir, g, wt, tip, url, gh, mergePr } = mergeRepo();
  const out = mergePr();
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.again, undefined);
  assert.deepStrictEqual(out.result, { slug: '12-csv', pr: url, merged: true, unblocked: ['13-chart'] });
  assert.ok(gh.calls().split('\n').includes(mergeCall(tip)), gh.calls());
  assert.strictEqual(g('rev-parse', 'main').toString().trim(), tip);
  assert.ok(!fs.existsSync(wt));
  assert.strictEqual(g('branch', '--list', 'feature/12-csv').toString(), '');
  assert.ok(!fs.existsSync(runFilePath(dir, '12-csv')));
});

test('merge-pr waits when GitHub is not reachable: again, no mergeBlocked, no rerun, no merge', () => {
  const { dir, gh, mergePr } = mergeRepo({ offline: ['pr checks'] });
  const out = mergePr({ rerunFailed: true });
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.again, true);
  assert.strictEqual(out.result.merged, false);
  assert.strictEqual(out.result.step, 'checks');
  assert.match(out.result.reason, /GitHub not reachable/);
  const calls = gh.calls();
  assert.ok(!calls.includes('pr merge') && !calls.includes('run rerun'), calls);
  const rec = runFile(dir, '12-csv');
  assert.strictEqual(rec.mergeBlocked, undefined);
  assert.strictEqual(rec.mergeRetried, undefined);
});

test('merge-pr waits when the PR cannot be read because GitHub is not reachable', () => {
  const { mergePr } = mergeRepo({ offline: ['pr view'] });
  const out = mergePr();
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.again, true);
  assert.strictEqual(out.result.step, 'pr');
  assert.match(out.result.reason, /GitHub not reachable/);
});

test('merge-pr watch: a green PR is ready without a merge permit and is never merged', () => {
  const { gh, mergePr, wt, url } = mergeRepo({ permit: false });
  const out = mergePr({ watch: true });
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.result.merged, false);
  assert.strictEqual(out.result.ready, true);
  assert.strictEqual(out.result.pr, url);
  assert.strictEqual(out.again, undefined);
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
  assert.ok(fs.existsSync(wt));
});

test('merge-pr watch: a red PR stops at checks like a merge would', () => {
  const { gh, mergePr } = mergeRepo({ permit: false, checks: [{ name: 'test', state: 'FAILURE', bucket: 'fail', link: '', workflow: 'ci' }] });
  const out = mergePr({ watch: true });
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.result.step, 'checks');
  assert.strictEqual(out.result.ready, undefined);
  assert.match(out.result.reason, /failed checks: ci \/ test/);
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
});

test('merge-pr waits while CI is pending and never merges', () => {
  const { gh, mergePr, wt } = mergeRepo({ checks: [{ name: 'test', state: 'PENDING', bucket: 'pending', link: '', workflow: 'ci' }] });
  const out = mergePr();
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.again, true);
  assert.strictEqual(out.result.merged, false);
  assert.strictEqual(out.result.step, 'checks');
  assert.match(out.result.reason, /ci \/ test/);
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
  assert.ok(fs.existsSync(wt));
});

test('merge-pr stops on a red check and records mergeBlocked in the run file', () => {
  const { dir, gh, mergePr } = mergeRepo({ checks: [{ name: 'test', state: 'FAILURE', bucket: 'fail', link: '', workflow: 'ci' }, { name: 'lint', state: 'SUCCESS', bucket: 'pass', link: '', workflow: 'ci' }] });
  const out = mergePr();
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.again, undefined);
  assert.strictEqual(out.result.merged, false);
  assert.strictEqual(out.result.step, 'checks');
  assert.match(out.result.reason, /ci \/ test/);
  assert.doesNotMatch(out.result.reason, /lint/);
  assert.deepStrictEqual(out.result.unblocked, []);
  assert.match(runFile(dir, '12-csv').mergeBlocked, /ci \/ test/);
  assert.strictEqual(runFile(dir, '12-csv').status, 'done');
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
});

test('merge-pr reruns the failed jobs once; a second rerunFailed is refused', () => {
  const runs = [
    { databaseId: 99, name: 'ci', workflowName: 'ci', status: 'completed', conclusion: 'failure', url: 'https://example.test/actions/runs/99' },
    { databaseId: 98, name: 'lint', workflowName: 'lint', status: 'completed', conclusion: 'success', url: 'https://example.test/actions/runs/98' },
  ];
  // The red check completed after the rerun (a time in the future): the rerun did not help.
  const later = new Date(Date.now() + 3600e3).toISOString();
  const { dir, gh, tip, mergePr } = mergeRepo({ checks: [{ name: 'test', state: 'FAILURE', bucket: 'fail', link: '', workflow: 'ci', completedAt: later }], runs });
  const first = mergePr({ rerunFailed: true });
  assert.strictEqual(first.ok, true, first.error);
  assert.strictEqual(first.again, true);
  assert.strictEqual(first.result.merged, false);
  assert.ok(gh.calls().split('\n').includes(`run list --commit ${tip} --json databaseId,name,workflowName,status,conclusion,url`), gh.calls());
  assert.strictEqual(runFile(dir, '12-csv').mergeRetried, true);
  // Still red after the rerun: refused, no second rerun.
  const second = mergePr({ rerunFailed: true });
  assert.strictEqual(second.ok, true, second.error);
  assert.strictEqual(second.again, undefined);
  assert.strictEqual(second.result.step, 'checks');
  assert.match(second.result.reason, /already retried/);
  assert.deepStrictEqual(gh.calls().split('\n').filter((l) => l.startsWith('run rerun')), ['run rerun 99 --failed']);
  assert.match(runFile(dir, '12-csv').mergeBlocked, /ci \/ test/);
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
});

test('merge-pr reruns once when CI goes red after a push left the head pending at the start of the call', () => {
  const run99 = (status, conclusion) => [{ databaseId: 99, name: 'ci', workflowName: 'ci', status, conclusion, url: 'https://example.test/actions/runs/99' }];
  // The fixer pushed: the new head's runs are still in progress when merge-pr starts, then red while it polls.
  const later = new Date(Date.now() + 3600e3).toISOString();
  const { dir, gh, mergePr } = mergeRepo({ checks: [{ name: 'test', state: 'FAILURE', bucket: 'fail', link: '', workflow: 'ci', completedAt: later }], runs: run99('in_progress', '') });
  gh.update((db) => { db.nextRuns = run99('completed', 'failure'); });
  const reruns = () => gh.calls().split('\n').filter((l) => l.startsWith('run rerun'));
  const first = mergePr({ rerunFailed: true });
  assert.strictEqual(first.ok, true, first.error);
  assert.strictEqual(first.again, true);
  assert.strictEqual(first.result.step, 'checks');
  assert.deepStrictEqual(reruns(), ['run rerun 99 --failed']);
  assert.strictEqual(runFile(dir, '12-csv').mergeRetried, true);
  assert.strictEqual(runFile(dir, '12-csv').mergeBlocked, undefined);
  // Red again after the rerun: no second rerun.
  const second = mergePr({ rerunFailed: true });
  assert.strictEqual(second.ok, true, second.error);
  assert.strictEqual(second.again, undefined);
  assert.match(second.result.reason, /already retried/);
  assert.deepStrictEqual(reruns(), ['run rerun 99 --failed']);
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
});

test('merge-pr waits while no checks are reported yet, and counts none as green after the grace', () => {
  const { dir, gh, mergePr } = mergeRepo({ checks: [] });
  const out = mergePr();
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.again, true);
  assert.strictEqual(out.result.step, 'checks');
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
  // The grace started with the first call for this head: once it has passed, no checks is green.
  const rf = runFile(dir, '12-csv');
  fs.writeFileSync(runFilePath(dir, '12-csv'), JSON.stringify({ ...rf, checksSince: { ...rf.checksSince, at: new Date(Date.now() - 10 * 60000).toISOString() } }));
  const after = mergePr();
  assert.strictEqual(after.ok, true, after.error);
  assert.strictEqual(after.result.merged, true);
});

test('merge-pr treats red checks that completed before the rerun as pending', () => {
  const runs = [{ databaseId: 99, name: 'ci', workflowName: 'ci', status: 'completed', conclusion: 'failure', url: 'https://example.test/actions/runs/99' }];
  const before = new Date(Date.now() - 60000).toISOString();
  const { dir, gh, mergePr } = mergeRepo({ checks: [{ name: 'test', state: 'FAILURE', bucket: 'fail', link: '', workflow: 'ci', completedAt: before }], runs });
  assert.strictEqual(mergePr({ rerunFailed: true }).again, true);
  const stale = mergePr({ rerunFailed: true });
  assert.strictEqual(stale.ok, true, stale.error);
  assert.strictEqual(stale.again, true);
  assert.strictEqual(stale.result.step, 'checks');
  assert.strictEqual(runFile(dir, '12-csv').mergeBlocked, undefined);
  assert.deepStrictEqual(gh.calls().split('\n').filter((l) => l.startsWith('run rerun')), ['run rerun 99 --failed']);
});

test('merge-pr called again after the merge finishes it without a second gh pr merge', () => {
  const { url, gh, tip, mergePr } = mergeRepo();
  assert.strictEqual(mergePr().result.merged, true);
  const again = mergePr();
  assert.strictEqual(again.ok, true, again.error);
  assert.deepStrictEqual(again.result, { slug: '12-csv', pr: url, merged: true, unblocked: [] });
  assert.strictEqual(gh.calls().split('\n').filter((l) => l === mergeCall(tip)).length, 1);
});

test('merge-pr on a PR merged before it ran fast-forwards main and cleans up', () => {
  const { dir, g, wt, tip, url, gh, mergePr } = mergeRepo();
  // Merged on GitHub, but the process stopped before base and cleanup.
  gh.update((db) => { db.prs[0].state = 'MERGED'; });
  execFileSync('git', ['push', '-q', 'origin', 'feature/12-csv:main'], { cwd: wt });
  const out = mergePr();
  assert.strictEqual(out.ok, true, out.error);
  assert.deepStrictEqual(out.result, { slug: '12-csv', pr: url, merged: true, unblocked: [] });
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
  assert.strictEqual(g('rev-parse', 'main').toString().trim(), tip);
  assert.ok(!fs.existsSync(wt));
  assert.ok(!fs.existsSync(runFilePath(dir, '12-csv')));
});

test('merge-pr waits while the PR does not show the worktree HEAD yet', () => {
  const { gh, wt, mergePr } = mergeRepo();
  // A push GitHub has not shown yet: the PR still lists the older head, whose checks are green.
  gh.update((db) => { db.prs[0].headRefOid = '0000000000000000000000000000000000000001'; });
  const out = mergePr();
  assert.strictEqual(out.ok, true, out.error);
  assert.strictEqual(out.again, true);
  assert.strictEqual(out.result.merged, false);
  assert.strictEqual(out.result.step, 'checks');
  assert.ok(!gh.calls().includes('pr merge'), gh.calls());
  assert.ok(fs.existsSync(wt));
});

/** A repo with an origin and a fake gh on it, the draft `b` committed on main; `a` approved. */
function approveRepo({ checks = [] } = {}) {
  const r = queueRepo({ a: { depends: 'none' }, b: { depends: 'a', status: 'draft' } });
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
  r.g('remote', 'add', 'origin', origin);
  r.g('push', '-q', 'origin', 'main');
  const gh = fakeGhStore({ origin, checks });
  const show = (ref, file) => execFileSync('git', ['-C', origin, 'show', `${ref}:${file}`]).toString();
  return { ...r, origin, gh, show, call: (cmd, input) => run(r.dir, cmd, input, { ...gh.env, ...fakeClaude([]) }) };
}

test('approve pushes spec/<slug> with Status approved from the working tree and opens a PR, leaving the checkout as it is', () => {
  const { dir, g, write, read: readFile, gh, show, call } = approveRepo();
  // An edit nobody committed yet (resolve-questions) and an untracked file go along.
  write('.tdd-flow/features/b/spec.md', readFile('.tdd-flow/features/b/spec.md').replace('## Goal', '## Goal\nEdited.'));
  write('.tdd-flow/features/b/notes.md', 'notes\n');
  const head = g('rev-parse', 'HEAD').toString();
  const before = g('status', '--porcelain').toString();
  const r = call('approve', { slug: 'b' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result, { slug: 'b', branch: 'spec/b', prUrl: 'https://example.test/pr/1' });
  const spec = show('spec/b', '.tdd-flow/features/b/spec.md');
  assert.match(spec, /- Status: approved\n/);
  assert.match(spec, /Edited\./);
  assert.strictEqual(show('spec/b', '.tdd-flow/features/b/notes.md'), 'notes\n');
  assert.strictEqual(show('spec/b', '.tdd-flow/features/a/spec.md'), show('main', '.tdd-flow/features/a/spec.md'));
  assert.strictEqual(execFileSync('git', ['-C', dir, 'log', '-1', '--format=%s', 'spec/b']).toString().trim(), 'docs(b): approve spec');
  assert.deepStrictEqual(gh.store().prs.map((p) => [p.headRefName, p.baseRefName, p.title]), [['spec/b', 'main', 'docs(b): approve spec']]);
  // The main checkout: same commit, same branch, same changes, its own index untouched.
  assert.strictEqual(g('rev-parse', 'HEAD').toString(), head);
  assert.strictEqual(g('branch', '--show-current').toString().trim(), 'main');
  assert.strictEqual(g('status', '--porcelain').toString(), before);
  assert.match(readFile('.tdd-flow/features/b/spec.md'), /- Status: draft\n/);
  // A second approval is refused: the branch exists.
  assert.match(call('approve', { slug: 'b' }).error, /spec\/b already exists here/);
});

test('approve refuses a spec that is not a draft or has open questions', () => {
  const { write, read: readFile, gh, call } = approveRepo();
  assert.match(call('approve', { slug: 'a' }).error, /a is "approved", not a draft/);
  write('.tdd-flow/features/b/spec.md', `${readFile('.tdd-flow/features/b/spec.md')}\n## Open questions\n\n- Q-1 [user] Which? - *assumption if unanswered:* x\n`);
  assert.match(call('approve', { slug: 'b' }).error, /b has 1 open question: resolve them first \(\/tdd-flow:resolve-questions b\)/);
  assert.match(call('approve', { slug: 'zz' }).error, /spec\.md is missing/);
  assert.deepStrictEqual(gh.store().prs, []);
});

test('merge-spec merges a green spec PR, deletes the branch and fast-forwards main onto the approved spec', () => {
  const { g, read: readFile, gh, call } = approveRepo({ checks: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass', link: '', workflow: '' }] });
  assert.strictEqual(call('approve', { slug: 'b' }).ok, true);
  const r = call('merge-spec', { slug: 'b' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result, { slug: 'b', pr: 'https://example.test/pr/1', merged: true });
  assert.match(gh.calls(), /pr merge spec\/b --squash --delete-branch --match-head-commit [0-9a-f]{40}/);
  assert.match(readFile('.tdd-flow/features/b/spec.md'), /- Status: approved\n/);
  assert.strictEqual(g('status', '--porcelain').toString(), '');
  assert.strictEqual(g('branch', '--list', 'spec/*').toString(), '');
});

test('merge-spec drops an untracked draft copy so main fast-forwards, and keeps one edited after the approval', () => {
  const { g, write, read: readFile, call } = approveRepo();
  write('.tdd-flow/features/c/spec.md', '# Spec c\n\n- Status: draft\n- Depends on: none\n');
  assert.strictEqual(call('approve', { slug: 'c' }).ok, true);
  assert.strictEqual(call('merge-spec', { slug: 'c' }).result.reason, undefined);
  assert.match(readFile('.tdd-flow/features/c/spec.md'), /- Status: approved\n/);
  assert.strictEqual(g('status', '--porcelain').toString(), '');
  write('.tdd-flow/features/d/spec.md', '# Spec d\n\n- Status: draft\n- Depends on: none\n');
  assert.strictEqual(call('approve', { slug: 'd' }).ok, true);
  write('.tdd-flow/features/d/spec.md', '# Spec d\n\n- Status: draft\n- Depends on: c\n');
  const r = call('merge-spec', { slug: 'd' }).result;
  assert.strictEqual(r.merged, true);
  assert.match(r.reason, /features\/d was edited after the approval: main was not fast-forwarded/);
  assert.match(readFile('.tdd-flow/features/d/spec.md'), /Depends on: c/);
});

test('merge-spec refuses red or pending checks and a closed PR, and merges nothing', () => {
  const { gh, call } = approveRepo({ checks: [{ name: 'ci', state: 'FAILURE', bucket: 'fail', link: '', workflow: 'test' }] });
  assert.strictEqual(call('approve', { slug: 'b' }).ok, true);
  assert.match(call('merge-spec', { slug: 'b' }).error, /failed checks: test \/ ci/);
  gh.update((db) => { db.checks = [{ name: 'ci', state: 'PENDING', bucket: 'pending', link: '', workflow: '' }]; });
  assert.match(call('merge-spec', { slug: 'b' }).error, /CI still runs: ci/);
  gh.update((db) => { db.prs[0].state = 'CLOSED'; });
  assert.match(call('merge-spec', { slug: 'b' }).error, /spec PR #1 is closed, not open/);
  assert.doesNotMatch(gh.calls(), /pr merge/);
});

// ---- queue-order (T-1) ----

/** Runs `queue-order` and returns the parsed output plus the exit status. */
function queueOrder(dir, input, prs = [], sessions = []) {
  const r = spawnSync(process.execPath, [CLI, 'queue-order'], { cwd: dir, input: JSON.stringify(input || {}), encoding: 'utf8', env: { ...process.env, ...fakeGh(prs), ...fakeClaude(sessions) } });
  let out = {};
  try { out = JSON.parse(r.stdout.trim()); } catch { /* no JSON: the assertions on status and fields report it */ }
  return { ...out, status: r.status };
}
const orderFile = (dir) => path.join(path.resolve(dir, execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir']).toString().trim()), 'tdd-flow', 'queue-order.json');
const slugsOf = (r) => (r.result ? r.result.order : []).map((x) => x.slug);

test('queue-order stores the order under the git common dir, shared by worktrees (AC-1)', () => {
  const { dir, g } = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' }, c: { depends: 'none' } });
  const wt = path.join(fs.realpathSync(dir), '..', `tdd-flow-wt-${path.basename(dir)}`);
  g('worktree', 'add', '-q', '-b', 'other', wt);
  const moved = queueOrder(dir, { action: 'top', slug: 'c' });
  assert.strictEqual(moved.ok, true, moved.error);
  assert.strictEqual(fs.existsSync(path.join(path.resolve(dir, execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir']).toString().trim()), 'tdd-flow', 'queue-order.json')), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(orderFile(dir), 'utf8')).order.slice(0, 1), ['c']);
  assert.deepStrictEqual(slugsOf(queueOrder(wt, { action: 'show' })), ['c', 'a', 'b']);
  assert.strictEqual(g('status', '--porcelain').toString(), '');
  assert.strictEqual(execFileSync('git', ['-C', wt, 'status', '--porcelain']).toString(), '');
});

test('queue-order moves inside the wave and resets (AC-2)', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' }, c: { depends: 'none' }, d: { depends: 'none' }, e: { depends: 'a' }, f: { depends: 'a' } });
  const shown = queueOrder(dir, { action: 'show' });
  assert.strictEqual(shown.ok, true, shown.error);
  assert.deepStrictEqual(slugsOf(shown), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepStrictEqual(shown.result.order.map((x) => x.wave), [1, 1, 1, 1, 2, 2]);
  assert.strictEqual(shown.result.custom, false);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'up', slug: 'c' })), ['a', 'c', 'b', 'd', 'e', 'f']);
  assert.strictEqual(queueOrder(dir, { action: 'show' }).result.custom, true);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'reset' })), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'top', slug: 'd' })), ['d', 'a', 'b', 'c', 'e', 'f']);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'bottom', slug: 'd' })), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'down', slug: 'a' })), ['b', 'a', 'c', 'd', 'e', 'f']);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'move', slug: 'd', position: 2 })), ['b', 'd', 'a', 'c', 'e', 'f']);
  // No-ops at the edges and at the current place succeed.
  for (const input of [{ action: 'top', slug: 'b' }, { action: 'up', slug: 'b' }, { action: 'bottom', slug: 'c' }, { action: 'down', slug: 'c' }, { action: 'move', slug: 'd', position: 2 }]) {
    const r = queueOrder(dir, input);
    assert.strictEqual(r.status, 0, JSON.stringify(input));
    assert.deepStrictEqual(slugsOf(r), ['b', 'd', 'a', 'c', 'e', 'f']);
  }
  // Wave 2 specs stay behind wave 1; reset returns the default order, also from `queue`.
  assert.strictEqual(queueOrder(dir, { action: 'reset' }).status, 0);
  assert.strictEqual(fs.existsSync(orderFile(dir)), false);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'show' })), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.strictEqual(queueOrder(dir, { action: 'reset' }).status, 0);
  assert.deepStrictEqual(queue(dir, {}).result.ready.map((x) => x.slug), ['a', 'b', 'c', 'd']);
});

test('queue-order refuses bad targets and leaves the order file alone (AC-3)', () => {
  const { dir } = queueRepo({ x: { depends: 'none' }, y: { depends: 'none', status: 'draft' }, z: { depends: 'none' }, a: { depends: 'none' }, b: { depends: 'none' }, e: { depends: 'a' }, f: { depends: 'a' } });
  run(dir, 'run-report', { slug: 'z', status: 'running', session: 's-z' });
  const prs = [pr('x', 'MERGED', 3)];
  const sessions = [{ id: 's-z', kind: 'background', name: 'z', state: 'working' }];
  const refused = (input, re) => {
    const r = queueOrder(dir, input, prs, sessions);
    assert.notStrictEqual(r.status, 0, JSON.stringify(input));
    assert.match(String(r.error), re, JSON.stringify(input));
  };
  refused({ action: 'top', slug: 'nope' }, /unknown slug/i);
  refused({ action: 'top', slug: 'Bad Slug!' }, /unknown slug|invalid slug/i);
  refused({ action: 'top', slug: 'x' }, /not queued.*merged/i);
  refused({ action: 'top', slug: 'y' }, /not queued.*draft/i);
  refused({ action: 'top', slug: 'z' }, /not queued.*running/i);
  refused({ action: 'top', slug: 'e' }, /waits on a/);
  refused({ action: 'down', slug: 'f' }, /waits on a/);
  refused({ action: 'move', slug: 'a', position: 3 }, /position.*2/i);
  refused({ action: 'move', slug: 'a', position: 0 }, /position/i);
  refused({ action: 'move', slug: 'a' }, /position/i);
  refused({ action: 'top' }, /slug/i);
  refused({ slug: 'a' }, /action/i);
  assert.strictEqual(fs.existsSync(orderFile(dir)), false);
  // A refusal keeps an existing file as it was.
  assert.strictEqual(queueOrder(dir, { action: 'bottom', slug: 'a' }, prs, sessions).status, 0);
  const before = fs.readFileSync(orderFile(dir), 'utf8');
  refused({ action: 'top', slug: 'e' }, /waits on a/);
  assert.strictEqual(fs.readFileSync(orderFile(dir), 'utf8'), before);
});

test('queue-order ignores stale entries, keeps non-queued ones on write and reads broken files as none (AC-4)', () => {
  const { dir } = queueRepo({ r: { depends: 'none' }, b: { depends: 'none' }, a: { depends: 'none' }, d: { depends: 'none' } });
  run(dir, 'run-report', { slug: 'r', status: 'running', session: 's-r' });
  const prs = [pr('b', 'MERGED', 3)];
  const sessions = [{ id: 's-r', kind: 'background', name: 'r', state: 'working' }];
  fs.mkdirSync(path.dirname(orderFile(dir)), { recursive: true });
  fs.writeFileSync(orderFile(dir), JSON.stringify({ order: ['r', 'b', 'c', 'a'] }));
  const before = fs.readFileSync(orderFile(dir), 'utf8');
  assert.deepStrictEqual(queue(dir, { parallel: 5 }, prs, sessions).result.ready.map((x) => x.slug), ['a', 'd']);
  assert.deepStrictEqual(run(dir, 'pipeline', {}, { ...pipelineGh(prs, []), ...fakeClaude(sessions) }).result.queue.map((x) => x.slug), ['a', 'd']);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'show' }, prs, sessions)), ['a', 'd']);
  assert.strictEqual(fs.readFileSync(orderFile(dir), 'utf8'), before);
  assert.deepStrictEqual(slugsOf(queueOrder(dir, { action: 'top', slug: 'd' }, prs, sessions)), ['d', 'a']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(orderFile(dir), 'utf8')), { order: ['d', 'a', 'r'] });
  for (const broken of ['{not json', '["a"]', '{"order":"a"}', '{"order":[1,2]}']) {
    fs.writeFileSync(orderFile(dir), broken);
    const r = queueOrder(dir, { action: 'show' }, prs, sessions);
    assert.deepStrictEqual([slugsOf(r), r.result && r.result.custom], [['a', 'd'], false], broken);
  }
  fs.rmSync(orderFile(dir));
  assert.strictEqual(queueOrder(dir, { action: 'show' }, prs, sessions).result.custom, false);
});

test('queue-order refuses a spec that waits on an issue reference and writes no file (R1-1)', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, w: { depends: '#12' } });
  const r = queueOrder(dir, { action: 'top', slug: 'w' });
  assert.notStrictEqual(r.status, 0);
  assert.match(String(r.error), /w waits on #12/);
  assert.strictEqual(fs.existsSync(orderFile(dir)), false);
});

// ---- queue honours the stored order (T-2) ----

/** Writes a stored queue order the way `queue-order` stores it. */
function storeOrder(dir, order) {
  fs.mkdirSync(path.dirname(orderFile(dir)), { recursive: true });
  fs.writeFileSync(orderFile(dir), JSON.stringify({ order }));
}

test('queue honours the stored order, dependencies still win (AC-5)', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' }, c: { depends: 'a' }, d: { depends: 'none' } });
  storeOrder(dir, ['c', 'd']);
  const r = queue(dir, {});
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.ready.map((x) => x.slug), ['d', 'a', 'b']);
  assert.deepStrictEqual(r.result.waiting.map((x) => x.slug), ['c']);
  const readyText = r.result.text.split('\n').filter((l) => l.startsWith('ready')).join('\n');
  assert.ok(readyText.indexOf('Spec d') >= 0 && readyText.indexOf('Spec d') < readyText.indexOf('Spec a') && readyText.indexOf('Spec a') < readyText.indexOf('Spec b'), readyText);
  const parallel = queue(dir, { parallel: 1 }).result;
  assert.deepStrictEqual(parallel.ready.map((x) => x.slug), ['d']);
  assert.deepStrictEqual(parallel.waiting.map((x) => x.slug), ['c', 'a', 'b']);
  const merged = queue(dir, {}, [pr('a', 'MERGED')]).result;
  assert.strictEqual(merged.ready[0].slug, 'c');
});

test('pipeline Queue column lists the effective order, wave 1 before wave 2 (AC-6)', () => {
  const { dir } = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' }, d: { depends: 'a' }, e: { depends: 'a' } });
  storeOrder(dir, ['e', 'b']);
  const r = pipeline(dir);
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.queue.map((x) => x.slug), ['b', 'a', 'e', 'd']);
  assert.deepStrictEqual(r.result.queue.map((x) => x.wave), [1, 1, 2, 2]);
  assert.ok(r.result.queue.every((x) => 'why' in x));
  assert.deepStrictEqual(r.result.queue.map((x) => x.slug), slugsOf(queueOrder(dir, { action: 'show' })));
});

// T-1 / AC-1: phase changes are timed in the run file.
test('AC-1 phase records timed phases entries in the run file and they survive run-report and merge-pr save', () => {
  const { dir, wt, url, mergePr } = mergeRepo({ permit: false, checks: [{ name: 'test', state: 'FAILURE', bucket: 'fail', link: '', workflow: 'ci' }] });
  const before = runFile(dir, '12-csv');
  fs.writeFileSync(path.join(wt, '.tdd-flow/state.json'), '{"feature":"12-csv","phase":"IDLE","task":"T-2"}\n');
  // Output of phase is unchanged.
  assert.deepStrictEqual(run(wt, 'phase', { phase: 'RED' }).result, { phase: 'RED', previous: 'IDLE' });
  run(wt, 'phase', { phase: 'RED' }); // repeat with the open phase and task: no new entry
  run(wt, 'phase', { phase: 'GREEN' });
  run(wt, 'phase', { phase: 'IDLE' });
  run(dir, 'run-report', { slug: '12-csv', status: 'running', session: 's-1' });
  const phases = runFile(dir, '12-csv').phases;
  assert.deepStrictEqual(phases.map((p) => [p.phase, p.task]), [['RED', 'T-2'], ['GREEN', 'T-2']]);
  for (const p of phases) assert.ok(!Number.isNaN(Date.parse(p.start)) && !Number.isNaN(Date.parse(p.end)), JSON.stringify(p));
  assert.strictEqual(phases[0].end, phases[1].start);
  // REVIEW is recorded as lower-case review.
  run(wt, 'phase', { phase: 'REVIEW' });
  run(wt, 'phase', { phase: 'IDLE' });
  assert.strictEqual(runFile(dir, '12-csv').phases[2].phase, 'review');
  // merge-pr's save() keeps phases and the other fields (a done run with a PR, so merge-pr reaches the checks).
  run(dir, 'run-report', { slug: '12-csv', status: 'done', prUrl: url, session: 's-1' });
  assert.strictEqual(mergePr({ watch: true }).result.step, 'checks');
  const after = runFile(dir, '12-csv');
  assert.strictEqual(after.phases.length, 3);
  assert.strictEqual(after.slug, before.slug);
  assert.strictEqual(after.session, 's-1');
  // A state.json naming another feature creates no run file and does not fail.
  const other = repo();
  other.write('.tdd-flow/state.json', '{"feature":"other","phase":"IDLE","task":"T-2"}\n');
  assert.deepStrictEqual(run(other.dir, 'phase', { phase: 'RED' }).result, { phase: 'RED', previous: 'IDLE' });
  assert.strictEqual(fs.existsSync(runFilePath(other.dir, '12-csv')), false);
  assert.strictEqual(fs.existsSync(runFilePath(other.dir, 'other')), false);
});

// T-2 / AC-2: startup and waiting time are timed in the run file.
test('AC-2 phases get a startup entry and a waiting entry with its kind, closed in order, earlier entries kept', () => {
  const w = withWorktree();
  const status = run(w.dir, 'worktree', { slug: '12-csv' }); // the run starts: run file `starting`
  assert.strictEqual(status.ok, true, status.error);
  assert.strictEqual(runFile(w.dir, '12-csv').status, 'starting');
  fs.writeFileSync(path.join(w.wt, '.tdd-flow/state.json'), '{"feature":"12-csv","phase":"IDLE","task":"T-2"}\n');
  runStateHook.record({ session_id: 's-1-uuid', cwd: w.wt, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm ci' } });
  run(w.wt, 'phase', { phase: 'RED' });
  run(w.wt, 'phase', { phase: 'GREEN' });
  const phases = runFile(w.dir, '12-csv').phases || [];
  assert.deepStrictEqual(phases.map((p) => p.phase), ['startup', 'waiting', 'RED', 'GREEN']);
  assert.strictEqual(phases[1].kind, 'permission');
  assert.strictEqual(phases[0].end, phases[1].start);
  assert.strictEqual(phases[1].end, phases[2].start);
  for (const p of phases.slice(0, 3)) assert.ok(Date.parse(p.end) >= Date.parse(p.start), JSON.stringify(p));
  // A restart of the spec keeps the earlier entries and appends new ones.
  const before = phases.map((p) => JSON.stringify(p));
  run(w.wt, 'phase', { phase: 'IDLE' });
  run(w.dir, 'run-report', { slug: '12-csv', status: 'blocked', details: 'x' });
  const after = (runFile(w.dir, '12-csv').phases || []).map((p) => JSON.stringify(p));
  assert.deepStrictEqual(after.slice(0, 3), before.slice(0, 3));
  assert.strictEqual(JSON.parse(after[3]).phase, 'GREEN');
});

// T-2 / AC-2: a CI wait is timed as a `ci` entry (ci-watch), earlier entries are kept.
test('AC-2 ci-watch records a ci entry from the first pending call to the final verdict, earlier entries kept', () => {
  const { dir } = githubRepo();
  run(dir, 'run-report', { slug: '12-csv', status: 'running', session: 's-1' });
  run(dir, 'phase', { phase: 'RED' });
  run(dir, 'phase', { phase: 'IDLE' });
  const checks = (bucket) => ({ out: JSON.stringify([{ name: 't', state: 'X', bucket, link: '', workflow: 'ci' }]), code: bucket === 'pending' ? 8 : 0 });
  const gh = (bucket) => scriptedGh({ 'pr checks': checks(bucket), 'pr view': { out: '{"reviewDecision":"APPROVED"}' } });
  assert.strictEqual(run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, gh('pending')).again, true);
  const waiting = runFile(dir, '12-csv').phases;
  assert.deepStrictEqual(waiting.map((p) => p.phase), ['RED', 'ci']);
  assert.strictEqual(waiting[1].end, null);
  assert.strictEqual(run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, gh('pending')).again, true);
  assert.strictEqual(runFile(dir, '12-csv').phases.length, 2, 'a second pending call continues the same ci entry');
  assert.strictEqual(run(dir, 'ci-watch', { pr: 5, callSeconds: 1 }, gh('pass')).result.status, 'passed');
  const phases = runFile(dir, '12-csv').phases;
  assert.deepStrictEqual(phases.map((p) => p.phase), ['RED', 'ci']);
  assert.deepStrictEqual(phases[0], waiting[0]);
  assert.ok(phases[1].end && Date.parse(phases[1].end) >= Date.parse(phases[1].start), JSON.stringify(phases[1]));
});

// T-2 / AC-2: merge-pr waiting for checks is timed as a `ci` entry too.
test('AC-2 merge-pr waiting for checks records a ci entry and keeps the earlier entries', () => {
  const { dir, wt, mergePr } = mergeRepo({ checks: [{ name: 'test', state: 'PENDING', bucket: 'pending', link: '', workflow: 'ci' }] });
  run(wt, 'phase', { phase: 'RED' });
  run(wt, 'phase', { phase: 'IDLE' });
  const out = mergePr();
  assert.strictEqual(out.result.step, 'checks', JSON.stringify(out));
  const phases = runFile(dir, '12-csv').phases;
  assert.deepStrictEqual(phases.map((p) => p.phase), ['RED', 'ci']);
  assert.ok(Date.parse(phases[0].end) <= Date.parse(phases[1].start), JSON.stringify(phases));
});

// T-2 / AC-2: answer-decision ends the open waiting entry.
test('AC-2 answer-decision closes the open waiting entry, not before its start', () => {
  const b = blockedSpec();
  runStateHook.record({ session_id: 'old-1', cwd: b.wt, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm ci' } });
  const open = b.runFileJson().phases.filter((p) => p.phase === 'waiting' && !p.end);
  assert.strictEqual(open.length, 1, JSON.stringify(b.runFileJson().phases));
  const r = b.answer({});
  assert.strictEqual(r.ok, true, r.error);
  const waiting = b.runFileJson().phases.filter((p) => p.phase === 'waiting');
  assert.strictEqual(waiting.length, 1);
  assert.strictEqual(waiting[0].kind, 'permission');
  assert.ok(waiting[0].end && Date.parse(waiting[0].end) >= Date.parse(waiting[0].start), JSON.stringify(waiting[0]));
  assert.ok(!b.runFileJson().phases.some((p) => !p.end && p.phase === 'waiting'));
});

// ---------- AC-26: spec writing is timed ----------
const analysisDir = (dir) => path.join(path.resolve(dir, execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir']).toString().trim()), 'tdd-flow', 'analysis');

test('AC-26 analysis-time stores a pending start, end appends the run to <slug>.json, an unknown id writes nothing, approve adds approvedAt', () => {
  const { dir, call } = approveRepo();
  const dirOf = analysisDir(dir);
  const started = call('analysis-time', { event: 'start' });
  assert.strictEqual(started.ok, true, started.error);
  const id = started.result.id;
  assert.ok(id);
  const pending = path.join(dirOf, 'pending', `${id}.json`);
  const { start } = JSON.parse(fs.readFileSync(pending, 'utf8'));
  assert.ok(start);
  const ended = call('analysis-time', { event: 'end', id, slug: 'b', mode: 'new', status: 'done', relayRun: 'abc' });
  assert.strictEqual(ended.ok, true, ended.error);
  assert.strictEqual(fs.existsSync(pending), false);
  const file = path.join(dirOf, 'b.json');
  const runs = JSON.parse(fs.readFileSync(file, 'utf8')).runs;
  assert.strictEqual(runs.length, 1);
  assert.deepStrictEqual([runs[0].mode, runs[0].start, runs[0].status], ['new', start, 'done']);
  assert.ok(runs[0].end);
  // An end without a pending file answers an error and writes nothing.
  const bad = call('analysis-time', { event: 'end', id: 'nope', slug: 'b', mode: 'recheck', status: 'done', relayRun: 'abc' });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).runs.length, 1);
  assert.strictEqual(fs.existsSync(path.join(dirOf, 'nope.json')), false);
  // approve writes approvedAt to the same file.
  assert.strictEqual(call('approve', { slug: 'b' }).ok, true);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(after.approvedAt);
  assert.strictEqual(after.runs.length, 1);
});

/** The `// analysis timing` block of analyze-requirements.js as a function of (cli, body, relayRun). */
function timedAnalysisFn() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'analyze-requirements.js'), 'utf8');
  const block = src.match(/\/\/ analysis timing\n[\s\S]*?\/\/ end analysis timing/)[0];
  return new Function('log', 'recheck', 'opt', `${block}\nreturn timedAnalysis;`)(() => {}, false, {});
}

test('AC-26 timedAnalysis sends start first and end last with relayRun and the body status, rethrows body errors and survives a failing analysis-time', async () => {
  const timed = timedAnalysisFn();
  const stub = (failTiming) => {
    const calls = [];
    const cli = async (cmd, input) => {
      calls.push({ cmd, input });
      if (failTiming && cmd === 'analysis-time') throw new Error('timing down');
      return { ok: true, result: { id: 'p1' } };
    };
    return { cli, calls };
  };
  const a = stub();
  assert.deepStrictEqual(await timed(a.cli, async () => ({ status: 'needs_clarification', slug: 's' }), 'rr'), { status: 'needs_clarification', slug: 's' });
  assert.deepStrictEqual(a.calls.map((c) => [c.cmd, c.input.event]), [['analysis-time', 'start'], ['analysis-time', 'end']]);
  assert.strictEqual(a.calls[1].input.id, 'p1');
  assert.strictEqual(a.calls[1].input.relayRun, 'rr');
  assert.strictEqual(a.calls[1].input.status, 'needs_clarification');
  const b = stub();
  const boom = new Error('body broke');
  await assert.rejects(timed(b.cli, async () => { throw boom; }, 'rr'), (e) => e === boom);
  assert.strictEqual(b.calls[b.calls.length - 1].input.status, 'failed');
  const c = stub(true);
  assert.deepStrictEqual(await timed(c.cli, async () => ({ status: 'done' }), 'rr'), { status: 'done' });
});

test('AC-26 a refused repeat at context makes analyze-requirements throw with repeatBlocked and sends no analysis-time and no run-failed', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'analyze-requirements.js'), 'utf8').replace(/^export const meta/m, 'const meta');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const sent = [];
  const agent = async (prompt) => {
    sent.push(prompt.match(/tdd-flow (\S+) <</)[1]);
    const out = { ok: false, repeatBlocked: true, shape: '', error: 'tdd-flow: analyze-requirements failed with these args' };
    return { ...out, shapeHash: hashOf(out.shape) };
  };
  await assert.rejects(new AsyncFunction('args', 'agent', 'phase', 'log', src)({ input: 'Export CSV' }, agent, () => {}, () => {}), (e) => e.repeatBlocked === true);
  assert.deepStrictEqual(sent, ['context']);
});

test('AC-26 analyze-requirements calls timedAnalysis( after cli(\'context\'', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'analyze-requirements.js'), 'utf8');
  const ctx = src.indexOf("cli('context'");
  assert.ok(ctx > 0);
  assert.ok(src.indexOf('timedAnalysis(', ctx) > ctx, 'timedAnalysis( must be called after cli(\'context\'');
});

// ---------- AC-37: analyze-requirements registers its project after the spec is written ----------
test('AC-37 registerProject calls project-register once, never rejects, logs one line per failure; the workflow awaits it once after the synthesize agent call', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'analyze-requirements.js'), 'utf8');
  const m = src.match(/\/\/ project registration\n[\s\S]*?\/\/ end project registration/);
  assert.ok(m, 'analyze-requirements.js needs a block between "// project registration" and "// end project registration"');
  const registerProject = new Function(`${m[0]}\nreturn registerProject;`)();
  const attempt = async (reply) => {
    const calls = [];
    const lines = [];
    const cli = async (cmd, input, ...rest) => {
      calls.push({ cmd, input, rest });
      if (reply instanceof Error) throw reply;
      return reply;
    };
    await registerProject(cli, (line) => lines.push(String(line)));
    return { calls, lines };
  };
  const ok = await attempt({ ok: true, result: { added: true } });
  assert.strictEqual(ok.calls.length, 1);
  assert.strictEqual(ok.calls[0].cmd, 'project-register');
  assert.deepStrictEqual(ok.calls[0].input, {});
  assert.deepStrictEqual(ok.lines, []);
  const bad = await attempt({ ok: false, error: 'not inside a git repository' });
  assert.strictEqual(bad.calls.length, 1);
  assert.strictEqual(bad.calls[0].cmd, 'project-register');
  assert.strictEqual(bad.lines.length, 1);
  assert.ok(bad.lines[0].includes('project-register') && bad.lines[0].includes('not inside a git repository'), bad.lines[0]);
  const thrown = await attempt(new Error('relay exploded'));
  assert.strictEqual(thrown.calls.length, 1);
  assert.strictEqual(thrown.lines.length, 1);
  assert.ok(thrown.lines[0].includes('project-register') && thrown.lines[0].includes('relay exploded'), thrown.lines[0]);

  const outside = src.replace(m[0], '');
  assert.strictEqual(outside.split('await registerProject(cli, log)').length - 1, 1);
  const at = src.indexOf('await registerProject(cli, log)', src.indexOf(m[0]) + m[0].length);
  const synth = src.indexOf("label: 'synthesize'");
  assert.ok(synth > 0);
  assert.ok(at > synth, 'registerProject must be awaited after the synthesize agent call');
  assert.ok(at < src.indexOf('return {', synth), 'registerProject must be awaited before the first return { after synthesize');
});

// ---------- AC-38: what took how long inside an analysis run ----------
test('AC-38 analysis-time end with an unreadable agent transcript still stores the run and does not throw', () => {
  const { dir } = approveRepo();
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-projects-'));
  const keyOf = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
  const wf = path.join(projects, keyOf(fs.realpathSync(dir)), 'sess1', 'subagents', 'workflows', 'wf_unreadable');
  const call = (cmd, input) => run(dir, cmd, input, { TDD_FLOW_CLAUDE_PROJECTS: projects });
  const s = call('analysis-time', { event: 'start' });
  fs.mkdirSync(wf, { recursive: true });
  const ts = '2026-01-01T10:00:00.000Z';
  fs.writeFileSync(path.join(wf, 'agent-c1.jsonl'), JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: 'context-UNR-1' } }) + '\n');
  fs.mkdirSync(path.join(wf, 'agent-s1.jsonl')); // a directory: reading it as a transcript fails
  fs.writeFileSync(path.join(wf, 'journal.jsonl'), [{ type: 'started', agentId: 'c1', label: 'context', phase: 'Context' }, { type: 'started', agentId: 's1', label: 'scope', phase: 'Draft' }].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const e = call('analysis-time', { event: 'end', id: s.result.id, slug: 'unr', mode: 'new', status: 'done', relayRun: 'UNR' });
  assert.strictEqual(e.ok, true, e.error);
  const runs = JSON.parse(fs.readFileSync(path.join(analysisDir(dir), 'unr.json'), 'utf8')).runs;
  assert.strictEqual(runs[runs.length - 1].status, 'done');
});

test('AC-38 analysis-time end stores the per phase and per agent breakdown from the workflow journal and transcripts, and degrades to a reason', () => {
  const { dir, call: _unused } = approveRepo();
  const dirOf = analysisDir(dir);
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-projects-'));
  const keyOf = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
  const mine = path.join(projects, keyOf(fs.realpathSync(dir)), 'sess1', 'subagents', 'workflows');
  const other = path.join(projects, keyOf(fs.realpathSync(dir)) + '-other', 'sess2', 'subagents', 'workflows');
  const jl = (lines) => lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  const asst = (id, ts, u) => ({ type: 'assistant', timestamp: ts, message: { id, usage: { input_tokens: u[0], output_tokens: u[1], cache_read_input_tokens: u[2], cache_creation_input_tokens: u[3] } } });
  const user = (ts, text) => ({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });
  const T = (s) => `2026-01-01T10:${s}.000Z`;
  const agent = (wf, id, label, phase, lines, meta) => {
    fs.mkdirSync(wf, { recursive: true });
    fs.writeFileSync(path.join(wf, `agent-${id}.jsonl`), jl(lines));
    if (meta) fs.writeFileSync(path.join(wf, `agent-${id}.meta.json`), JSON.stringify({ model: meta }));
    return { type: 'started', agentId: id, label, phase };
  };
  const folder = (root, name, relay, { cut = false, huge = false } = {}) => {
    const wf = path.join(root, name);
    const k = huge ? 1e6 : 1;
    const started = [
      agent(wf, 'c1', 'context', 'Context', [user(T('00:00'), `SECRET-PROMPT context-${relay}-1`), asst('m1', T('00:02'), [10 * k, 2, 100, 1]), asst('m1', T('00:05'), [10 * k, 5, 100, 1]), asst('m2', T('00:10'), [1, 1, 0, 0])], 'haiku'),
      agent(wf, 's1', 'scope', 'Draft', [user(T('00:20'), 'SECRET-PROMPT'), asst('a', T('00:50'), [500, 500, 0, 0])], 'sonnet'),
      agent(wf, 'r1', 'risk', 'Draft', [user(T('00:30'), 'x'), asst('b', T('01:00'), [100, 100, 0, 0])], 'opus'),
      agent(wf, 'y1', 'synthesize', 'Synthesize', [user(T('01:10'), 'x'), asst('d', T('01:20'), [3, 3, 0, 0])]),
      { type: 'started', agentId: 'ghost', label: 'ghost', phase: 'Draft' },
    ];
    fs.writeFileSync(path.join(wf, 'journal.jsonl'), jl([{ type: 'launched' }, 'not json at all', ...started, { type: 'result', agentId: 'c1' }]) + (cut ? '{"type":"res' : ''));
    return wf;
  };
  const past = new Date(Date.now() - 3600e3);
  const future = new Date(Date.now() + 60e3);
  const wfOld = folder(mine, 'wf_old', 'RR', { huge: true });
  fs.utimesSync(wfOld, past, past);
  const wfOther = folder(other, 'wf_other', 'RR', { huge: true });
  fs.utimesSync(wfOther, future, future);
  const env = { TDD_FLOW_CLAUDE_PROJECTS: projects };
  const call = (cmd, input) => run(dir, cmd, input, env);
  const end = (relayRun, extra = {}) => {
    const s = call('analysis-time', { event: 'start' });
    const e = call('analysis-time', { event: 'end', id: s.result.id, slug: 'b', mode: 'new', status: 'done', ...(relayRun ? { relayRun } : {}), ...extra });
    assert.strictEqual(e.ok, true, e.error);
    const runs = JSON.parse(fs.readFileSync(path.join(dirOf, 'b.json'), 'utf8')).runs;
    return runs[runs.length - 1];
  };
  folder(mine, 'wf_a', 'RR');
  const r = end('RR');
  assert.deepStrictEqual(r.breakdown.agents, [
    { label: 'context', phase: 'Context', model: 'haiku', ms: 10000, tokens: 118 },
    { label: 'scope', phase: 'Draft', model: 'sonnet', ms: 30000, tokens: 1000 },
    { label: 'risk', phase: 'Draft', model: 'opus', ms: 30000, tokens: 200 },
    { label: 'synthesize', phase: 'Synthesize', model: '', ms: 10000, tokens: 6 },
  ]);
  assert.deepStrictEqual(r.breakdown.phases, [
    { phase: 'Context', start: T('00:00'), end: T('00:10'), wallMs: 10000, claudeMs: 10000, agents: 1, tokens: 118 },
    { phase: 'Draft', start: T('00:20'), end: T('01:00'), wallMs: 40000, claudeMs: 60000, agents: 2, tokens: 1200 },
    { phase: 'Synthesize', start: T('01:10'), end: T('01:20'), wallMs: 10000, claudeMs: 10000, agents: 1, tokens: 6 },
  ]);
  assert.deepStrictEqual([r.claudeMs, r.tokens], [80000, 1324]);
  assert.ok(!JSON.stringify(r).includes('SECRET-PROMPT'));
  // A cut-off last journal line still gives the breakdown.
  folder(mine, 'wf_cut', 'CUT', { cut: true });
  assert.strictEqual(end('CUT').breakdown.agents.length, 4);
  // No folder with the relayRun, and no relayRun at all.
  const none = end('NOPE');
  assert.deepStrictEqual([none.breakdown, none.breakdownReason, none.status], [null, 'workflow journal not found', 'done']);
  const norelay = end(null);
  assert.deepStrictEqual([norelay.breakdown, norelay.breakdownReason], [null, 'no relayRun']);
  // The token counting lives in one module that both bin/tdd-flow and transcript.cjs require.
  const root = path.join(__dirname, '..');
  const transcript = path.join(root, 'skills', 'review-run', 'scripts', 'transcript.cjs');
  const holders = execFileSync('git', ['-C', root, 'grep', '-l', 'cache_read_input_tokens', '--', '.', ':!tests']).toString().trim().split('\n');
  assert.strictEqual(holders.length, 1, holders.join(','));
  assert.ok(!['bin/tdd-flow', 'skills/review-run/scripts/transcript.cjs'].includes(holders[0]), holders[0]);
  // transcript.cjs cost prints the same line as before.
  const sess = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cost-')), 'session.jsonl');
  fs.writeFileSync(sess, jl([asst('m', T('00:00'), [10, 5, 100, 1])]));
  const cost = execFileSync(process.execPath, [transcript, 'cost', sess]).toString().trim();
  assert.strictEqual(cost, '1 requests in 1 transcript(s), 0.0 M tokens: 86% rereading cached context, 1% writing the cache, 9% fresh input, 4% output; 0 request(s) after a pause of over an hour');
});

const { projectId: projectIdOf } = require('../bin/console.cjs');

test('AC-28 project-register writes one realpath main-checkout entry per repo to TDD_FLOW_HOME/projects.json, answers id and added, keeps concurrent entries, and refuses non-repos and unreadable files', async () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'nested', 'home');
  const env = { TDD_FLOW_HOME: home };
  const a = repo();
  const wt = path.join(a.dir, '.claude', 'worktrees', 'feat');
  a.g('worktree', 'add', '-q', '-b', 'feature/x', wt);
  const sub = path.join(a.dir, 'sub', 'dir');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(home, 'projects.json');
  const main = fs.realpathSync(a.dir);
  const r1 = run(a.dir, 'project-register', {}, env).result;
  assert.deepStrictEqual(r1, { path: main, name: path.basename(main), id: projectIdOf(main), added: true });
  const r2 = run(wt, 'project-register', {}, env).result;
  const r3 = run(sub, 'project-register', {}, env).result;
  assert.deepStrictEqual([r2.added, r3.added, r2.path, r3.path, r2.id], [false, false, main, main, r1.id]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { projects: [{ path: main, name: path.basename(main) }] });
  const b = repo();
  const mainB = fs.realpathSync(b.dir);
  assert.strictEqual(run(b.dir, 'project-register', {}, env).result.added, true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).projects.map((p) => p.path), [main, mainB]);
  // Concurrent registrations keep both entries.
  const home2 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const c = repo(); const d = repo();
  const spawnReg = (dir) => new Promise((res) => { const p = require('child_process').spawn(process.execPath, [CLI, 'project-register'], { cwd: dir, env: { ...process.env, TDD_FLOW_HOME: home2 } }); p.stdin.end('{}'); p.on('close', res); });
  await Promise.all([spawnReg(c.dir), spawnReg(d.dir)]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home2, 'projects.json'), 'utf8')).projects.map((p) => p.path).sort(), [fs.realpathSync(c.dir), fs.realpathSync(d.dir)].sort());
  assert.ok(!fs.existsSync(path.join(a.dir, 'projects.json')) && !fs.existsSync(path.join(a.dir, '.tdd-flow', 'projects.json')));
  // Outside a git repo: an error, no file.
  const home3 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  assert.strictEqual(run(plain, 'project-register', {}, { TDD_FLOW_HOME: home3 }).error, 'not inside a git repository');
  assert.ok(!fs.existsSync(path.join(home3, 'projects.json')));
  // Unreadable projects.json: an error naming the file, the file stays.
  fs.writeFileSync(file, '{not json');
  const bad = run(a.dir, 'project-register', {}, env);
  assert.ok(bad.error && bad.error.includes('projects.json'), JSON.stringify(bad));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{not json');
});

test('AC-29 console --add and --remove edit the registry, print one line, start no server and reject bad arguments', () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const env = { ...process.env, TDD_FLOW_HOME: home };
  const cons = (cwd, ...args) => spawnSync(process.execPath, [CLI, 'console', ...args], { cwd, input: '', encoding: 'utf8', env, timeout: 15000 });
  const a = repo();
  const wt = path.join(a.dir, '.claude', 'worktrees', 'feat');
  a.g('worktree', 'add', '-q', '-b', 'feature/x', wt);
  const sub = path.join(a.dir, 'sub');
  fs.mkdirSync(sub);
  const main = fs.realpathSync(a.dir);
  const name = path.basename(main);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const list = () => JSON.parse(fs.readFileSync(path.join(home, 'projects.json'), 'utf8')).projects;
  let r = cons(outside, '--add', a.dir);
  assert.deepStrictEqual([r.status, r.stdout], [0, `registered ${name} ${main}\n`], r.stderr);
  r = cons(outside, '--add', wt);
  assert.deepStrictEqual([r.status, r.stdout], [0, `already registered ${name} ${main}\n`]);
  r = cons(outside, '--add', sub);
  assert.strictEqual(r.stdout, `already registered ${name} ${main}\n`);
  assert.deepStrictEqual(list(), [{ path: main, name }]);
  for (const bad of [path.join(outside, 'missing'), outside]) {
    r = cons(a.dir, '--add', bad);
    assert.notStrictEqual(r.status, 0);
    assert.strictEqual((r.stdout + r.stderr).trim().split('\n').length, 1, r.stdout + r.stderr);
  }
  for (const args of [['--add', a.dir, '--remove', a.dir], ['--add'], ['--remove']]) {
    r = cons(a.dir, ...args);
    assert.notStrictEqual(r.status, 0, args.join(' '));
    assert.strictEqual((r.stdout + r.stderr).trim().split('\n').length, 1);
  }
  assert.strictEqual(list().length, 1);
  r = cons(outside, '--remove', wt);
  assert.deepStrictEqual([r.status, r.stdout], [0, `removed ${name} ${main}\n`]);
  assert.deepStrictEqual(list(), []);
  // A path gone from disk is removed by its stored path.
  const gone = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gone-'));
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ projects: [{ path: gone, name: path.basename(gone) }] }));
  fs.rmSync(gone, { recursive: true });
  r = cons(outside, '--remove', gone);
  assert.deepStrictEqual([r.status, r.stdout], [0, `removed ${path.basename(gone)} ${gone}\n`]);
  r = cons(outside, '--remove', path.join(outside, 'unknown'));
  assert.notStrictEqual(r.status, 0);
  assert.ok((r.stdout + r.stderr).includes(`not registered: ${path.join(outside, 'unknown')}`));
  assert.ok(!fs.existsSync(path.join(home, 'console.json')));
});

/** Fake `gh`: `pr checks <n>` answers the JSON given for n, anything else `[]`. */
function checksGh(byPr) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gh-')), 'gh');
  const cases = Object.entries(byPr).map(([n, c]) => `  ${n}) echo '${JSON.stringify(c)}';;`).join('\n');
  fs.writeFileSync(f, `#!/bin/sh\nif [ "$1" = pr ] && [ "$2" = checks ]; then\ncase "$3" in\n${cases}\n  *) echo "no checks reported" >&2; exit 1;;\nesac\nelse echo '[]'; fi\n`, { mode: 0o755 });
  return { TDD_FLOW_GH_BIN: f };
}

test('AC-35 reviewSections lists the ## sections in file order, leaves text before the first heading out, [] without a heading', () => {
  const { reviewSections } = require(CLI);
  assert.strictEqual(typeof reviewSections, 'function');
  assert.deepStrictEqual(reviewSections('intro text\n\n## T-1 round 1\nfound a\nmore\n\n## T-2 round 1\nfound b\n'),
    [{ heading: 'T-1 round 1', text: 'found a\nmore' }, { heading: 'T-2 round 1', text: 'found b' }]);
  assert.deepStrictEqual(reviewSections('just text\n# Title\nno section\n'), []);
  assert.deepStrictEqual(reviewSections(''), []);
});

test('AC-35 console-read answers paths, checks, spec, timing and an unknown-view error, the same from the main checkout, a worktree and a subdirectory, and writes no file', () => {
  const { dir, write, read } = trackedRepo();
  const wt = fs.realpathSync(run(dir, 'worktree', { slug: '12-csv' }).result.path);
  const main = fs.realpathSync(dir);
  const sub = path.join(dir, 'sub', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const common = path.join(main, '.git');
  write('.tdd-flow/features/12-csv/review.md', 'preface\n\n## T-1 round 1\nfound a\n\n## T-2 round 1\nfound b\n');
  fs.mkdirSync(path.join(common, 'tdd-flow', 'runs'), { recursive: true });
  fs.mkdirSync(path.join(common, 'tdd-flow', 'analysis'), { recursive: true });
  fs.writeFileSync(path.join(common, 'tdd-flow', 'runs', '12-csv.json'), JSON.stringify({ slug: '12-csv', phases: [{ phase: 'RED', start: 1000, end: 2000 }] }));
  fs.writeFileSync(path.join(common, 'tdd-flow', 'analysis', '12-csv.json'), JSON.stringify({ runs: [{ mode: 'new', status: 'done', start: 1, end: 2 }] }));
  const env = checksGh({ 5: [{ name: 'a', state: 'SUCCESS', bucket: 'pass', workflow: 'CI' }], 6: [{ name: 'b', state: 'FAILURE', bucket: 'fail', workflow: 'CI' }] });
  const filesBefore = () => execFileSync('find', [common, path.join(main, '.tdd-flow'), '-type', 'f', '-newer', path.join(main, '.gitignore')], { encoding: 'utf8' }).split('\n').sort().join('\n');
  const before = filesBefore();
  const cwds = [dir, wt, sub];
  const answer = (input) => {
    const all = cwds.map((c) => run(c, 'console-read', input, env));
    all.forEach((a) => assert.deepStrictEqual(a, all[0], `same answer from every cwd for ${JSON.stringify(input)}`));
    return all[0];
  };
  const paths = answer({ view: 'paths' });
  assert.strictEqual(paths.ok, true, paths.error);
  assert.deepStrictEqual(paths.result, { main, commonDir: fs.realpathSync(common) });
  const checks = answer({ view: 'checks', prs: [5, 6] });
  assert.deepStrictEqual(checks.result, { 5: 'pass', 6: 'fail' });
  const spec = answer({ view: 'spec', slug: '12-csv' });
  assert.strictEqual(spec.ok, true, spec.error);
  assert.deepStrictEqual(spec.result.findings, [{ heading: 'T-1 round 1', text: 'found a' }, { heading: 'T-2 round 1', text: 'found b' }]);
  assert.deepStrictEqual(spec.result.tasks.map((t) => [t.id, t.done]), [['T-1', false], ['T-2', false], ['T-20', false]]);
  const timing = answer({ view: 'timing' });
  assert.strictEqual(timing.ok, true, timing.error);
  assert.deepStrictEqual(timing.result.runs['12-csv'].phases, [{ phase: 'RED', start: 1000, end: 2000 }]);
  assert.strictEqual(timing.result.analysis['12-csv'].runs.length, 1);
  const nope = answer({ view: 'nope' });
  assert.strictEqual(nope.ok, false);
  assert.match(nope.error, /nope/);
  // Must not: a write.
  assert.strictEqual(filesBefore(), before);
  assert.ok(read('.tdd-flow/features/12-csv/review.md'));
});

test('AC-40 console-read spec answers analysis {runs, approvedAt} from the slug analysis file, {runs: []} without one', () => {
  const { dir, write } = trackedRepo();
  write('.tdd-flow/features/13-x/spec.md', SPEC.replace('12-csv', '13-x'));
  const adir = path.join(fs.realpathSync(dir), '.git', 'tdd-flow', 'analysis');
  fs.mkdirSync(adir, { recursive: true });
  const file = {
    runs: [
      { mode: 'new', status: 'done', start: 1000, end: 9000, claudeMs: 5000, tokens: 1234, breakdown: { phases: [{ label: 'context', phase: 'context', model: 'm', ms: 10, tokens: 5 }], agents: [] } },
      { mode: 'recheck', status: 'done', start: 10000, end: 11000, breakdown: null, breakdownReason: 'no workflow folder' },
    ],
    approvedAt: 12000,
  };
  fs.writeFileSync(path.join(adir, '12-csv.json'), JSON.stringify(file));
  const a = run(dir, 'console-read', { view: 'spec', slug: '12-csv' });
  assert.strictEqual(a.ok, true, a.error);
  assert.deepStrictEqual(a.result.analysis, file);
  const b = run(dir, 'console-read', { view: 'spec', slug: '13-x' });
  assert.strictEqual(b.ok, true, b.error);
  assert.deepStrictEqual(b.result.analysis, { runs: [] });
});

/** Starts `tdd-flow console --no-open` in cwd; resolves {child, line, url, port, token} after the first stdout line. */
function startConsole(cwd, home, extra = []) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'console', '--no-open', ...extra], { cwd, env: { ...process.env, TDD_FLOW_HOME: home } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('no URL line: ' + out + err)); }, 8000);
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      out += d;
      if (!out.includes('\n')) return;
      clearTimeout(timer);
      const line = out.split('\n')[0];
      const m = /^http:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{32,})$/.exec(line);
      if (!m) { child.kill('SIGKILL'); return reject(new Error('bad first line: ' + out + err)); }
      resolve({ child, line, port: Number(m[1]), token: m[2], err: () => err, out: () => out });
    });
    child.on('close', (code) => { clearTimeout(timer); reject(new Error('console exited early ' + code + ': ' + out + err)); });
  });
}
const stopConsole = (c) => new Promise((res) => { c.child.removeAllListeners('close'); c.child.on('close', (code, sig) => res([code, sig])); c.child.kill('SIGINT'); });

test('AC-5 console --no-open prints one http://127.0.0.1:<port>/?token=<hex32+> line from any cwd, a new token per start, listens on loopback only, exits 0 on SIGINT, and is listed in the unknown command error', async () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const a = repo();
  const wt = path.join(a.dir, '.claude', 'worktrees', 'feat');
  a.g('worktree', 'add', '-q', '-b', 'feature/x', wt);
  const sub = path.join(a.dir, 'sub');
  fs.mkdirSync(sub);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const tokens = new Set();
  for (const cwd of [a.dir, wt, sub, outside]) {
    const c = await startConsole(cwd, home);
    tokens.add(c.token);
    assert.strictEqual(c.out().trim().split('\n').length, 1, c.out());
    assert.ok(!c.out().includes('"ok"'), 'no JSON envelope');
    // Listens on loopback: the port answers on 127.0.0.1.
    const sock = await new Promise((res) => { const s = require('net').connect(c.port, '127.0.0.1'); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });
    assert.ok(sock, 'port answers on 127.0.0.1');
    const lsof = spawnSync('lsof', ['-nP', '-a', '-p', String(c.child.pid), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' });
    if (lsof.status === 0) { assert.match(lsof.stdout, /127\.0\.0\.1:\d+ \(LISTEN\)/); assert.ok(!/\*:\d+|\[::\]|0\.0\.0\.0/.test(lsof.stdout), lsof.stdout); }
    assert.ok(!c.err().includes(c.token), 'token not logged');
    const [code] = await stopConsole(c);
    assert.strictEqual(code, 0);
  }
  assert.strictEqual(tokens.size, 4, 'token differs between starts');
  const bad = spawnSync(process.execPath, [CLI, 'nope-command'], { cwd: outside, input: '{}', encoding: 'utf8' });
  assert.ok((bad.stdout + bad.stderr).includes('console'), bad.stdout + bad.stderr);
});

test('AC-6 console refuses requests without or with a wrong token, a foreign Host or a foreign Origin with 403, serves / with the right token, and sets the security headers on every response', async () => {
  const http = require('http');
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await startConsole(outside, home);
  const req = (p, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: c.port, path: p, method, headers: { Host: `127.0.0.1:${c.port}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end();
  });
  try {
    const refused = [
      await req('/'), await req('/?token='), await req('/?token=wrong'), await req('/console.js'), await req('/api/projects'),
      await req('/api/events'), await req('/api/x', { method: 'POST', headers: { 'X-Console-Token': c.token, Origin: 'http://evil.test' } }),
      await req('/api/x', { method: 'POST' }),
      await req(`/?token=${c.token}`, { headers: { Host: 'evil.test' } }),
      await req(`/?token=${c.token}`, { headers: { Host: `127.0.0.1:${c.port + 1}` } }),
    ];
    const bodies = new Set(refused.map((r) => r.body));
    for (const r of refused) { assert.strictEqual(r.status, 403, r.body); assert.ok(!r.body.includes(c.token)); }
    assert.strictEqual(bodies.size, 1, 'fixed body');
    const okQuery = await req(`/?token=${c.token}`);
    assert.strictEqual(okQuery.status, 200);
    assert.match(okQuery.headers['content-type'], /^text\/html/);
    const okHeader = await req('/', { headers: { 'X-Console-Token': c.token, Host: `localhost:${c.port}` } });
    assert.strictEqual(okHeader.status, 200);
    for (const r of [...refused, okQuery, okHeader]) {
      assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
      assert.strictEqual(r.headers['cache-control'], 'no-store');
      assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
      assert.match(r.headers['content-security-policy'], /default-src 'self'/);
      assert.ok(!r.headers['set-cookie']);
      assert.ok(!Object.keys(r.headers).some((h) => h.startsWith('access-control-')));
    }
  } finally {
    await stopConsole(c);
  }
});

test('AC-5 R1-1 console on a taken port prints one error line and exits non-zero, with no Node stack trace', async () => {
  const net = require('net');
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const blocker = net.createServer();
  await new Promise((res) => blocker.listen(0, '127.0.0.1', res));
  try {
    const r = spawnSync(process.execPath, [CLI, 'console', '--no-open', '--port', String(blocker.address().port)], { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, TDD_FLOW_HOME: home }, timeout: 15000 });
    assert.notStrictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.status !== null && r.status > 0, 'exits by itself with a code');
    const text = r.stdout + r.stderr;
    assert.ok(!/\n\s+at /.test(text) && !text.includes('node:internal'), 'no stack trace: ' + text);
    assert.strictEqual(text.trim().split('\n').length, 1, text);
    assert.ok(!r.stdout.includes('http://'), 'no URL printed');
  } finally { blocker.close(); }
});

test('AC-5 R1-2 console rejects an unknown flag with one error line and non-zero exit before starting a server', () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const r = spawnSync(process.execPath, [CLI, 'console', '--no-open', '--bogus'], { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, TDD_FLOW_HOME: home }, timeout: 4000 });
  assert.ok(r.status !== null && r.status > 0, 'exits by itself with a non-zero code, got ' + r.status + ' ' + r.signal);
  assert.ok(!r.stdout.includes('http://'), 'no server URL: ' + r.stdout);
  assert.strictEqual((r.stdout + r.stderr).trim().split('\n').length, 1, r.stdout + r.stderr);
});

test('AC-7 console serves only the whitelisted static files, with the token rewritten into the HTML asset URLs and the font URLs of console.css, 403 without the token and 404 for any other path', async () => {
  const http = require('http');
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const c = await startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home);
  const dir = path.join(__dirname, '..', 'console');
  const req = (p) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: c.port, path: p, method: 'GET', headers: { Host: `127.0.0.1:${c.port}` } }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('latin1') }));
    });
    r.on('error', reject);
    r.end();
  });
  try {
    const t = `token=${c.token}`;
    const page = await req(`/?${t}`);
    assert.strictEqual(page.status, 200);
    const assets = [...page.body.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]).sort();
    for (const a of ['console.js', 'console.css']) assert.ok(page.body.includes(`/${a}?${t}`), `index.html carries ${a} with the token`);
    for (const a of assets) {
      assert.ok(a.endsWith(`?${t}`), 'asset URL carries the token: ' + a);
      assert.strictEqual((await req(a.split('?')[0])).status, 403, 'no token: ' + a);
    }
    const types = { 'console.js': /^text\/javascript/, 'console.css': /^text\/css/, 'render.js': /^text\/javascript/ };
    for (const [name, re] of Object.entries(types)) {
      const r = await req(`/${name}?${t}`);
      assert.strictEqual(r.status, 200, name);
      assert.match(r.headers['content-type'], re, name);
      assert.strictEqual((await req(`/${name}`)).status, 403, name + ' without token');
      assert.strictEqual((await req(`/${name}?token=wrong`)).status, 403, name + ' wrong token');
    }
    const css = await req(`/console.css?${t}`);
    const fonts = ['IBMPlexSans-Regular', 'IBMPlexSans-Medium', 'IBMPlexSans-SemiBold', 'IBMPlexMono-Medium'];
    for (const f of fonts) {
      assert.ok(css.body.includes(`url(/fonts/${f}.woff2?${t})`), 'font url rewritten: ' + f);
      const r = await req(`/fonts/${f}.woff2?${t}`);
      assert.strictEqual(r.status, 200, f);
      assert.match(r.headers['content-type'], /^font\/woff2/);
      assert.strictEqual(r.body, fs.readFileSync(path.join(dir, 'fonts', `${f}.woff2`)).toString('latin1'));
      assert.strictEqual((await req(`/fonts/${f}.woff2`)).status, 403);
    }
    assert.ok(!/url\(fonts\//.test(css.body), 'no relative font url left');
    for (const p of ['/console/../bin/tdd-flow', '/%2e%2e/bin/tdd-flow', '/package.json', '/fonts/OFL.txt', '/fonts/other.woff2', '/fonts/../render.js']) {
      assert.strictEqual((await req(`${p}${p.includes('?') ? '&' : '?'}${t}`)).status, 404, p);
    }
    // Must not: the files on disk carry no token.
    for (const f of ['index.html', 'console.css']) assert.ok(!/token/i.test(fs.readFileSync(path.join(dir, f), 'utf8')), f + ' on disk has no token');
  } finally {
    await stopConsole(c);
  }
});

test('AC-8 console.json records the one running console (0600, {pid, port, token, startedAt}), a second start prints its URL and starts no server, a stale file is replaced, SIGINT removes it', async () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');
  const file = path.join(home, 'console.json');
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c1 = await startConsole(other, home);
  let c3;
  try {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(Object.keys(rec).sort(), ['pid', 'port', 'startedAt', 'token']);
    assert.deepStrictEqual([rec.pid, rec.port, rec.token], [c1.child.pid, c1.port, c1.token]);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    // Second start, with and without --port, from another cwd: same URL, exit 0, no server.
    const cwd2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
    for (const extra of [[], ['--port', '0']]) {
      const r = spawnSync(process.execPath, [CLI, 'console', '--no-open', ...extra], { cwd: cwd2, encoding: 'utf8', env: { ...process.env, TDD_FLOW_HOME: home }, timeout: 8000 });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.strictEqual(r.stdout.trim(), c1.line);
    }
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pid, c1.child.pid, 'file still names the first console');
    // kill -9 leaves a stale file; the next start replaces it.
    c1.child.removeAllListeners('close');
    await new Promise((res) => { c1.child.on('close', res); c1.child.kill('SIGKILL'); });
    assert.ok(fs.existsSync(file), 'stale file remains after kill -9');
    c3 = await startConsole(cwd2, home);
    const rec3 = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual([rec3.pid, rec3.port, rec3.token], [c3.child.pid, c3.port, c3.token]);
    const [code] = await stopConsole(c3);
    c3 = null;
    assert.strictEqual(code, 0);
    assert.ok(!fs.existsSync(file), 'removed on SIGINT');
  } finally {
    if (c3) await stopConsole(c3);
    try { c1.child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

// ---- Overview API (AC-9, AC-10, AC-27, AC-30) ----

/** Runs fn with extra process.env entries (a console child inherits them), then restores the environment. */
async function withEnvVars(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(vars)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function consoleGet(c, p) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: c.port, path: p, method: 'GET', headers: { Host: `127.0.0.1:${c.port}`, 'X-Console-Token': c.token } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(body); } catch { /* not json */ } resolve({ status: res.statusCode, body, json }); });
    });
    r.on('error', reject);
    r.end();
  });
}
/** A repo for the overview: queue a -> b (wave 1, 2), c with a feature PR and a done run, d a draft with a spec PR. */
function overviewRepo() {
  const r = queueRepo({ a: { depends: 'none' }, b: { depends: 'a' }, c: { depends: 'none' }, d: { depends: 'none', status: 'draft' } });
  assert.strictEqual(run(r.dir, 'worktree', { slug: 'c' }).ok, true);
  assert.strictEqual(run(r.dir, 'run-report', { slug: 'c', status: 'done', prUrl: 'https://github.com/o/r/pull/9' }).ok, true);
  return { ...r, main: fs.realpathSync(r.dir) };
}
/**
 * Logging `gh`: appends `<cwd>|<args>` to log. Per repo (by directory name): {fail} exits 1 with "gh: offline", else
 * `pr list` prints the open feature PR 9 of c and the spec PR 12 of d, `pr checks <n>` prints the bucket given in checks.
 */
function overviewGh(log, repos) {
  const cases = repos.map(({ main, fail, checks }) => {
    const prs = [{ number: 9, state: 'OPEN', url: 'https://example.test/pr/9', headRefName: 'feature/c' }, { number: 12, state: 'OPEN', url: 'https://example.test/pr/12', headRefName: 'spec/d' }];
    const body = fail ? 'echo "gh: offline" >&2; exit 1'
      : `case "$1 $2" in\n"pr list") echo '${JSON.stringify(prs)}';;\n"pr checks") case "$3" in\n9) echo '[{"name":"ci","state":"X","bucket":"${checks[9]}","workflow":"CI"}]';;\n12) echo '[{"name":"ci","state":"X","bucket":"${checks[12]}","workflow":"CI"}]';;\n*) echo "no checks reported" >&2; exit 1;;\nesac;;\n*) echo '[]';;\nesac`;
    return `${path.basename(main)}) ${body};;`;
  }).join('\n');
  return fakeBin('gh', `echo "$(pwd -P)|$*" >> '${log}'\ncase "$(basename "$(pwd -P)")" in\n${cases}\n*) echo "gh: unknown repo" >&2; exit 1;;\nesac`);
}
/** Node stub for TDD_FLOW_CONSOLE_CLI: logs {cwd, cmd, input} as JSON lines, fails for the cwd names in failFor, else runs the real CLI. */
function loggingCli(log, failFor = []) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-stub-')), 'cli.cjs');
  fs.writeFileSync(f, `const fs = require('fs'); const { spawnSync } = require('child_process');
const input = fs.readFileSync(0, 'utf8'); const cwd = fs.realpathSync(process.cwd());
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd, cmd: process.argv[2], input: input ? JSON.parse(input) : null }) + '\\n');
if (${JSON.stringify(failFor)}.includes(require('path').basename(cwd)) && process.argv[2] === 'status') { process.stderr.write('status exploded\\n'); process.stdout.write(JSON.stringify({ ok: false, error: 'status exploded\\nsecond line' }) + '\\n'); process.exit(1); }
const r = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { input, encoding: 'utf8' });
process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status);
`);
  return f;
}
const readLog = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
const writeRegistry = (home, entries) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ projects: entries.map((p) => ({ path: p, name: path.basename(p) })) })); };
const tmpHome = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-home-')), 'h');

/** What the CLI answers in a project, put together the way the console must. */
function expectedProject(p, env) {
  const { overviewRows } = require('../bin/console.cjs');
  const statusRows = run(p.main, 'status', {}, env).result.rows;
  const pip = run(p.main, 'pipeline', {}, env);
  const raw = pip.ok && pip.result.openPrs.length ? run(p.main, 'console-read', { view: 'checks', prs: pip.result.openPrs.map((x) => x.prNumber) }, env).result : {};
  const checks = pip.ok ? Object.fromEntries(pip.result.openPrs.map((x) => [x.slug, raw[x.prNumber]])) : {};
  return { statusRows, pip, rows: overviewRows(statusRows, pip.ok ? pip.result : null, checks) };
}

test('AC-9 GET /api/overview answers projects, waiting, jobs and registryError from the spawned reads of every project, refreshes pipeline and checks once per knob interval per project, and keeps an unreadable registry from emptying the list', async () => {
  const { overviewAll } = require('../bin/console.cjs');
  const A = overviewRepo();
  const B = overviewRepo();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-')), 'gh.log');
  const env = { TDD_FLOW_GH_BIN: overviewGh(log, [{ main: A.main, checks: { 9: 'pass', 12: 'pass' } }, { main: B.main, checks: { 9: 'pass', 12: 'fail' } }]), ...fakeClaude([]) };
  const ghCalls = (main) => readLog(log).filter((l) => l.startsWith(`${main}|pr list`)).length;
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const expA = expectedProject(A, env);
  const expB = expectedProject(B, env);
  fs.writeFileSync(log, '');
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000' }, () => startConsole(outside, home));
  try {
    const r1 = await consoleGet(c, '/api/overview');
    assert.strictEqual(r1.status, 200, r1.body);
    const body = r1.json;
    const byPath = (m) => body.projects.find((p) => p.path === m);
    const pA = byPath(A.main);
    const pB = byPath(B.main);
    assert.ok(pA && pB, r1.body);
    assert.deepStrictEqual(body.projects.map((p) => p.path), [A.main, B.main]);
    for (const [p, main, exp] of [[pA, A.main, expA], [pB, B.main, expB]]) {
      assert.strictEqual(p.id, projectIdOf(main));
      assert.strictEqual(p.name, path.basename(main));
      assert.strictEqual(p.available, true);
      assert.strictEqual(p.reason, '');
      assert.deepStrictEqual(p.rows, exp.rows.map((row) => ({ ...row, project: p.id, projectName: p.name })));
      assert.strictEqual(p.pipelineError, '');
      assert.deepStrictEqual(p.queue.map((q) => q.slug), exp.pip.result.queue.map((q) => q.slug));
      assert.ok(p.queue.length >= 2);
      p.queue.forEach((q, k) => {
        const e = exp.pip.result.queue[k];
        assert.deepStrictEqual([q.slug, q.title, q.wave, q.why, q.project], [e.slug, e.title, e.wave, e.why, p.id]);
      });
    }
    assert.notDeepStrictEqual(pA.rows.map((r) => r.ci), pB.rows.map((r) => r.ci), 'the two projects have different CI');
    assert.deepStrictEqual(body.waiting, overviewAll(body.projects.map(({ id, name, path: pth, available, reason, rows, queue, pipelineError }) => ({ id, name, path: pth, available, reason, rows: rows.map(({ project, projectName, ...row }) => row), queue: queue.map(({ project, ...q }) => q), pipelineError }))).waiting);
    assert.deepStrictEqual(body.jobs, []);
    assert.strictEqual(body.registryError, '');
    // Within the interval, per project: one gh read each.
    await sleep(100);
    assert.strictEqual((await consoleGet(c, '/api/overview')).status, 200);
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [1, 1]);
    // Must not: status writes the pane heartbeat.
    for (const m of [A.main, B.main]) assert.ok(!fs.existsSync(path.join(m, '.git', 'tdd-flow', 'pane.json')) && !fs.existsSync(path.join(m, '.tdd-flow', 'pane.json')));
    // An unreadable registry: the last good list stays, the first error line is shown.
    fs.writeFileSync(path.join(home, 'projects.json'), '{not json');
    const bad = (await consoleGet(c, '/api/overview')).json;
    assert.ok(bad.registryError.length > 0 && !bad.registryError.includes('\n'), JSON.stringify(bad.registryError));
    assert.deepStrictEqual(bad.projects.map((p) => p.path), [A.main, B.main]);
  } finally {
    await stopConsole(c);
  }
  // A short knob: a read after the interval runs gh again in each project.
  fs.writeFileSync(log, '');
  const home2 = tmpHome();
  writeRegistry(home2, [A.main, B.main]);
  const c2 = await withEnvVars({ ...env, TDD_FLOW_HOME: home2, TDD_FLOW_CONSOLE_GH_REFRESH_MS: '200' }, () => startConsole(outside, home2));
  try {
    assert.strictEqual((await consoleGet(c2, '/api/overview')).status, 200);
    await sleep(300);
    assert.strictEqual((await consoleGet(c2, '/api/overview')).status, 200);
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [2, 2]);
  } finally {
    await stopConsole(c2);
  }
});

test('AC-10 GET /api/overview answers 200 when gh fails in one project: its status rows stay with ci unknown, queue [] and the error line, the other project is unaffected', async () => {
  const A = overviewRepo();
  const B = overviewRepo();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-')), 'gh.log');
  const env = { TDD_FLOW_GH_BIN: overviewGh(log, [{ main: A.main, checks: { 9: 'pass', 12: 'pass' } }, { main: B.main, fail: true }]), ...fakeClaude([]) };
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const expA = expectedProject(A, env);
  const expB = expectedProject(B, env);
  assert.strictEqual(expB.pip.ok, false);
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    const r = await consoleGet(c, '/api/overview');
    assert.strictEqual(r.status, 200, r.body);
    const pA = r.json.projects.find((p) => p.path === A.main);
    const pB = r.json.projects.find((p) => p.path === B.main);
    assert.strictEqual(pB.available, true);
    assert.deepStrictEqual(pB.rows.map((x) => x.slug), expB.statusRows.map((x) => x.slug));
    assert.ok(pB.rows.length > 0 && pB.rows.filter((x) => x.prUrl).length > 0);
    assert.ok(pB.rows.filter((x) => x.prUrl).every((x) => x.ci === 'unknown'), JSON.stringify(pB.rows));
    assert.deepStrictEqual(pB.queue, []);
    assert.strictEqual(pB.pipelineError, expB.pip.error.split('\n')[0]);
    assert.ok(pB.pipelineError.length > 0);
    assert.strictEqual(pA.pipelineError, '');
    assert.deepStrictEqual(pA.rows.map((x) => [x.slug, x.ci]), expA.rows.map((x) => [x.slug, x.ci]));
    assert.ok(pA.queue.length >= 2);
  } finally {
    await stopConsole(c);
  }
});

test('AC-27 every overview read is a child process of the CLI with the project main checkout as cwd, the console module has no process.chdir and no in-process require of bin/tdd-flow', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'console.cjs'), 'utf8');
  assert.ok(!/process\.chdir/.test(src), 'no process.chdir in console.cjs');
  assert.ok(!/require\([^)]*tdd-flow['"`]\s*\)/.test(src), 'no require of bin/tdd-flow in console.cjs');
  const A = overviewRepo();
  const B = overviewRepo();
  const ghLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-')), 'gh.log');
  const cliLog = path.join(path.dirname(ghLog), 'cli.log');
  const env = { TDD_FLOW_GH_BIN: overviewGh(ghLog, [{ main: A.main, checks: { 9: 'pass', 12: 'pass' } }, { main: B.main, checks: { 9: 'fail', 12: 'pending' } }]), ...fakeClaude([]) };
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const expA = expectedProject(A, env);
  const expB = expectedProject(B, env);
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    const r = await consoleGet(c, '/api/overview');
    assert.strictEqual(r.status, 200, r.body);
    const calls = readLog(cliLog).map((l) => JSON.parse(l)).filter((x) => x.cmd !== 'project-register');
    for (const [main, exp] of [[A.main, expA], [B.main, expB]]) {
      const mine = calls.filter((x) => x.cwd === main);
      assert.deepStrictEqual([...new Set(mine.map((x) => x.cmd))].sort(), ['console-read', 'pipeline', 'status']);
      assert.deepStrictEqual(mine.find((x) => x.cmd === 'status').input, {});
      assert.deepStrictEqual(mine.find((x) => x.cmd === 'pipeline').input, {});
      assert.deepStrictEqual(mine.find((x) => x.cmd === 'console-read').input, { view: 'checks', prs: exp.pip.result.openPrs.map((x) => x.prNumber) });
      const p = r.json.projects.find((q) => q.path === main);
      assert.strictEqual(p.pipelineError, '');
      assert.deepStrictEqual(p.rows.map((x) => x.slug), exp.rows.map((x) => x.slug));
      assert.deepStrictEqual(p.rows.map((x) => x.ci), exp.rows.map((x) => x.ci));
    }
    assert.ok(calls.every((x) => x.cwd === A.main || x.cwd === B.main), 'no read outside the two projects');
  } finally {
    await stopConsole(c);
  }
});

test('AC-30 GET /api/overview shows a missing, a non-git and a failing project as unavailable without gh or pipeline calls, keeps the healthy rows, reads a worktree entry at its main checkout and shows duplicates once', async () => {
  const H = overviewRepo();
  const W = overviewRepo();
  const wt = fs.realpathSync(run(W.dir, 'worktree', { slug: 'a' }).result.path);
  const broken = overviewRepo();
  const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')));
  const gone = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gone-'))), 'deleted');
  const ghLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-')), 'gh.log');
  const cliLog = path.join(path.dirname(ghLog), 'cli.log');
  const ok = { checks: { 9: 'pass', 12: 'pass' } };
  const env = { TDD_FLOW_GH_BIN: overviewGh(ghLog, [{ main: H.main, ...ok }, { main: W.main, ...ok }, { main: broken.main, ...ok }]), ...fakeClaude([]) };
  const home = tmpHome();
  writeRegistry(home, [H.main, gone, plain, broken.main, wt, W.main]);
  const expH = expectedProject(H, env);
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog, [path.basename(broken.main)]) }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    const r = await consoleGet(c, '/api/overview');
    assert.strictEqual(r.status, 200, r.body);
    const at = (m) => r.json.projects.filter((p) => p.path === m);
    assert.strictEqual(at(H.main).length, 1);
    assert.deepStrictEqual(at(H.main)[0].rows.map((x) => [x.slug, x.ci]), expH.rows.map((x) => [x.slug, x.ci]));
    assert.ok(at(H.main)[0].rows.length > 0);
    for (const [m, reason] of [[gone, 'path missing'], [plain, 'not a git repository'], [broken.main, 'status exploded']]) {
      assert.strictEqual(at(m).length, 1, m);
      assert.deepStrictEqual([at(m)[0].available, at(m)[0].reason, at(m)[0].rows], [false, reason, []], m);
    }
    // The worktree entry and the main entry of W are one project, read at the main checkout.
    assert.strictEqual(at(W.main).length, 1);
    assert.strictEqual(at(wt).length, 0);
    assert.strictEqual(at(W.main)[0].available, true);
    assert.strictEqual(r.json.projects.length, 5); // H, gone, plain, broken and W (wt and W.main are one)
    // Must not: pipeline, checks or gh for an unavailable project.
    const calls = readLog(cliLog).map((l) => JSON.parse(l));
    for (const m of [gone, plain, broken.main]) {
      assert.deepStrictEqual(calls.filter((x) => x.cwd === m && x.cmd !== 'status'), [], m);
      assert.deepStrictEqual(readLog(ghLog).filter((l) => l.startsWith(`${m}|`)), [], m);
    }
    assert.ok(calls.filter((x) => x.cwd === W.main).length > 0 && calls.every((x) => x.cwd !== wt));
  } finally {
    await stopConsole(c);
  }
});

// ---- Spec detail and timing API (AC-11, AC-12, AC-34, AC-40) ----

/** A tracked repo whose spec 12-csv has the given title, open and resolved questions, a review, a blocked run with a session and PR 5. */
function detailProject(title) {
  const r = trackedRepo();
  r.write('.tdd-flow/features/12-csv/spec.md', SPEC.replace('- Slug: 12-csv', `# ${title}\n\n- Slug: 12-csv`).replace('## Task breakdown', '## Open questions\n\n- Q-1 [user] Which delimiter? - *assumption if unanswered:* comma\n\n## Resolved questions\n\n- Q-2 Encoding? - **Answer:** utf-8 (03.11.2026) → EC-1\n\n## Task breakdown'));
  r.write('.tdd-flow/features/12-csv/tasks.md', '- [x] T-1 Docker compose (AC-2) [setup]\n- [ ] T-2 Export header (AC-1, EC-1)\n');
  r.write('.tdd-flow/features/12-csv/review.md', 'intro\n\n## T-1 round 1\nfound a\n\n## T-2 round 1\nfound b\n');
  r.g('add', '.tdd-flow');
  r.g('commit', '-qm', 'detail');
  assert.strictEqual(run(r.dir, 'run-report', { slug: '12-csv', status: 'blocked', details: 'GREEN AC-1\nmore', session: 'sess-1', prUrl: 'https://github.com/o/r/pull/5' }).ok, true);
  return { ...r, main: fs.realpathSync(r.dir) };
}
const detailEnv = () => ({ ...checksGh({ 5: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass', workflow: 'CI' }] }), ...fakeClaude([{ id: 'sess-1', name: 'csv', kind: 'background', state: 'idle', cwd: '/nowhere' }]) });
const consoleOf = (envVars, home) => withEnvVars({ ...envVars, TDD_FLOW_HOME: home }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));

test('AC-11 GET /api/p/<id>/spec/<slug> answers the console-read spec result of that project plus project and projectName, 400 for an invalid slug and 404 for an unknown id or a missing spec, each without a spawn where the spec says so', async () => {
  const P = detailProject('CSV export');
  const env = detailEnv();
  const id = projectIdOf(P.main);
  const cliLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [P.main]);
  const expected = run(P.main, 'console-read', { view: 'spec', slug: '12-csv' }, env);
  assert.strictEqual(expected.ok, true, expected.error);
  const c = await consoleOf({ ...env, TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, home);
  try {
    const r = await consoleGet(c, `/api/p/${id}/spec/12-csv`);
    assert.strictEqual(r.status, 200, r.body);
    assert.deepStrictEqual(r.json, { ...expected.result, project: id, projectName: path.basename(P.main) });
    assert.deepStrictEqual(r.json.openQuestions.map((q) => q.id), ['Q-1']);
    assert.deepStrictEqual(r.json.resolvedQuestions.map((q) => q.id), ['Q-2']);
    assert.deepStrictEqual(r.json.tasks.map((t) => [t.id, t.done]), [['T-1', true], ['T-2', false]]);
    assert.deepStrictEqual(r.json.findings, [{ heading: 'T-1 round 1', text: 'found a' }, { heading: 'T-2 round 1', text: 'found b' }]);
    assert.strictEqual(r.json.prUrl, 'https://github.com/o/r/pull/5');
    assert.strictEqual(r.json.checks, 'pass');
    assert.strictEqual(r.json.attach, 'claude attach sess-1');
    assert.ok(r.json.details.startsWith('GREEN AC-1'), r.json.details);
    const spawned = readLog(cliLog).map((l) => JSON.parse(l)).filter((x) => x.cmd === 'console-read');
    assert.deepStrictEqual(spawned.map((x) => [x.cwd, x.input]), [[P.main, { view: 'spec', slug: '12-csv' }]]);
    // Invalid slugs answer 400 and an unregistered id 404, with no further spawn.
    fs.writeFileSync(cliLog, '');
    for (const bad of ['..%2Fx', 'A%20B', '']) assert.strictEqual((await consoleGet(c, `/api/p/${id}/spec/${bad}`)).status, 400, bad);
    for (const badId of [P.main, encodeURIComponent(P.main), '..', 'ffffffffffff']) assert.strictEqual((await consoleGet(c, `/api/p/${badId}/spec/12-csv`)).status, 404, badId);
    assert.strictEqual((await consoleGet(c, `/api/p/${id}/spec/13-none`)).status, 404);
    assert.deepStrictEqual(readLog(cliLog).map((l) => JSON.parse(l)).filter((x) => x.input && x.input.slug && x.input.slug !== '13-none'), []);
  } finally {
    await stopConsole(c);
  }
});

test('AC-12 GET /api/timing answers {projects: [{id, name, timing}], total} from the spawned console-read timing of each available project, lists an unavailable project with its reason outside the total, and rewrites no run file', async () => {
  const { timing, timingTotal } = require('../bin/console.cjs');
  const T = (hm) => `2026-12-14T${hm}:00.000Z`;
  const mk = (slugs) => {
    const r = trackedRepo();
    const common = path.join(fs.realpathSync(r.dir), '.git', 'tdd-flow');
    fs.mkdirSync(path.join(common, 'runs'), { recursive: true });
    fs.mkdirSync(path.join(common, 'analysis'), { recursive: true });
    const runs = {};
    for (const [k, slug] of slugs.entries()) {
      runs[slug] = { slug, status: 'done', phases: [{ phase: 'RED', task: 'T-1', start: T('10:00'), end: T(`10:${10 + k}`) }, { phase: 'ci', task: 'T-1', start: T('11:00'), end: T('11:05') }] };
      fs.writeFileSync(path.join(common, 'runs', `${slug}.json`), JSON.stringify(runs[slug]));
    }
    const analysis = { [slugs[0]]: { runs: [{ mode: 'new', status: 'done', start: T('08:00'), end: T('08:05') }], approvedAt: T('08:30') } };
    fs.writeFileSync(path.join(common, 'analysis', `${slugs[0]}.json`), JSON.stringify(analysis[slugs[0]]));
    return { ...r, main: fs.realpathSync(r.dir), runs, analysis, files: () => fs.readdirSync(path.join(common, 'runs')).map((n) => fs.readFileSync(path.join(common, 'runs', n), 'utf8')) };
  };
  const A = mk(['s-a1', 's-a2']);
  const B = mk(['s-b1', 's-b2']);
  const gone = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gone-'))), 'deleted');
  const cliLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main, gone]);
  const before = [A.files(), B.files()];
  const c = await consoleOf({ ...fakeClaude([]), TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, home);
  try {
    const r = await consoleGet(c, '/api/timing');
    assert.strictEqual(r.status, 200, r.body);
    const now = Date.now();
    const exp = (P) => ({ id: projectIdOf(P.main), name: path.basename(P.main), timing: timing({ runs: P.runs, analysis: P.analysis }, now) });
    const expected = [exp(A), exp(B)];
    const live = r.json.projects.filter((p) => p.timing);
    assert.deepStrictEqual(live, JSON.parse(JSON.stringify(expected)));
    assert.deepStrictEqual(r.json.total, JSON.parse(JSON.stringify(timingTotal(expected))));
    assert.ok(r.json.total.groups['RED T-1'] > 0 && Object.keys(live[0].timing.specs).length === 2);
    const missing = r.json.projects.find((p) => p.id === projectIdOf(gone));
    assert.ok(missing && !missing.timing && missing.reason === 'path missing', JSON.stringify(r.json.projects));
    const spawned = readLog(cliLog).map((l) => JSON.parse(l)).filter((x) => x.cmd === 'console-read');
    assert.deepStrictEqual(spawned.map((x) => [x.cwd, x.input]).sort(), [[A.main, { view: 'timing' }], [B.main, { view: 'timing' }]].sort());
    // Must not: a run file rewritten by the read.
    assert.deepStrictEqual([A.files(), B.files()], before);
  } finally {
    await stopConsole(c);
  }
});

test('AC-34 each detail read is console-read spec spawned with the cwd of its own project and answers that project spec title, never the other project data', async () => {
  const A = detailProject('Title of project A');
  const B = detailProject('Title of project B');
  const env = detailEnv();
  const cliLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const c = await consoleOf({ ...env, TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, home);
  try {
    for (const [P, other, title] of [[A, B, 'Title of project A'], [B, A, 'Title of project B']]) {
      fs.writeFileSync(cliLog, '');
      const r = await consoleGet(c, `/api/p/${projectIdOf(P.main)}/spec/12-csv`);
      assert.strictEqual(r.status, 200, r.body);
      assert.strictEqual(r.json.title, title);
      assert.strictEqual(r.json.project, projectIdOf(P.main));
      const spawned = readLog(cliLog).map((l) => JSON.parse(l)).filter((x) => x.cmd === 'console-read');
      assert.deepStrictEqual(spawned.map((x) => [x.cwd, x.input]), [[P.main, { view: 'spec', slug: '12-csv' }]]);
      assert.ok(!r.body.includes(path.basename(other.main) + '"') || path.basename(other.main) === path.basename(P.main));
    }
  } finally {
    await stopConsole(c);
  }
});

test('AC-40 GET /api/p/<id>/spec/<slug> passes the analysis file of the slug through unchanged and {runs: []} for a spec without one', async () => {
  const P = detailProject('CSV export');
  P.write('.tdd-flow/features/13-x/spec.md', SPEC.replace('12-csv', '13-x'));
  P.g('add', '.tdd-flow');
  P.g('commit', '-qm', 'second spec');
  const adir = path.join(P.main, '.git', 'tdd-flow', 'analysis');
  fs.mkdirSync(adir, { recursive: true });
  const file = {
    runs: [
      { mode: 'new', status: 'done', start: 1000, end: 9000, claudeMs: 5000, tokens: 1234, breakdown: { phases: [{ label: 'context', phase: 'context', model: 'm', ms: 10, tokens: 5 }], agents: [{ label: 'a1', phase: 'context', model: 'm', ms: 7, tokens: 3 }] } },
      { mode: 'recheck', status: 'done', start: 10000, end: 11000, breakdown: null, breakdownReason: 'no workflow folder' },
    ],
    approvedAt: 12000,
  };
  fs.writeFileSync(path.join(adir, '12-csv.json'), JSON.stringify(file));
  const home = tmpHome();
  writeRegistry(home, [P.main]);
  const c = await consoleOf(detailEnv(), home);
  try {
    const a = await consoleGet(c, `/api/p/${projectIdOf(P.main)}/spec/12-csv`);
    assert.strictEqual(a.status, 200, a.body);
    assert.deepStrictEqual(a.json.analysis, file);
    const b = await consoleGet(c, `/api/p/${projectIdOf(P.main)}/spec/13-x`);
    assert.strictEqual(b.status, 200, b.body);
    assert.deepStrictEqual(b.json.analysis, { runs: [] });
  } finally {
    await stopConsole(c);
  }
});

// ---- Live push over SSE (AC-13, AC-33) ----

/** Opens GET /api/events; resolves {status, events (parsed overview data), comments, until(pred, ms), close()}. */
function openEvents(c) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const st = { status: 0, events: [], comments: [], closed: false };
    const req = http.get({ host: '127.0.0.1', port: c.port, path: `/api/events?token=${c.token}`, headers: { Host: `127.0.0.1:${c.port}` } }, (res) => {
      st.status = res.statusCode;
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        buf += d;
        let k;
        while ((k = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, k);
          buf = buf.slice(k + 2);
          if (block.startsWith(':')) { st.comments.push(block); continue; }
          const ev = /^event: (.*)$/m.exec(block);
          const data = /^data: (.*)$/m.exec(block);
          if (ev && ev[1] === 'overview' && data) st.events.push(JSON.parse(data[1]));
        }
      });
      res.on('close', () => { st.closed = true; });
      resolve({
        ...st,
        get status() { return st.status; }, get events() { return st.events; }, get comments() { return st.comments; },
        async until(pred, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (pred(st)) return true; await sleep(25); } return pred(st); },
        close() { req.destroy(); },
      });
    });
    req.on('error', reject);
  });
}

test('AC-13 GET /api/events pushes one overview event per changed project payload (first on connect, then after a run file change, a registry add and remove), sends heartbeat comments, refreshes gh only while a client is connected and leaves nothing running after the last client closes', async () => {
  const A = overviewRepo();
  const B = overviewRepo();
  const C = overviewRepo();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-')), 'gh.log');
  const env = { TDD_FLOW_GH_BIN: overviewGh(log, [A, B, C].map((x) => ({ main: x.main, checks: { 9: 'pass', 12: 'pass' } }))), ...fakeClaude([]) };
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_POLL_MS: '60000', TDD_FLOW_CONSOLE_HEARTBEAT_MS: '300', TDD_FLOW_CONSOLE_GH_REFRESH_MS: '200' }, () => startConsole(outside, home));
  try {
    const ev = await openEvents(c);
    assert.strictEqual(ev.status, 200);
    assert.ok(await ev.until((s) => s.events.length >= 1, 8000), 'first event after connect');
    assert.deepStrictEqual(ev.events[0].projects.map((p) => p.path), [A.main, B.main]);
    // Unchanged payload: gh is read again at the short knob, heartbeats arrive, but no further overview event.
    fs.writeFileSync(log, '');
    await sleep(1200);
    assert.ok(readLog(log).some((l) => l.includes('|pr list')), 'gh refreshed while a client is connected');
    assert.ok(ev.comments.length >= 2, 'heartbeat comments');
    assert.strictEqual(ev.events.length, 1, 'same payload sends no event');
    // The queue follows a run change with the next gh read, in an event of its own: wait for the content, not for a count.
    const paths = (e) => e.projects.map((p) => p.path);
    const shows = (list) => ev.until((s) => JSON.stringify(paths(s.events[s.events.length - 1])) === JSON.stringify(list), 8000);
    // A run file change in one project: an event long before the poll (60 s).
    assert.strictEqual(run(A.dir, 'run-report', { slug: 'a', status: 'blocked', details: 'watch me' }).ok, true);
    assert.ok(await ev.until((s) => s.events.length >= 2, 8000), 'event after the run file change');
    const rowA = (e) => e.projects.find((p) => p.path === A.main).rows.find((r) => r.slug === 'a');
    assert.strictEqual(rowA(ev.events[1]).status, 'blocked');
    // Registry add: the new project shows up without a restart.
    writeRegistry(home, [A.main, B.main, C.main]);
    assert.ok(await shows([A.main, B.main, C.main]), 'event after a registry add');
    // Registry remove.
    writeRegistry(home, [B.main, C.main]);
    assert.ok(await shows([B.main, C.main]), 'event after a registry remove');
    // Last client closed: no gh call afterwards.
    ev.close();
    await sleep(300);
    const closedAt = readLog(log).length;
    await sleep(900);
    assert.strictEqual(readLog(log).length, closedAt, 'no gh call after the last client closed');
  } finally {
    await stopConsole(c);
  }
});

test('AC-33 with 6 projects and a slow CLI, at most 4 read calls run at once, at most 2 of them gh-reading, no call of the same kind overlaps for one project, and none start after the last client closed', async () => {
  const mains = [];
  for (let k = 0; k < 6; k++) {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tdd-flow-many${k}-`)));
    require('child_process').execFileSync('git', ['init', '-q'], { cwd: d });
    fs.mkdirSync(path.join(d, '.tdd-flow'));
    mains.push(d);
  }
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const stub = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-stub-')), 'cli.cjs');
  fs.writeFileSync(stub, `const fs = require('fs');
const input = fs.readFileSync(0, 'utf8'); const start = Date.now(); const cmd = process.argv[2];
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: fs.realpathSync(process.cwd()), cmd, view: input ? (JSON.parse(input).view || '') : '', start, end: Date.now() }) + '\\n');
  const result = cmd === 'status' ? { rows: [] } : cmd === 'pipeline' ? { queue: [], awaiting: [], openPrs: [{ slug: 'x', prNumber: 1 }] } : {};
  process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
}, 200);
`);
  const home = tmpHome();
  writeRegistry(home, mains);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: stub, TDD_FLOW_CONSOLE_POLL_MS: '700', TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000' }, () => startConsole(outside, home));
  try {
    const ev = await openEvents(c);
    assert.strictEqual(ev.status, 200);
    assert.ok(await ev.until((s) => s.events.length >= 1, 8000), 'first overview');
    await sleep(1800); // a few polls
    const closedAt = Date.now();
    ev.close();
    await sleep(900);
    const calls = readLog(log).map((l) => JSON.parse(l));
    assert.ok(calls.length >= 6 * 3, `calls: ${calls.length}`);
    const peak = (list) => Math.max(0, ...list.map((a) => list.filter((b) => b.start <= a.start && b.end > a.start).length));
    assert.ok(peak(calls) <= 4, `peak concurrency ${peak(calls)}`);
    const gh = calls.filter((x) => x.cmd === 'pipeline' || (x.cmd === 'console-read' && x.view === 'checks'));
    assert.ok(peak(gh) <= 2, `peak gh concurrency ${peak(gh)}`);
    for (const m of mains) {
      for (const kind of ['status', 'pipeline']) {
        const own = calls.filter((x) => x.cwd === m && x.cmd === kind).sort((a, b) => a.start - b.start);
        own.slice(1).forEach((x, k) => assert.ok(x.start >= own[k].end, `${kind} of one project overlaps`));
      }
      assert.strictEqual(calls.filter((x) => x.cwd === m && x.cmd === 'pipeline').length, 1, 'gh part once per refresh interval');
      assert.ok(calls.filter((x) => x.cwd === m && x.cmd === 'status').length >= 2, 'status polled');
    }
    assert.ok(!calls.some((x) => x.start > closedAt + 50), 'no call starts after the last client closed');
  } finally {
    await stopConsole(c);
  }
});

// ---- Live push: hung reads, watch paths, coalescing, children, reconnect (AC-13, AC-33) ----

/**
 * Node stub for TDD_FLOW_CONSOLE_CLI: logs {cwd, cmd, pid, hang} per call, answers canned status (one row whose slug is the
 * content of <cwd>/marker), pipeline and console-read results after delayMs. hangs: {<cwd basename>: [commands]} never answer;
 * a call with a file <cwd>/hang present hangs too.
 */
function scriptedCli(log, { delayMs = 0, hangs = {} } = {}) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-stub-')), 'cli.cjs');
  fs.writeFileSync(f, `const fs = require('fs'); const path = require('path');
const input = fs.readFileSync(0, 'utf8'); const cwd = fs.realpathSync(process.cwd()); const cmd = process.argv[2];
const hang = ((${JSON.stringify(hangs)})[path.basename(cwd)] || []).includes(cmd) || fs.existsSync(path.join(cwd, 'hang'));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd, cmd, pid: process.pid, hang }) + '\\n');
if (hang) setTimeout(() => {}, 3600000);
else setTimeout(() => {
  let marker = 'm0'; try { marker = fs.readFileSync(path.join(cwd, 'marker'), 'utf8').trim(); } catch {}
  const result = cmd === 'status' ? { rows: [{ slug: marker, status: 'queued' }] } : cmd === 'pipeline' ? { queue: [], awaiting: [], openPrs: [] } : {};
  process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
}, ${delayMs});
`);
  return f;
}
function plainRepo(withTddFlow = true) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-live-')));
  require('child_process').execFileSync('git', ['init', '-q'], { cwd: d });
  if (withTddFlow) fs.mkdirSync(path.join(d, '.tdd-flow'));
  return d;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('AC-33 Must-not: a read that hangs is killed after TDD_FLOW_CONSOLE_ACTION_TIMEOUT_MS, its project shows pipelineError or unavailable and the healthy project keeps serving', async () => {
  const [A, B, C] = [plainRepo(), plainRepo(), plainRepo()];
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const stub = scriptedCli(log, { hangs: { [path.basename(A)]: ['pipeline'], [path.basename(B)]: ['status'] } });
  const home = tmpHome();
  writeRegistry(home, [A, B, C]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: stub, TDD_FLOW_CONSOLE_ACTION_TIMEOUT_MS: '400', TDD_FLOW_CONSOLE_POLL_MS: '20000' }, () => startConsole(outside, home));
  try {
    const ev = await openEvents(c);
    assert.ok(await ev.until((s) => s.events.length >= 1, 6000), 'first event despite hanging reads');
    const by = (p) => ev.events[0].projects.find((x) => x.path === p);
    assert.strictEqual(by(C).available, true);
    assert.strictEqual(by(C).pipelineError, '');
    assert.strictEqual(by(A).available, true);
    assert.notStrictEqual(by(A).pipelineError, '', 'hung pipeline shows as pipelineError');
    assert.strictEqual(by(B).available, false, 'hung status shows as unavailable');
    assert.notStrictEqual(by(B).reason, '');
    await sleep(300);
    const hung = readLog(log).map((l) => JSON.parse(l)).filter((x) => x.hang);
    assert.ok(hung.length >= 2);
    assert.ok(hung.every((x) => !alive(x.pid)), 'hung children are killed');
  } finally {
    await stopConsole(c);
  }
});

test('AC-13 a waiting note, an analysis file and a worktree spec.md change push an event through the watchers, a burst of changes is coalesced into one read, and no child is left after the client closes', async () => {
  const A = plainRepo();
  const tf = path.join(A, '.git', 'tdd-flow');
  for (const d of ['runs', 'waiting', 'analysis']) fs.mkdirSync(path.join(tf, d), { recursive: true });
  const feat = path.join(A, '.claude', 'worktrees', 'w', '.tdd-flow', 'features', 'x');
  fs.mkdirSync(feat, { recursive: true });
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const stub = scriptedCli(log);
  const home = tmpHome();
  writeRegistry(home, [A]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: stub, TDD_FLOW_CONSOLE_POLL_MS: '20000', TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000' }, () => startConsole(outside, home));
  const statusCalls = () => readLog(log).map((l) => JSON.parse(l)).filter((x) => x.cmd === 'status').length;
  try {
    const ev = await openEvents(c);
    assert.ok(await ev.until((s) => s.events.length >= 1, 6000), 'first event');
    const slugs = () => ev.events.map((e) => e.projects[0].rows.map((r) => r.slug).join(','));
    const step = async (marker, touch) => {
      const n = ev.events.length;
      fs.writeFileSync(path.join(A, 'marker'), marker);
      touch();
      assert.ok(await ev.until((s) => s.events.length === n + 1, 2500), `event after ${marker}`);
      assert.strictEqual(slugs()[n], marker);
    };
    await step('w-waiting', () => fs.writeFileSync(path.join(tf, 'waiting', 'x.json'), '{}'));
    await step('w-analysis', () => fs.writeFileSync(path.join(tf, 'analysis', 'x.json'), '{}'));
    await step('w-spec', () => fs.writeFileSync(path.join(feat, 'spec.md'), '# x'));
    // A burst of changes within the coalescing window is one read.
    await sleep(500);
    const before = statusCalls();
    fs.writeFileSync(path.join(A, 'marker'), 'w-burst');
    for (let k = 0; k < 5; k++) { fs.writeFileSync(path.join(tf, 'runs', `r${k}.json`), '{}'); await sleep(20); }
    assert.ok(await ev.until((s) => s.events.length === 4, 2500), 'event after the burst');
    await sleep(800);
    assert.strictEqual(statusCalls() - before, 1, 'one coalesced read');
    // A read still running when the last client closes is killed.
    fs.writeFileSync(path.join(A, 'hang'), '');
    fs.writeFileSync(path.join(tf, 'runs', 'again.json'), '{}');
    const hangingCall = async () => { const end = Date.now() + 2500; while (Date.now() < end) { const h = readLog(log).map((l) => JSON.parse(l)).filter((x) => x.hang); if (h.length) return h[0]; await sleep(25); } return null; };
    const h = await hangingCall();
    assert.ok(h, 'a read started and hangs');
    ev.close();
    await sleep(500);
    assert.strictEqual(alive(h.pid), false, 'in-flight child killed after the last client closed');
  } finally {
    await stopConsole(c);
  }
});

test('AC-33 an unavailable project and a project without a .tdd-flow folder get no gh-reading call, a healthy one does', async () => {
  const D = plainRepo(false);
  const E = path.join(os.tmpdir(), `tdd-flow-missing-${process.pid}-${Date.now()}`);
  const F = plainRepo();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const stub = scriptedCli(log);
  const home = tmpHome();
  writeRegistry(home, [D, E, F]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: stub, TDD_FLOW_CONSOLE_POLL_MS: '20000' }, () => startConsole(outside, home));
  try {
    const ev = await openEvents(c);
    assert.ok(await ev.until((s) => s.events.length >= 1, 6000), 'first event');
    await sleep(300);
    const calls = readLog(log).map((l) => JSON.parse(l));
    const of = (p) => calls.filter((x) => x.cwd === p).map((x) => x.cmd);
    assert.deepStrictEqual(of(E), [], 'no call at all for a missing path');
    assert.deepStrictEqual(of(D), ['status'], 'no gh-reading call without .tdd-flow');
    assert.ok(of(F).includes('pipeline'), 'gh-reading call for a healthy project');
  } finally {
    await stopConsole(c);
  }
});

test('AC-13 a client that reconnects while the first client read is still running gets its own complete first event, not a stopped one', async () => {
  const A = plainRepo();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const stub = scriptedCli(log, { delayMs: 300 });
  const home = tmpHome();
  writeRegistry(home, [A]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: stub, TDD_FLOW_CONSOLE_POLL_MS: '20000' }, () => startConsole(outside, home));
  try {
    const first = await openEvents(c);
    await sleep(100);
    first.close();
    await sleep(40);
    const ev = await openEvents(c);
    assert.ok(await ev.until((s) => s.events.length >= 1, 6000), 'first event after reconnect');
    const p = ev.events[0].projects[0];
    assert.strictEqual(p.available, true, `reason: ${p.reason}`);
    assert.strictEqual(p.pipelineError, '');
    assert.deepStrictEqual(p.rows.map((r) => r.slug), ['m0']);
  } finally {
    await stopConsole(c);
  }
});

// ---- Action endpoints (AC-14, AC-15, AC-17) and their effect on the overview (AC-9, AC-13) ----

/** POSTs (or another method) to the console with the token and its own Origin; resolves {status, body, json} once the answer is in. */
function consolePost(c, p, { body = {}, contentType = 'application/json', origin = `http://127.0.0.1:${c.port}`, method = 'POST' } = {}) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const headers = { Host: `127.0.0.1:${c.port}`, 'X-Console-Token': c.token };
    if (contentType) headers['Content-Type'] = contentType;
    if (origin) headers.Origin = origin;
    let answered = false;
    const r = http.request({ host: '127.0.0.1', port: c.port, path: p, method, headers }, (res) => {
      let text = '';
      const done = () => { if (answered) return; answered = true; let json = null; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, body: text, json }); };
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', done);
      res.on('close', done);
    });
    r.on('error', (e) => { if (!answered) reject(e); });
    r.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}
const actionCalls = (log) => readLog(log).map((l) => JSON.parse(l)).filter((x) => !['status', 'pipeline', 'console-read'].includes(x.cmd));

test('AC-14 POST /api/action/answer-decision runs tdd-flow answer-decision with exactly slug, id, answer, where in the main checkout of the project, answers 200 with its result and 409 with the CLI first line, rejects bad input with 400 and an unknown project with 404 before any CLI call, and stores a shell-looking answer as text', async () => {
  const b = blockedSpec();
  const main = fs.realpathSync(b.dir);
  const id = projectIdOf(main);
  const cliLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [main]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ ...b.claude.env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, () => startConsole(outside, home));
  const url = '/api/action/answer-decision';
  const good = { project: id, slug: '12-csv', id: 'Q-2', answer: '$(touch pwned)', where: 'AC-1' };
  try {
    // Rejected before the CLI.
    for (const bad of [{ ...good, id: 'Q-x' }, { ...good, id: 'q-2' }, { ...good, answer: '' }, { ...good, slug: '../x' }, { ...good, project: undefined }]) {
      assert.strictEqual((await consolePost(c, url, { body: bad })).status, 400, JSON.stringify(bad));
    }
    assert.strictEqual((await consolePost(c, url, { body: { ...good, project: 'ffffffffffff' } })).status, 404);
    assert.deepStrictEqual(actionCalls(cliLog), [], 'no CLI call for a rejected request');
    // The good call: only the four fields reach the CLI, in the main checkout.
    const ok = await consolePost(c, url, { body: { ...good, extra: 'x' } });
    assert.strictEqual(ok.status, 200, ok.body);
    assert.deepStrictEqual([ok.json.slug, ok.json.id, ok.json.answer], ['12-csv', 'Q-2', '$(touch pwned)']);
    const calls = actionCalls(cliLog);
    assert.deepStrictEqual(calls.map((x) => [x.cmd, x.cwd]), [['answer-decision', main]]);
    assert.deepStrictEqual(calls[0].input, { slug: '12-csv', id: 'Q-2', answer: '$(touch pwned)', where: 'AC-1' });
    assert.ok(fs.readFileSync(b.specFile, 'utf8').includes('**Answer:** $(touch pwned)'), 'answer stored as text');
    for (const d of [main, b.wt, outside, process.cwd()]) assert.ok(!fs.existsSync(path.join(d, 'pwned')), `no file created in ${d}`);
    // A second answer: what the CLI answers, as 409 with its first line.
    const again = await consolePost(c, url, { body: good });
    assert.strictEqual(again.status, 409, again.body);
    assert.match(again.body, /already answered or another question/);
    assert.ok(!again.body.trim().includes('\n'), 'first line only');
  } finally {
    await stopConsole(c);
  }
});

test('AC-15 POST /api/action/approve runs tdd-flow approve {slug} in the main checkout of the named project, answers 200 {slug, branch, prUrl}, creates spec/<slug> only in that repo, answers 409 with the CLI first line for a non-draft and 404 for an unknown project', async () => {
  const A = approveRepo();
  const mk = (defs) => {
    const r = queueRepo(defs);
    const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-origin-'));
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
    r.g('remote', 'add', 'origin', origin);
    r.g('push', '-q', 'origin', 'main');
    return r;
  };
  const B = mk({ z: { depends: 'none', status: 'draft' } });
  const mainA = fs.realpathSync(A.dir);
  const mainB = fs.realpathSync(B.dir);
  const cliLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [mainA, mainB]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ ...A.gh.env, ...fakeClaude([]), TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, () => startConsole(outside, home));
  const url = '/api/action/approve';
  const branches = (r) => r.g('branch', '--list', 'spec/*').toString().trim();
  try {
    assert.strictEqual((await consolePost(c, url, { body: { project: 'ffffffffffff', slug: 'b' } })).status, 404);
    assert.deepStrictEqual(actionCalls(cliLog), [], 'unknown project reaches no CLI');
    const first = await consolePost(c, url, { body: { project: projectIdOf(mainA), slug: 'b' } });
    assert.strictEqual(first.status, 200, first.body);
    assert.deepStrictEqual(Object.keys(first.json).sort(), ['branch', 'prUrl', 'slug']);
    assert.deepStrictEqual([first.json.slug, first.json.branch], ['b', 'spec/b']);
    assert.match(first.json.prUrl, /^https:\/\/example\.test\/pr\/\d+$/);
    const second = await consolePost(c, url, { body: { project: projectIdOf(mainB), slug: 'z' } });
    assert.strictEqual(second.status, 200, second.body);
    assert.deepStrictEqual([second.json.slug, second.json.branch], ['z', 'spec/z']);
    assert.match(branches(B), /spec\/z/);
    assert.ok(!/spec\/z/.test(branches(A)), 'spec/z not in the first repo');
    assert.ok(!/spec\/b/.test(branches(B)), 'spec/b not in the second repo');
    assert.deepStrictEqual(actionCalls(cliLog).map((x) => [x.cmd, x.cwd, x.input]), [['approve', mainA, { slug: 'b' }], ['approve', mainB, { slug: 'z' }]]);
    // Not a draft: the CLI error, first line, 409.
    const refused = await consolePost(c, url, { body: { project: projectIdOf(mainA), slug: 'a' } });
    assert.strictEqual(refused.status, 409, refused.body);
    assert.match(refused.body, /not a draft/);
    assert.ok(!refused.body.trim().includes('\n'), 'first line only');
  } finally {
    await stopConsole(c);
  }
});

test('AC-17 bad action requests answer 404, 405, 415, 400 and 413 and run nothing, and an action still running after TDD_FLOW_CONSOLE_ACTION_TIMEOUT_MS is killed with 504 timeout while the overview keeps serving', async () => {
  const A = plainRepo();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const stub = scriptedCli(log, { hangs: { [path.basename(A)]: ['answer-decision', 'approve'] } });
  const home = tmpHome();
  writeRegistry(home, [A]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const c = await withEnvVars({ TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: stub, TDD_FLOW_CONSOLE_ACTION_TIMEOUT_MS: '300' }, () => startConsole(outside, home));
  const body = { project: projectIdOf(A), slug: 'x', id: 'Q-1', answer: 'a' };
  try {
    assert.strictEqual((await consolePost(c, '/api/action/nope', { body })).status, 404);
    assert.strictEqual((await consolePost(c, '/api/action/approve', { method: 'GET' })).status, 405);
    assert.strictEqual((await consolePost(c, '/api/action/approve', { body, contentType: 'text/plain' })).status, 415);
    assert.strictEqual((await consolePost(c, '/api/action/approve', { body, contentType: null })).status, 415);
    assert.strictEqual((await consolePost(c, '/api/action/approve', { body: 'not json' })).status, 400);
    const big = JSON.stringify({ ...body, pad: 'a'.repeat(70 * 1024) });
    assert.strictEqual((await consolePost(c, '/api/action/approve', { body: big })).status, 413);
    assert.deepStrictEqual(actionCalls(log), [], 'nothing ran');
    // A hanging action: 504 timeout within 2 s, the overview answers meanwhile, the child is gone.
    const t0 = Date.now();
    const hanging = consolePost(c, '/api/action/answer-decision', { body });
    await sleep(100);
    assert.strictEqual((await consoleGet(c, '/api/overview')).status, 200, 'overview serves while the action hangs');
    const r = await hanging;
    assert.strictEqual(r.status, 504, r.body);
    assert.match(r.body, /timeout/);
    assert.ok(Date.now() - t0 < 2000, 'answered within 2 s');
    const approve = await consolePost(c, '/api/action/approve', { body: { project: body.project, slug: 'x' } });
    assert.strictEqual(approve.status, 504, approve.body);
    await sleep(300);
    const hung = readLog(log).map((l) => JSON.parse(l)).filter((x) => x.hang && ['answer-decision', 'approve'].includes(x.cmd));
    assert.strictEqual(hung.length, 2);
    assert.ok(hung.every((x) => !alive(x.pid)), 'the stub processes are gone');
  } finally {
    await stopConsole(c);
  }
});

/** A gh stub for two overviewRepo()s whose `pr checks` bucket is read from bucketFile on every call; logs `<cwd>|<args>`. */
function bucketGh(log, bucketFile) {
  const prs = [{ number: 9, state: 'OPEN', url: 'https://example.test/pr/9', headRefName: 'feature/c' }, { number: 12, state: 'OPEN', url: 'https://example.test/pr/12', headRefName: 'spec/d' }];
  return fakeBin('gh', `echo "$(pwd -P)|$*" >> '${log}'\ncase "$1 $2" in\n"pr list") echo '${JSON.stringify(prs)}';;\n"pr checks") printf '[{"name":"ci","state":"X","bucket":"%s","workflow":"CI"}]\\n' "$(cat '${bucketFile}')";;\n*) echo '[]';;\nesac`);
}
const rowCi = (body, main, slug) => body.projects.find((p) => p.path === main).rows.find((r) => r.slug === slug).ci;

test('AC-9 a finished action (success or CLI error) drops the gh cache of its project only, a request rejected with 400 or 404 drops none, and the next overview shows the changed checks', async () => {
  const A = overviewRepo();
  const B = overviewRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-'));
  const log = path.join(tmp, 'gh.log');
  const bucketFile = path.join(tmp, 'bucket');
  fs.writeFileSync(bucketFile, 'pass');
  const env = { TDD_FLOW_GH_BIN: bucketGh(log, bucketFile), ...fakeClaude([]) };
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const ghCalls = (main) => readLog(log).filter((l) => l.startsWith(`${main}|pr list`)).length;
  const cliLog = path.join(tmp, 'cli.log');
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000', TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    const first = (await consoleGet(c, '/api/overview')).json;
    assert.strictEqual(rowCi(first, A.main, 'c'), 'pass');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [1, 1]);
    fs.writeFileSync(bucketFile, 'fail');
    assert.strictEqual((await consolePost(c, '/api/action/approve', { body: { project: projectIdOf(A.main), slug: '../x' } })).status, 400);
    assert.strictEqual((await consolePost(c, '/api/action/approve', { body: { project: 'ffffffffffff', slug: 'a' } })).status, 404);
    const cached = (await consoleGet(c, '/api/overview')).json;
    assert.strictEqual(rowCi(cached, A.main, 'c'), 'pass', 'rejected requests drop no cache');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [1, 1]);
    // A finished action in A (the CLI refuses: a is not a draft): A is read again at once, B is not.
    assert.strictEqual((await consolePost(c, '/api/action/approve', { body: { project: projectIdOf(A.main), slug: 'a' } })).status, 409);
    const after = (await consoleGet(c, '/api/overview')).json;
    assert.strictEqual(rowCi(after, A.main, 'c'), 'fail', 'A shows the new checks');
    assert.strictEqual(rowCi(after, B.main, 'c'), 'pass', 'B keeps its cache');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [2, 1]);
  } finally {
    await stopConsole(c);
  }
});

test('AC-13 after a finished action the project is recomputed with its gh cache dropped and one overview event carries the result, while the other project is not read again', async () => {
  const A = overviewRepo();
  const B = overviewRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-'));
  const log = path.join(tmp, 'gh.log');
  const bucketFile = path.join(tmp, 'bucket');
  fs.writeFileSync(bucketFile, 'pass');
  const env = { TDD_FLOW_GH_BIN: bucketGh(log, bucketFile), ...fakeClaude([]) };
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const ghCalls = (main) => readLog(log).filter((l) => l.startsWith(`${main}|pr list`)).length;
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_POLL_MS: '20000', TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000' }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    const ev = await openEvents(c);
    assert.ok(await ev.until((s) => s.events.length >= 1, 8000), 'first event');
    assert.strictEqual(rowCi(ev.events[0], A.main, 'c'), 'pass');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [1, 1]);
    fs.writeFileSync(bucketFile, 'fail');
    assert.strictEqual((await consolePost(c, '/api/action/approve', { body: { project: projectIdOf(A.main), slug: 'a' } })).status, 409);
    assert.ok(await ev.until((s) => s.events.length === 2, 2500), 'an event after the finished action');
    assert.strictEqual(rowCi(ev.events[1], A.main, 'c'), 'fail');
    assert.strictEqual(rowCi(ev.events[1], B.main, 'c'), 'pass');
    await sleep(500);
    assert.strictEqual(ev.events.length, 2, 'one event');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [2, 1]);
  } finally {
    await stopConsole(c);
  }
});

/** Polls cond every 20 ms until it is true or ms passed; resolves whether it became true. */
async function waitFor(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(20); }
  return cond();
}

/** Node stub for TDD_FLOW_CONSOLE_CLI: logs {cwd, cmd} as JSON lines, then hangs for ms and fails. */
function hangingCli(log, ms) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-hang-')), 'cli.cjs');
  fs.writeFileSync(f, `const fs = require('fs');
fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: fs.realpathSync(process.cwd()), cmd: process.argv[2] }) + '\\n');
setTimeout(() => { process.stdout.write(JSON.stringify({ ok: false, error: 'stub done' }) + '\\n'); process.exit(1); }, ${ms});
`);
  return f;
}

test('EC-10 R1-1 a second action on a project and slug that is still running is refused with 409 without calling the CLI, the same slug in another project is not blocked, and the lock is released after the action', async () => {
  const A = overviewRepo();
  const B = overviewRepo();
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-lock-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const calls = () => readLog(log).map((l) => JSON.parse(l)).filter((e) => e.cmd === 'approve');
  const c = await withEnvVars({ ...fakeClaude([]), TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: hangingCli(log, 1500) }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  const post = (main, slug) => consolePost(c, '/api/action/approve', { body: { project: projectIdOf(main), slug } });
  try {
    const first = post(A.main, 'a');
    assert.ok(await waitFor(() => calls().length === 1, 5000), 'the first action reached the CLI');
    const second = await post(A.main, 'a');
    assert.strictEqual(second.status, 409, second.body);
    assert.match(second.body, /in progress/);
    // Same slug in the other project: its own lock, so it reaches the CLI while the first one still hangs.
    const other = post(B.main, 'a');
    assert.ok(await waitFor(() => calls().length === 2, 1000), 'the other project is not blocked');
    assert.strictEqual(calls().length, 2, 'the refused request called no CLI');
    assert.deepStrictEqual(calls().map((e) => e.cwd).sort(), [A.main, B.main].sort());
    await first; await other;
    // Released: a new action on the same project and slug runs the CLI again.
    const third = post(A.main, 'a');
    assert.ok(await waitFor(() => calls().length === 3, 1000), 'the lock was released');
    await third;
  } finally {
    await stopConsole(c);
  }
});

// ---- Merge action (AC-16) and its effect on the overview cache (AC-9) ----

const jobIdOf = (j) => (j && typeof j === 'object' ? j.id : j);
async function waitJob(c, id, ms) {
  let job = null;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await consoleGet(c, `/api/job/${id}`);
    job = r.json;
    if (job && job.state && job.state !== 'running') return job;
    await sleep(50);
  }
  return job;
}
const psCommands = () => execFileSync('ps', ['-axo', 'command']).toString();

test('AC-16 POST /api/action/merge validates project, confirm === true, kind, slug and a running action first, runs merge-spec {slug} synchronously and merge-pr {slug, approvedByPerson:true, callSeconds:120} as a job in the main checkout of the project, maps the pane output to error with the step, done or timeout, leaves no child behind, and runs the same slug in two projects at once', async () => {
  const S = approveRepo({ checks: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass', link: '', workflow: '' }] });
  assert.strictEqual(S.call('approve', { slug: 'b' }).ok, true);
  const pend = [{ name: 'test', state: 'PENDING', bucket: 'pending', link: '', workflow: 'ci' }];
  const red = [{ name: 'test', state: 'FAILURE', bucket: 'fail', link: '', workflow: 'ci' }];
  const A = mergeRepo({ checks: pend });
  const B = mergeRepo({ checks: pend });
  const R = mergeRepo({ checks: red });
  const [mS, mA, mB, mR] = [S, A, B, R].map((r) => fs.realpathSync(r.dir));
  const cliLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const stub = loggingCli(cliLog);
  // One gh per project is needed: route by cwd to each repo's own stub.
  const route = fakeBin('gh', [S, A, B, R].map((r, i) => `[ "$(pwd -P)" = '${[mS, mA, mB, mR][i]}' ] && exec '${r.gh.env.TDD_FLOW_GH_BIN || 'gh'}' "$@"`).join('\n') + '\nexit 1');
  const home = tmpHome();
  writeRegistry(home, [mS, mA, mB, mR]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const env = { ...S.gh.env, TDD_FLOW_GH_BIN: route, ...fakeClaude([]), TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: stub, TDD_FLOW_CONSOLE_MERGE_TIMEOUT_MS: '1000', TDD_FLOW_CALL_MS: '200' };
  const c = await withEnvVars(env, () => startConsole(outside, home));
  const url = '/api/action/merge';
  const mergeCalls = () => actionCalls(cliLog).filter((x) => x.cmd === 'merge-pr' || x.cmd === 'merge-spec');
  const good = { project: projectIdOf(mA), slug: '12-csv', kind: 'feature', confirm: true };
  try {
    // Rejected before the CLI.
    for (const bad of [{ ...good, confirm: undefined }, { ...good, confirm: false }, { ...good, confirm: 'true' }, { ...good, confirm: 1 }, { ...good, kind: 'other' }, { ...good, kind: undefined }, { ...good, slug: '../x' }, { ...good, project: undefined }]) {
      assert.strictEqual((await consolePost(c, url, { body: bad })).status, 400, JSON.stringify(bad));
    }
    assert.strictEqual((await consolePost(c, url, { body: { ...good, project: 'ffffffffffff' } })).status, 404);
    assert.strictEqual((await consolePost(c, url, { method: 'GET' })).status, 405);
    assert.deepStrictEqual(mergeCalls(), [], 'no CLI call for a rejected request');
    // Spec kind: synchronous, exactly {slug}, main checkout of its project.
    const spec = await consolePost(c, url, { body: { project: projectIdOf(mS), slug: 'b', kind: 'spec', confirm: true, extra: 'x' } });
    assert.strictEqual(spec.status, 200, spec.body);
    assert.strictEqual(spec.json.merged, true);
    assert.deepStrictEqual(mergeCalls().map((x) => [x.cmd, x.cwd, x.input]), [['merge-spec', mS, { slug: 'b' }]]);
    // A CLI error (no spec PR for this slug) answers 409 with the first line only.
    const failed = await consolePost(c, url, { body: { project: projectIdOf(mS), slug: 'no-such-spec', kind: 'spec', confirm: true } });
    assert.strictEqual(failed.status, 409, failed.body);
    assert.ok(!failed.body.trim().includes('\n'), 'first line only');
    // Red checks: error with "checks - ...".
    const r1 = await consolePost(c, url, { body: { project: projectIdOf(mR), slug: '12-csv', kind: 'feature', confirm: true } });
    assert.strictEqual(r1.status, 202, r1.body);
    const jr = await waitJob(c, jobIdOf(r1.json.job), 8000);
    assert.strictEqual(jr.state, 'error', JSON.stringify(jr));
    assert.match(jr.error, /^checks - /);
    assert.ok(!jr.error.includes('\n'), 'first line only');
    assert.strictEqual(jr.project, projectIdOf(mR));
    assert.deepStrictEqual([jr.slug, jr.kind], ['12-csv', 'feature']);
    const callsR = mergeCalls().filter((x) => x.cmd === 'merge-pr' && x.cwd === mR);
    assert.ok(callsR.length >= 1);
    assert.deepStrictEqual(callsR[0].input, { slug: '12-csv', approvedByPerson: true, callSeconds: 120 });
    // Pending checks in two projects, same slug: two jobs, a third request for the same one is 409.
    const ja = await consolePost(c, url, { body: good });
    assert.strictEqual(ja.status, 202, ja.body);
    const jb = await consolePost(c, url, { body: { ...good, project: projectIdOf(mB), extra: 'x' } });
    assert.strictEqual(jb.status, 202, jb.body);
    assert.notStrictEqual(jobIdOf(ja.json.job), jobIdOf(jb.json.job));
    assert.strictEqual((await consolePost(c, url, { body: good })).status, 409, 'same project and slug is running');
    const ov = (await consoleGet(c, '/api/overview')).json;
    assert.deepStrictEqual(ov.jobs.filter((j) => j.state === 'running').map((j) => j.project).sort(), [projectIdOf(mA), projectIdOf(mB)].sort());
    const doneA = await waitJob(c, jobIdOf(ja.json.job), 8000);
    assert.strictEqual(doneA.state, 'timeout', JSON.stringify(doneA));
    assert.notStrictEqual(doneA.state, 'done', 'merged:false is never done');
    await waitJob(c, jobIdOf(jb.json.job), 8000);
    await sleep(500);
    assert.ok(!psCommands().includes(stub), 'no child process of the job is left');
    const n = mergeCalls().length;
    await sleep(500);
    assert.strictEqual(mergeCalls().length, n, 'no further call after the timeout');
  } finally {
    await stopConsole(c);
  }
});

test('AC-9 a merge job that ends drops the gh cache of its project only, a merge rejected with 400 drops none, and the overview jobs carry the project', async () => {
  const A = overviewRepo();
  const B = overviewRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-'));
  const log = path.join(tmp, 'gh.log');
  const bucketFile = path.join(tmp, 'bucket');
  fs.writeFileSync(bucketFile, 'pass');
  const env = { TDD_FLOW_GH_BIN: bucketGh(log, bucketFile), ...fakeClaude([]) };
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const ghCalls = (main) => readLog(log).filter((l) => l.startsWith(`${main}|pr list`)).length;
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000', TDD_FLOW_CONSOLE_MERGE_TIMEOUT_MS: '1000', TDD_FLOW_CALL_MS: '200' }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    const first = (await consoleGet(c, '/api/overview')).json;
    assert.strictEqual(rowCi(first, A.main, 'c'), 'pass');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [1, 1]);
    fs.writeFileSync(bucketFile, 'fail');
    const rejected = await consolePost(c, '/api/action/merge', { body: { project: projectIdOf(A.main), slug: 'c', kind: 'feature', confirm: false } });
    assert.strictEqual(rejected.status, 400);
    assert.strictEqual(rowCi((await consoleGet(c, '/api/overview')).json, A.main, 'c'), 'pass', 'a rejected merge drops no cache');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [1, 1]);
    const started = await consolePost(c, '/api/action/merge', { body: { project: projectIdOf(A.main), slug: 'c', kind: 'feature', confirm: true } });
    assert.strictEqual(started.status, 202, started.body);
    const job = await waitJob(c, jobIdOf(started.json.job), 8000);
    assert.notStrictEqual(job.state, 'running', JSON.stringify(job));
    const bBefore = ghCalls(B.main);
    const after = (await consoleGet(c, '/api/overview')).json;
    assert.strictEqual(rowCi(after, A.main, 'c'), 'fail', 'A shows the new checks');
    assert.strictEqual(rowCi(after, B.main, 'c'), 'pass', 'B keeps its cache');
    assert.strictEqual(ghCalls(B.main), bBefore, 'B is not read again');
    assert.ok(after.jobs.length >= 1 && after.jobs.every((j) => j.project === projectIdOf(A.main)), JSON.stringify(after.jobs));
  } finally {
    await stopConsole(c);
  }
});

/** Node stub for TDD_FLOW_CONSOLE_CLI: merge-pr answers again:true once, then merged:true; logs {cwd, cmd, input}; everything else runs the real CLI. */
function mergingCli(log, againDelayMs = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-merge-'));
  const f = path.join(dir, 'cli.cjs');
  fs.writeFileSync(f, `const fs = require('fs'); const { spawnSync } = require('child_process');
const input = fs.readFileSync(0, 'utf8'); const cwd = fs.realpathSync(process.cwd());
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd, cmd: process.argv[2], input: input ? JSON.parse(input) : null }) + '\\n');
if (process.argv[2] === 'merge-pr') {
  const seen = ${JSON.stringify(path.join(dir, 'seen'))};
  if (!fs.existsSync(seen)) { fs.writeFileSync(seen, '1'); setTimeout(() => { process.stdout.write(JSON.stringify({ ok: true, result: { again: true } }) + '\\n'); process.exit(0); }, ${againDelayMs}); return; }
  process.stdout.write(JSON.stringify({ ok: true, result: { merged: true, prNumber: 9 } }) + '\\n'); process.exit(0);
}
const r = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { input, encoding: 'utf8' });
process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status);
`);
  return f;
}

test('AC-16 R1-1 a merge-pr answer again:true repeats the call with the identical input, merged:true then ends the job as done with the CLI result and no error', async () => {
  const A = overviewRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-mergeok-'));
  const cliLog = path.join(tmp, 'cli.log');
  const bucketFile = path.join(tmp, 'bucket');
  fs.writeFileSync(bucketFile, 'pass');
  const home = tmpHome();
  writeRegistry(home, [A.main]);
  const env = { TDD_FLOW_GH_BIN: bucketGh(path.join(tmp, 'gh.log'), bucketFile), ...fakeClaude([]), TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: mergingCli(cliLog), TDD_FLOW_CONSOLE_MERGE_TIMEOUT_MS: '5000' };
  const c = await withEnvVars(env, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    const started = await consolePost(c, '/api/action/merge', { body: { project: projectIdOf(A.main), slug: 'c', kind: 'feature', confirm: true } });
    assert.strictEqual(started.status, 202, started.body);
    const job = await waitJob(c, jobIdOf(started.json.job), 8000);
    assert.strictEqual(job.state, 'done', JSON.stringify(job));
    assert.strictEqual(job.result.merged, true);
    assert.strictEqual(job.result.prNumber, 9);
    assert.ok(!job.error, 'no error on done');
    const calls = actionCalls(cliLog).filter((x) => x.cmd === 'merge-pr');
    assert.strictEqual(calls.length, 2, 'again repeats the call exactly once more');
    assert.deepStrictEqual(calls[0].input, { slug: 'c', approvedByPerson: true, callSeconds: 120 });
    assert.deepStrictEqual(calls[1].input, calls[0].input);
  } finally {
    await stopConsole(c);
  }
});

test('AC-16 R2-1 a merge-pr call that outlasts the generic action timeout is not killed: the job repeats on again:true and still ends done', async () => {
  const A = overviewRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-mergelong-'));
  const cliLog = path.join(tmp, 'cli.log');
  const bucketFile = path.join(tmp, 'bucket');
  fs.writeFileSync(bucketFile, 'pass');
  const home = tmpHome();
  writeRegistry(home, [A.main]);
  const env = { TDD_FLOW_GH_BIN: bucketGh(path.join(tmp, 'gh.log'), bucketFile), ...fakeClaude([]), TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: mergingCli(cliLog, 1500), TDD_FLOW_CONSOLE_ACTION_TIMEOUT_MS: '300', TDD_FLOW_CONSOLE_MERGE_TIMEOUT_MS: '10000' };
  const c = await withEnvVars(env, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    const started = await consolePost(c, '/api/action/merge', { body: { project: projectIdOf(A.main), slug: 'c', kind: 'feature', confirm: true } });
    assert.strictEqual(started.status, 202, started.body);
    const job = await waitJob(c, jobIdOf(started.json.job), 9000);
    assert.strictEqual(job.state, 'done', JSON.stringify(job));
    assert.strictEqual(job.result.merged, true);
  } finally {
    await stopConsole(c);
  }
});

test('AC-9 R1-1 a merge job that reaches done drops the gh cache of its project, so the next overview shows the changed checks', async () => {
  const A = overviewRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-mergecache-'));
  const cliLog = path.join(tmp, 'cli.log');
  const bucketFile = path.join(tmp, 'bucket');
  fs.writeFileSync(bucketFile, 'pass');
  const home = tmpHome();
  writeRegistry(home, [A.main]);
  const env = { TDD_FLOW_GH_BIN: bucketGh(path.join(tmp, 'gh.log'), bucketFile), ...fakeClaude([]), TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_CLI: mergingCli(cliLog), TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000', TDD_FLOW_CONSOLE_MERGE_TIMEOUT_MS: '5000' };
  const c = await withEnvVars(env, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  try {
    assert.strictEqual(rowCi((await consoleGet(c, '/api/overview')).json, A.main, 'c'), 'pass');
    fs.writeFileSync(bucketFile, 'fail');
    assert.strictEqual(rowCi((await consoleGet(c, '/api/overview')).json, A.main, 'c'), 'pass', 'cached before the job');
    const started = await consolePost(c, '/api/action/merge', { body: { project: projectIdOf(A.main), slug: 'c', kind: 'feature', confirm: true } });
    const job = await waitJob(c, jobIdOf(started.json.job), 8000);
    assert.strictEqual(job.state, 'done', JSON.stringify(job));
    assert.strictEqual(rowCi((await consoleGet(c, '/api/overview')).json, A.main, 'c'), 'fail', 'cache dropped at done');
  } finally {
    await stopConsole(c);
  }
});

test('AC-25 POST /api/action/queue runs tdd-flow queue-order with exactly {action, slug} in the main checkout of the project, the overview queue keeps the stored order and shows the move at once, edges answer 200 unchanged, a CLI refusal answers 409, an unknown project 404 and bad input 400 before the CLI', async () => {
  const A = queueRepo({ a: { depends: 'none' }, b: { depends: 'none' }, c: { depends: 'a' } });
  storeOrder(A.dir, ['b', 'a']);
  const mainA = fs.realpathSync(A.dir);
  const id = projectIdOf(mainA);
  const cliLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [mainA]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-'));
  const env = { ...fakeGh([]), ...fakeClaude([]) };
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000', TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, () => startConsole(outside, home));
  const url = '/api/action/queue';
  const queueOf = async () => (await consoleGet(c, '/api/overview')).json.projects[0].queue;
  const post = (body) => consolePost(c, url, { body });
  try {
    const pip = run(mainA, 'pipeline', {}, env).result.queue;
    const first = await queueOf();
    assert.deepStrictEqual(first.map((q) => q.slug), ['b', 'a', 'c'], 'the stored order, b before a');
    first.forEach((q, k) => assert.deepStrictEqual([q.slug, q.wave, q.why], [pip[k].slug, pip[k].wave, pip[k].why]));
    // Rejected before the CLI.
    for (const bad of [{ project: id, slug: 'a', action: 'sideways' }, { project: id, slug: 'a' }, { project: id, action: 'top' }, { project: id, slug: '../x', action: 'top' }, { project: id, slug: 'a', action: 'top', extra: 1 }]) {
      assert.strictEqual((await post(bad)).status, 400, JSON.stringify(bad));
    }
    assert.strictEqual((await post({ project: 'ffffffffffff', slug: 'a', action: 'top' })).status, 404);
    assert.deepStrictEqual(actionCalls(cliLog), [], 'a rejected request reaches no CLI');
    // The first of a wave moves nowhere: 200, the order is unchanged.
    for (const action of ['top', 'up']) {
      const r = await post({ project: id, slug: 'b', action });
      assert.strictEqual(r.status, 200, r.body);
    }
    assert.deepStrictEqual((await queueOf()).map((q) => q.slug), ['b', 'a', 'c']);
    // A move shows in the very next overview, whatever the gh knob says.
    const moved = await post({ project: id, slug: 'b', action: 'down' });
    assert.strictEqual(moved.status, 200, moved.body);
    assert.deepStrictEqual((await queueOf()).map((q) => q.slug), ['a', 'b', 'c']);
    const calls = actionCalls(cliLog);
    assert.deepStrictEqual(calls.map((x) => [x.cmd, x.cwd, x.input]), [
      ['queue-order', mainA, { action: 'top', slug: 'b' }], ['queue-order', mainA, { action: 'up', slug: 'b' }], ['queue-order', mainA, { action: 'down', slug: 'b' }],
    ]);
    // CLI refusals: the first error line, 409.
    const waits = await post({ project: id, slug: 'c', action: 'top' });
    assert.strictEqual(waits.status, 409, waits.body);
    assert.match(waits.body, /waits on a/);
    assert.ok(!waits.body.trim().includes('\n'), 'first line only');
    assert.strictEqual((await post({ project: id, slug: 'nope', action: 'top' })).status, 409);
  } finally {
    await stopConsole(c);
  }
});

test('AC-9 a finished queue-order action (success or CLI error) drops the gh cache of its project only, a rejected one drops none', async () => {
  const A = overviewRepo();
  const B = overviewRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-ghlog-'));
  const log = path.join(tmp, 'gh.log');
  const bucketFile = path.join(tmp, 'bucket');
  fs.writeFileSync(bucketFile, 'pass');
  const env = { TDD_FLOW_GH_BIN: bucketGh(log, bucketFile), ...fakeClaude([]) };
  const home = tmpHome();
  writeRegistry(home, [A.main, B.main]);
  const cliLog = path.join(tmp, 'cli.log');
  // The overview's reads only: queue-order itself runs one `gh pr list` (startPlan) in its project, so each CLI call is taken off that project's count.
  const ghCalls = (main) => readLog(log).filter((l) => l.startsWith(`${main}|pr list`)).length
    - actionCalls(cliLog).filter((x) => x.cwd === main).length;
  const c = await withEnvVars({ ...env, TDD_FLOW_HOME: home, TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000', TDD_FLOW_CONSOLE_CLI: loggingCli(cliLog) }, () => startConsole(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-plain-')), home));
  const post = (main, body) => consolePost(c, '/api/action/queue', { body: { project: projectIdOf(main), ...body } });
  try {
    assert.strictEqual(rowCi((await consoleGet(c, '/api/overview')).json, A.main, 'c'), 'pass');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [1, 1]);
    fs.writeFileSync(bucketFile, 'fail');
    assert.strictEqual((await post(A.main, { slug: 'a', action: 'sideways' })).status, 400);
    assert.strictEqual((await consolePost(c, '/api/action/queue', { body: { project: 'ffffffffffff', slug: 'a', action: 'top' } })).status, 404);
    assert.strictEqual(rowCi((await consoleGet(c, '/api/overview')).json, A.main, 'c'), 'pass', 'rejected requests drop no cache');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [1, 1]);
    // A finished action in A (the CLI refuses an unknown slug): A is read again at once, B is not.
    assert.strictEqual((await post(A.main, { slug: 'nope', action: 'top' })).status, 409);
    const after = (await consoleGet(c, '/api/overview')).json;
    assert.strictEqual(rowCi(after, A.main, 'c'), 'fail', 'A shows the new checks');
    assert.strictEqual(rowCi(after, B.main, 'c'), 'pass', 'B keeps its cache');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [2, 1]);
    // A successful action drops it again.
    fs.writeFileSync(bucketFile, 'pass');
    assert.strictEqual((await post(A.main, { slug: 'a', action: 'top' })).status, 200);
    assert.strictEqual(rowCi((await consoleGet(c, '/api/overview')).json, A.main, 'c'), 'pass');
    assert.deepStrictEqual([ghCalls(A.main), ghCalls(B.main)], [3, 1]);
  } finally {
    await stopConsole(c);
  }
});

/** Fake gh for `issues`: open issues, repository labels and PRs; logs every call. */
function issuesGh(log, { issues = [], labels = [], prs = [] } = {}) {
  return { TDD_FLOW_GH_BIN: fakeBin('gh', `printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  "issue list") cat <<'J'\n${JSON.stringify(issues)}\nJ\n;;
  "label list") echo '${JSON.stringify(labels.map((name) => ({ name })))}' ;;
  "pr list") echo '${JSON.stringify(prs)}' ;;
  *) echo "unexpected: gh $*" >&2; exit 1 ;;
esac`), ...fakeClaude([]) };
}
const issuesLog = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gh-log-')), 'gh.log');
const ghIssue = (number, body = '', labels = [], title = `Issue ${number}`) => ({ number, title, url: `https://github.com/o/r/issues/${number}`, labels: labels.map((name) => ({ name })), body });
const issueUrl = (n) => `https://github.com/o/r/issues/${n}`;
/** A queue repo on GitHub whose specs have the given Source and title: {slug: [source, title]}. */
function issuesRepo(sources) {
  const r = queueRepo(Object.fromEntries(Object.keys(sources).map((s) => [s, { depends: 'none' }])));
  r.g('remote', 'add', 'origin', 'https://github.com/o/r.git');
  for (const [slug, [source, title]] of Object.entries(sources)) {
    r.write(`.tdd-flow/features/${slug}/spec.md`, r.read(`.tdd-flow/features/${slug}/spec.md`).replace(/^# .*/, `# ${title}`).replace('- Slug:', `- Source: ${source}\n- Slug:`));
  }
  r.g('commit', '-qam', 'sources');
  return r;
}

test('AC-1 issues lists open issues without a spec, in ascending number, with the repository labels, and reads only', () => {
  const { dir } = issuesRepo({ a: [issueUrl(10), 'A'], followups: ['prompt', 'Fixes from #12 and #13'] });
  const issues = [ghIssue(30, '', ['bug']), ghIssue(1, '## Children\n| #2 |', [], 'Web'), ghIssue(2, '', [], 'EPIC: Backend'), ghIssue(3, '', [], 'Roadmap 2026'),
    ghIssue(10), ghIssue(12), ghIssue(13), ghIssue(20), ghIssue(4, '', [], 'epic web')];
  const log = issuesLog();
  const r = run(dir, 'issues', {}, issuesGh(log, { issues, labels: ['bug', 'Later'] }));
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.issues, [
    { number: 20, title: 'Issue 20', url: issueUrl(20), labels: [], group: 'now', waitsOn: [] },
    { number: 30, title: 'Issue 30', url: issueUrl(30), labels: ['bug'], group: 'now', waitsOn: [] },
  ]);
  assert.deepStrictEqual(r.result.labels, ['bug', 'Later']);
  assert.ok(!readLog(log).some((l) => /^(issue (edit|create|comment|close)|label (create|edit|delete))/.test(l)), 'reads only');
});

test('AC-2 issues takes as dependencies exactly the references after Depends on, inline, in a sentence or in a section', () => {
  const { dir } = issuesRepo({ a: [issueUrl(10), 'A'] });
  const issues = [ghIssue(1, '## Children\n#21', [], 'Web'), ghIssue(20), ghIssue(31), ghIssue(60),
    ghIssue(21, '**Epic:** #1 · **Depends on:** #20 (16a) · **Blocks:** #60. See #31.'),
    ghIssue(22, 'Depends on #20 and a. Also #31.'),
    ghIssue(23, '## Depends on\n\n- #20\n- a\n\n## Scope\n#31'),
    ghIssue(24, '| D1 | depends on #20 |'),
    ghIssue(25, 'Depends on #25 and #20.')];
  const r = run(dir, 'issues', {}, issuesGh(issuesLog(), { issues }));
  assert.strictEqual(r.ok, true, r.error);
  const refs = Object.fromEntries(r.result.issues.map((i) => [i.number, i.waitsOn.map((w) => w.ref)]));
  assert.deepStrictEqual(refs, { 20: [], 21: ['#20'], 22: ['#20', 'a'], 23: ['#20', 'a'], 24: [], 25: ['#20'], 31: [], 60: [] });
});

test('AC-3 issues puts issues with an undone dependency or the label later in later, listing only the undone dependencies', () => {
  const { dir } = issuesRepo({ a: [issueUrl(10), 'A'], done: [issueUrl(11), 'Done'], b: ['prompt', 'B'] });
  const issues = [ghIssue(10), ghIssue(11), ghIssue(20),
    ghIssue(30, 'Depends on #98.'), ghIssue(31, 'Depends on done.'), ghIssue(32, 'Depends on #20, #98, a, done.'),
    ghIssue(33, '', ['LATER']), ghIssue(34, '', ['later']), ghIssue(35, '', ['Later', 'bug']),
    ghIssue(36, 'Depends on b.'), ghIssue(37, 'Depends on #11.'), ghIssue(38, 'Depends on #10.')];
  const r = run(dir, 'issues', {}, issuesGh(issuesLog(), { issues, prs: [pr('done', 'MERGED', 4)] }));
  assert.strictEqual(r.ok, true, r.error);
  const by = Object.fromEntries(r.result.issues.map((i) => [i.number, [i.group, i.waitsOn]]));
  assert.deepStrictEqual(by, {
    20: ['now', []], 30: ['now', []], 31: ['now', []],
    32: ['later', [{ ref: '#20', url: issueUrl(20) }, { ref: 'a', url: issueUrl(10) }]],
    33: ['later', []], 34: ['later', []], 35: ['later', []],
    36: ['later', [{ ref: 'b', url: '' }]], 37: ['now', []], 38: ['later', [{ ref: '#10', url: issueUrl(10) }]],
  });
});

/** Fake `gh` for issue-labels: `label list` prints `first`, then `later` (after a failed create); `label create` succeeds or fails; every call is logged. */
function labelsGh(log, { first, later = first, createFails = false }) {
  const n = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gh-n-')), 'n');
  const names = (l) => JSON.stringify(l.map((name) => ({ name })));
  return { TDD_FLOW_GH_BIN: fakeBin('gh', `printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  "label list") echo x >> '${n}'; if [ "$(wc -l < '${n}')" -gt 1 ]; then echo '${names(later)}'; else echo '${names(first)}'; fi ;;
  "label create") ${createFails ? 'echo "gh: could not create" >&2; exit 1' : 'exit 0'} ;;
  "issue edit") exit 0 ;;
  *) echo "unexpected: gh $*" >&2; exit 1 ;;
esac`) };
}

test('AC-4 issue-labels creates a missing label, uses the stored spelling, edits once, and never edits or calls gh on a failure', () => {
  const { dir } = repo();
  const lines = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const calls = (log, sub) => lines(log).filter((l) => l.startsWith(sub));

  // happy path: "Brand New" is created, "bug" is used as stored ("Bug"), one edit sets everything
  let log = issuesLog();
  let r = run(dir, 'issue-labels', { number: 7, add: ['Brand New', 'bug'], remove: ['old'] }, labelsGh(log, { first: ['Bug', 'old'] }));
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result, { number: 7, added: ['Brand New', 'Bug'], removed: ['old'], created: ['Brand New'] });
  assert.strictEqual(calls(log, 'label create').length, 1);
  assert.match(calls(log, 'label create')[0], /Brand New/);
  assert.strictEqual(calls(log, 'issue edit').length, 1);
  assert.ok(lines(log).findIndex((l) => l.startsWith('label create')) < lines(log).findIndex((l) => l.startsWith('issue edit')));

  // the create fails but the second read finds the label (other letter case): used as stored, not created, issue edited
  log = issuesLog();
  r = run(dir, 'issue-labels', { number: 7, add: ['fresh'], remove: [] }, labelsGh(log, { first: [], later: ['Fresh'], createFails: true }));
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result, { number: 7, added: ['Fresh'], removed: [], created: [] });
  assert.strictEqual(calls(log, 'issue edit').length, 1);

  // the create fails and the label is still missing: gh's error, no edit
  log = issuesLog();
  r = run(dir, 'issue-labels', { number: 7, add: ['fresh'], remove: [] }, labelsGh(log, { first: [], createFails: true }));
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /could not create/);
  assert.strictEqual(calls(log, 'issue edit').length, 0);

  // invalid input: refused without any gh call
  for (const input of [{ number: 0, add: ['a'] }, { number: 1.5, add: ['a'] }, { number: 7, add: [], remove: [] }, { number: 7, add: [' '] },
    { number: 7, add: ['x'.repeat(51)] }, { number: 7, add: ['-a'] }, { number: 7, add: ['a,b'] }, { number: 7, remove: ['a"b'] }, { number: 7, add: ['a\nb'] }]) {
    log = issuesLog();
    r = run(dir, 'issue-labels', input, labelsGh(log, { first: [] }));
    assert.strictEqual(r.ok, false, JSON.stringify(input));
    assert.deepStrictEqual(lines(log), [], JSON.stringify(input));
  }
});

// ---- Issues API (AC-5, AC-6) ----

/** Node stub for TDD_FLOW_CONSOLE_CLI: logs {cwd, cmd, input}; `issues` fails in the cwd names of failFor, else answers canned issues; `issue-labels` fails for number 13 and takes 700 ms for number 5; any other command runs the real CLI. */
function issuesCli(log, failFor = []) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-stub-')), 'cli.cjs');
  fs.writeFileSync(f, `const fs = require('fs'); const { spawnSync } = require('child_process');
const input = fs.readFileSync(0, 'utf8'); const cwd = fs.realpathSync(process.cwd()); const cmd = process.argv[2];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd, cmd, input: input ? JSON.parse(input) : null }) + '\\n');
const out = (o, code) => { process.stdout.write(JSON.stringify(o) + '\\n'); process.exit(code); };
if (cmd === 'issues') {
  if (${JSON.stringify(failFor)}.includes(require('path').basename(cwd))) out({ ok: false, error: 'issues exploded\\nsecond line' }, 1);
  out({ ok: true, result: { issues: [{ number: 7, title: 'Seven', url: 'u', labels: [], group: 'now', waitsOn: [] }], labels: ['later'] } }, 0);
}
if (cmd === 'issue-labels') {
  const n = JSON.parse(input).number;
  if (n === 13) out({ ok: false, error: 'label exploded\\nsecond line' }, 1);
  setTimeout(() => out({ ok: true, result: { number: n, added: ['later'], removed: [], created: [] } }, 0), n === 5 ? 700 : 0);
} else {
  const r = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { input, encoding: 'utf8' });
  process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status);
}
`);
  return f;
}
const countCmd = (log, cmd, cwd) => readLog(log).map((l) => JSON.parse(l)).filter((x) => x.cmd === cmd && (!cwd || x.cwd === cwd)).length;
/** A raw GET with explicit headers (no token by default), resolves the status. */
function rawGet(c, p, headers) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: c.port, path: p, method: 'GET', headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end();
  });
}

test('AC-5 GET /api/issues answers {projects} with issues and labels of a readable project and the reason of a missing or failing one, runs issues once per readable project for two requests within the refresh time, and never for overview, live events or a 403', async () => {
  const A = queueRepo({ a: { depends: 'none' } });
  const B = queueRepo({ b: { depends: 'none' } });
  const mainA = fs.realpathSync(A.dir);
  const mainB = fs.realpathSync(B.dir);
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gone-')), 'gone');
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [mainA, mainB, missing]);
  const env = { TDD_FLOW_GH_BIN: fakeBin('gh', 'echo "[]"'), ...fakeClaude([]) };
  const c = await consoleOf({ ...env, TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000', TDD_FLOW_CONSOLE_CLI: issuesCli(log, [path.basename(mainB)]) }, home);
  try {
    assert.strictEqual((await consoleGet(c, '/api/overview')).status, 200);
    assert.strictEqual(await rawGet(c, '/api/issues', { Host: `127.0.0.1:${c.port}` }), 403, 'no token');
    assert.strictEqual(await rawGet(c, '/api/issues', { Host: 'evil.test', 'X-Console-Token': c.token }), 403, 'foreign Host');
    assert.strictEqual(countCmd(log, 'issues'), 0, 'overview and refused requests run no issues');
    const first = await consoleGet(c, '/api/issues');
    const second = await consoleGet(c, '/api/issues');
    assert.strictEqual(first.status, 200, first.body);
    assert.deepStrictEqual(second.json, first.json);
    const byName = Object.fromEntries(first.json.projects.map((p) => [p.name, p]));
    assert.deepStrictEqual(byName[path.basename(mainA)], { id: projectIdOf(mainA), name: path.basename(mainA), issues: [{ number: 7, title: 'Seven', url: 'u', labels: [], group: 'now', waitsOn: [] }], labels: ['later'] });
    assert.deepStrictEqual(Object.keys(byName[path.basename(mainB)]).sort(), ['id', 'name', 'reason']);
    assert.match(byName[path.basename(mainB)].reason, /issues exploded/);
    assert.strictEqual(typeof byName.gone.reason, 'string');
    assert.ok(byName.gone.reason);
    assert.deepStrictEqual([countCmd(log, 'issues', mainA), countCmd(log, 'issues', mainB), countCmd(log, 'issues', missing)], [1, 1, 0]);
  } finally {
    await stopConsole(c);
  }
});

test('AC-6 POST /api/action/issue-labels runs issue-labels in the project and answers 200 with its result, drops only the issues cache, answers 409 with the CLI first line, 400/404/403 without the CLI, and 409 for a second change of the same issue while one runs', async () => {
  const A = queueRepo({ a: { depends: 'none' } });
  const mainA = fs.realpathSync(A.dir);
  const id = projectIdOf(mainA);
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-cli-log-')), 'cli.log');
  const home = tmpHome();
  writeRegistry(home, [mainA]);
  const env = { TDD_FLOW_GH_BIN: fakeBin('gh', 'echo "[]"'), ...fakeClaude([]) };
  const c = await consoleOf({ ...env, TDD_FLOW_CONSOLE_GH_REFRESH_MS: '60000', TDD_FLOW_CONSOLE_CLI: issuesCli(log) }, home);
  const url = '/api/action/issue-labels';
  const good = { project: id, number: 7, add: ['later'], remove: [] };
  try {
    assert.strictEqual((await consoleGet(c, '/api/overview')).status, 200);
    assert.strictEqual((await consoleGet(c, '/api/issues')).status, 200);
    const pipelines = countCmd(log, 'pipeline');
    assert.ok(pipelines > 0, 'pipeline cached by the overview');
    // Rejected before the CLI.
    for (const bad of [{ ...good, number: 0 }, { ...good, number: 1.5 }, { ...good, number: '7' }, { ...good, add: 'later' }, { ...good, add: [' '] }, { ...good, remove: [3] }, { ...good, add: [], remove: [] }, { ...good, add: undefined, remove: undefined }]) {
      assert.strictEqual((await consolePost(c, url, { body: bad })).status, 400, JSON.stringify(bad));
    }
    assert.strictEqual((await consolePost(c, url, { body: { ...good, project: 'ffffffffffff' } })).status, 404);
    assert.strictEqual((await consolePost(c, url, { body: good, origin: 'http://evil.test' })).status, 403);
    assert.strictEqual(await rawGet(c, url, { Host: `127.0.0.1:${c.port}` }), 403, 'no token');
    assert.strictEqual(countCmd(log, 'issue-labels'), 0, 'no CLI call for a rejected request');
    // A valid request.
    const ok = await consolePost(c, url, { body: good });
    assert.strictEqual(ok.status, 200, ok.body);
    assert.deepStrictEqual(ok.json, { number: 7, added: ['later'], removed: [], created: [] });
    assert.deepStrictEqual(readLog(log).map((l) => JSON.parse(l)).filter((x) => x.cmd === 'issue-labels').map((x) => [x.cwd, x.input]), [[mainA, { number: 7, add: ['later'], remove: [] }]]);
    assert.strictEqual((await consoleGet(c, '/api/issues')).status, 200);
    assert.strictEqual(countCmd(log, 'issues'), 2, 'issues read again');
    assert.strictEqual((await consoleGet(c, '/api/overview')).status, 200);
    assert.strictEqual(countCmd(log, 'pipeline'), pipelines, 'no new pipeline read');
    // A CLI error.
    const failed = await consolePost(c, url, { body: { ...good, number: 13 } });
    assert.strictEqual(failed.status, 409);
    assert.match(failed.body, /label exploded/);
    assert.ok(!failed.body.trim().includes('\n'), 'first line only');
    // The same issue twice at once.
    const slow = consolePost(c, url, { body: { ...good, number: 5 } });
    await sleep(250);
    assert.strictEqual((await consolePost(c, url, { body: { ...good, number: 5 } })).status, 409);
    assert.strictEqual((await slow).status, 200);
  } finally {
    await stopConsole(c);
  }
});

// ---------- per-area passes (T-1) ----------
/** Repo with areas a/, b/ (and c/ when withC) whose commands count their runs in files; a/x.ts, b/y.ts, c/z.ts committed on main. */
function passRepo({ withC = false, inputs = '' } = {}) {
  const r = repo();
  const marks = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-marks-'));
  const cmd = (n) => `node -e "require('fs').appendFileSync('${path.join(marks, n)}','x')"`;
  r.runs = (n) => (fs.existsSync(path.join(marks, n)) ? fs.readFileSync(path.join(marks, n), 'utf8').length : 0);
  r.cmd = cmd;
  r.stack = (a = cmd('a'), b = cmd('b')) => r.write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\n' +
    `- test area (a/): \`${a}\`\n- test area (b/): \`${b}\`\n` + (withC ? `- test area (c/): \`${cmd('c')}\`\n` : '') + inputs + 'default branch: main\n');
  r.stack();
  r.write('a/x.ts', 'x\n');
  r.write('b/y.ts', 'y\n');
  r.write('b/schema.d.ts', 's\n');
  r.write('b/shared/s.ts', 's\n');
  r.write('c/z.ts', 'z\n');
  r.g('add', 'a', 'b', 'c');
  r.g('commit', '-qm', 'areas');
  r.g('switch', '-q', '-c', 'feature/x');
  r.suite = () => run(r.dir, 'suite', {}).result;
  return r;
}

test('AC-1 a gate runs only the areas whose inputs changed and answers the others from their pass', () => {
  const r = passRepo({ withC: true });
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  assert.strictEqual(r.suite().pass, true);
  r.write('b/y.ts', 'y3\n');
  const res = r.suite();
  assert.deepStrictEqual([res.command, res.cachedAreas, res.areas, res.pass], [r.cmd('b'), ['a/'], ['a/', 'b/'], true]);
  assert.strictEqual(r.runs('a'), 1);
  assert.strictEqual(res.cached, false);
  assert.strictEqual(r.suite().cached, true);
});

test('AC-2 Markdown outside every area does not need a new run of the areas; a changed area command runs that area only', () => {
  const r = passRepo();
  r.write('a/x.ts', 'x2\n');
  assert.strictEqual(r.suite().command, r.cmd('a'));
  r.write('CHANGELOG.md', 'c\n');
  r.write('.tdd-flow/features/12-csv/tdd-log.md', 'log\n');
  const res = r.suite();
  assert.deepStrictEqual([res.cached, r.runs('a'), r.runs('b')], [true, 1, 0]);
  r.stack(r.cmd('a2'));
  const changed = r.suite();
  assert.deepStrictEqual([changed.command, r.runs('a2'), r.runs('b')], [r.cmd('a2'), 1, 0]);
});

test('AC-3 declared extra inputs put both areas in scope; the inputs line is no test area line', () => {
  const r = passRepo({ withC: true, inputs: 'test area inputs (a/): `b/schema.d.ts`, `b/shared/`\n' });
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  assert.deepStrictEqual(r.suite().areas, ['a/', 'b/']);
  const { stackAreas } = require('../hooks/scripts/push-gate.cjs');
  assert.deepStrictEqual(stackAreas(r.dir).map((a) => a.prefix), ['a/', 'b/', 'c/']);
  r.write('b/schema.d.ts', 's2\n');
  const schema = r.suite();
  assert.deepStrictEqual([schema.command, schema.areas], [`(${r.cmd('a')}) && (${r.cmd('b')})`, ['a/', 'b/']]);
  r.write('b/shared/new.ts', 'n\n');
  assert.strictEqual(r.suite().command, `(${r.cmd('a')}) && (${r.cmd('b')})`);
  r.write('b/y.ts', 'y3\n');
  assert.strictEqual(r.suite().command, r.cmd('b'));
  assert.strictEqual(r.runs('c'), 0);
});

test('EC-1 without test area lines the command, fields and cache are as before', () => {
  const { dir, write } = repo();
  write('CHANGELOG.md', 'c\n');
  const first = run(dir, 'suite', {}).result;
  assert.deepStrictEqual({ ...first, summary: undefined }, { ran: true, pass: true, command: 'node -e 0', cached: false, summary: undefined });
  write('CHANGELOG.md', 'd\n');
  const second = run(dir, 'suite', {}).result;
  assert.deepStrictEqual([second.cached, second.areas, second.cachedAreas], [false, undefined, undefined]);
  assert.strictEqual(run(dir, 'suite', {}).result.cached, true);
});

test('EC-4 the area passes are still found after 25 other commands passed', () => {
  const r = passRepo({ withC: true }); // c/ stays untouched, so the scope is not the whole suite
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  r.suite();
  for (let i = 0; i < 25; i++) spawnSync(process.execPath, [CLI, 'test', '--', `node -e ${i}`], { cwd: r.dir, encoding: 'utf8' });
  r.write('b/y.ts', 'y3\n');
  const res = r.suite();
  assert.deepStrictEqual([res.command, res.cachedAreas], [r.cmd('b'), ['a/']]);
});

test('EC-5 a file in two nested areas is an input of both', () => {
  const r = repo();
  const marks = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-marks-'));
  const cmd = (n) => `node -e "require('fs').appendFileSync('${path.join(marks, n)}','x')"`;
  const runs = (n) => (fs.existsSync(path.join(marks, n)) ? fs.readFileSync(path.join(marks, n), 'utf8').length : 0);
  r.write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\n' +
    `- test area (apps/): \`${cmd('apps')}\`\n- test area (apps/web/): \`${cmd('web')}\`\n- test area (c/): \`${cmd('c')}\`\ndefault branch: main\n`);
  for (const f of ['apps/api.ts', 'apps/web/w.ts', 'c/z.ts']) r.write(f, 'v1\n');
  r.g('add', 'apps', 'c');
  r.g('commit', '-qm', 'areas');
  r.g('switch', '-q', '-c', 'feature/x');
  r.write('apps/api.ts', 'v2\n');
  r.write('c/z.ts', 'v2\n');
  assert.strictEqual(run(r.dir, 'suite', {}).result.pass, true);
  r.write('apps/web/w.ts', 'v2\n');
  const res = run(r.dir, 'suite', {}).result;
  assert.deepStrictEqual([res.command, runs('apps'), runs('web'), runs('c')], [`(${cmd('apps')}) && (${cmd('web')})`, 2, 1, 1]);
});

test('EC-6 a test area inputs line naming no test area counts for every area; a path without a file is no error', () => {
  const r = passRepo({ withC: true, inputs: 'test area inputs (zz/): `b/schema.d.ts`, `nothing/here.ts`\n' });
  r.write('a/x.ts', 'x2\n');
  assert.strictEqual(r.suite().pass, true);
  r.write('b/schema.d.ts', 's2\n');
  const res = r.suite();
  // All three areas need a run, so the whole suite runs once (AC-1); without the stray line only b/ would run.
  assert.deepStrictEqual([res.pass, res.command, res.areas, res.cachedAreas], [true, 'node -e 0', undefined, undefined]);
  assert.deepStrictEqual([r.runs('a'), r.runs('b'), r.runs('c')], [1, 0, 0]);
});

test('EC-7 an older cache file holds no area passes, so the areas run', () => {
  const r = passRepo({ withC: true }); // c/ stays untouched, so the scope is not the whole suite
  const gitDir = path.resolve(r.dir, execFileSync('git', ['rev-parse', '--git-path', 'tdd-flow-test-cache'], { cwd: r.dir, encoding: 'utf8' }).trim());
  fs.writeFileSync(gitDir, JSON.stringify({ entries: [{ key: 'old', summary: 'x' }] }) + '\n');
  fs.writeFileSync(path.join(path.dirname(gitDir), 'tdd-flow-area-passes'), JSON.stringify({ entries: [{ key: 'old' }] }) + '\n');
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  const res = r.suite();
  assert.deepStrictEqual([res.pass, res.cachedAreas, res.cached, r.runs('a'), r.runs('b')], [true, undefined, false, 1, 1]);
});

test('a same-size edit in the second of the last index write is no cached pass', () => {
  const r = repo();
  const file = path.join(r.dir, 'same.txt');
  const index = path.join(r.dir, '.git', 'index');
  const at = Math.floor(Date.now() / 1000) - 60;
  const stamp = () => { for (const f of [file, index]) fs.utimesSync(f, at, at); };
  r.g('config', 'core.trustctime', 'false'); // size and time are then all git compares
  r.write('same.txt', 'v1\n');
  fs.utimesSync(file, at, at);
  r.g('add', 'same.txt');
  stamp();
  assert.strictEqual(run(r.dir, 'suite', {}).result.cached, false);
  stamp();
  assert.strictEqual(run(r.dir, 'suite', {}).result.cached, true);
  fs.writeFileSync(file, 'v2\n');
  stamp();
  assert.strictEqual(run(r.dir, 'suite', {}).result.cached, false);
});

test('EC-11 only Markdown outside every area changed: the whole suite runs as test command (all) and the areas do not', () => {
  const r = passRepo();
  r.write('CHANGELOG.md', 'c\n');
  const res = r.suite();
  assert.deepStrictEqual([res.command, res.areas, res.cachedAreas, res.cached, r.runs('a'), r.runs('b')], ['node -e 0', undefined, undefined, false, 0, 0]);
  assert.strictEqual(r.suite().cached, true);
});

test('AC-1 when every area is in scope and needs a run, test command (all) runs once instead of the area commands', () => {
  const r = passRepo();
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  const res = r.suite();
  assert.deepStrictEqual([res.command, res.areas, res.pass], ['node -e 0', undefined, true]);
  assert.deepStrictEqual([r.runs('a'), r.runs('b')], [0, 0]);
});

test('AC-3 with only two areas a declared input change runs test command (all)', () => {
  const r = passRepo({ inputs: 'test area inputs (a/): `b/schema.d.ts`, `b/shared/`\n' });
  r.write('a/x.ts', 'x2\n');
  assert.strictEqual(r.suite().command, r.cmd('a'));
  r.write('b/schema.d.ts', 's2\n');
  const res = r.suite();
  assert.deepStrictEqual([res.command, res.areas, res.pass], ['node -e 0', undefined, true]);
  assert.deepStrictEqual([r.runs('a'), r.runs('b')], [1, 0]);
});

// ---------- per-area passes (T-2) ----------
test('AC-4 each area keeps its own result: a passing area is not run again after a failing one, the repeat runs only the failing area', () => {
  const r = passRepo({ withC: true });
  const bFail = `${r.cmd('b')} && ! grep -q bad b/y.ts`;
  r.stack(r.cmd('a'), bFail);
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'bad\n');
  const first = r.suite();
  assert.deepStrictEqual([first.pass, first.command], [false, `(${r.cmd('a')}) && (${bFail})`]);
  assert.deepStrictEqual([r.runs('a'), r.runs('b'), r.runs('c')], [1, 2, 0]);
  r.write('b/y.ts', 'good\n');
  const second = r.suite();
  assert.deepStrictEqual([second.pass, second.command], [true, bFail]);
  assert.deepStrictEqual([r.runs('a'), r.runs('b'), r.runs('c')], [1, 3, 0]);
  // Must not: with the cache off, no pass can be recorded; the passing area still starts once in a suite run.
  const off = passRepo({ withC: true });
  off.stack(off.cmd('a'), `${off.cmd('b')} && ! grep -q bad b/y.ts`);
  off.write('a/x.ts', 'x2\n');
  off.write('b/y.ts', 'bad\n');
  const res = run(off.dir, 'suite', {}, { TDD_FLOW_TEST_CACHE: 'off' }).result;
  assert.strictEqual(res.pass, false);
  assert.deepStrictEqual([off.runs('a'), off.runs('b')], [1, 2]);
});

test('AC-5 a pass of test command (all) counts for every area; passes of areas never stand in for it', () => {
  const r = passRepo();
  const all = r.cmd('all');
  r.write('.tdd-flow/stack.md', `test command (all): \`${all}\`\n- test area (a/): \`${r.cmd('a')}\`\n- test area (b/): \`${r.cmd('b')}\`\ndefault branch: main\n`);
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  const t = (cmd) => spawnSync(process.execPath, [CLI, 'test', '--', cmd], { cwd: r.dir, encoding: 'utf8' }).stdout;
  assert.match(t(all), /^PASS \(exit 0\)/);
  const res = r.suite();
  assert.deepStrictEqual([res.pass, res.cached, r.runs('all'), r.runs('a'), r.runs('b')], [true, true, 1, 0, 0]);
  // Must not: area passes do not answer for the full suite.
  const o = passRepo();
  o.write('.tdd-flow/stack.md', `test command (all): \`${o.cmd('all')}\`\n- test area (a/): \`${o.cmd('a')}\`\n- test area (b/): \`${o.cmd('b')}\`\ndefault branch: main\n`);
  o.write('a/x.ts', 'x2\n');
  assert.strictEqual(o.suite().command, o.cmd('a'));
  assert.strictEqual(run(o.dir, 'test-cached', {}).result.cached, false);
  const full = spawnSync(process.execPath, [CLI, 'test', '--', o.cmd('all')], { cwd: o.dir, encoding: 'utf8' }).stdout;
  assert.match(full, /^PASS \(exit 0\)/);
  assert.strictEqual(o.runs('all'), 1);
});

test('EC-2 with the cache off, or in a repo with submodules, no area pass is read or recorded: the gates run the areas every time', () => {
  const off = passRepo({ withC: true });
  off.write('a/x.ts', 'x2\n');
  off.write('b/y.ts', 'y2\n');
  const env = { TDD_FLOW_TEST_CACHE: 'off' };
  run(off.dir, 'suite', {}, env);
  const second = run(off.dir, 'suite', {}, env).result;
  assert.deepStrictEqual([second.cached, second.command, off.runs('a'), off.runs('b')], [false, `(${off.cmd('a')}) && (${off.cmd('b')})`, 2, 2]);
  const sub = passRepo({ withC: true });
  fs.appendFileSync(path.join(sub.dir, '.git/info/exclude'), '.gitmodules\n');
  sub.write('.gitmodules', '');
  sub.write('a/x.ts', 'x2\n');
  sub.write('b/y.ts', 'y2\n');
  sub.suite();
  const again = sub.suite();
  assert.deepStrictEqual([again.cached, again.command, sub.runs('a'), sub.runs('b')], [false, `(${sub.cmd('a')}) && (${sub.cmd('b')})`, 2, 2]);
});

test('EC-3 an area run that fails or changes a file outside .tdd-flow/ records no pass for it', () => {
  const w = passRepo({ withC: true });
  const writer = `${w.cmd('a')} && node -e "require('fs').appendFileSync('a/gen.txt','x')"`;
  w.stack(writer, w.cmd('b'));
  w.write('a/x.ts', 'x2\n');
  assert.strictEqual(w.suite().pass, true);
  const second = w.suite();
  assert.deepStrictEqual([second.cached, second.command, w.runs('a')], [false, writer, 2]);
  const f = passRepo({ withC: true });
  const bad = `${f.cmd('b')} && exit 1`;
  f.stack(f.cmd('a'), bad);
  f.write('b/y.ts', 'y2\n');
  assert.strictEqual(f.suite().pass, false);
  assert.strictEqual(f.suite().pass, false);
  assert.strictEqual(f.runs('b'), 4);
});

// ---------- chains of areas over several calls (T-2) ----------
function chainCalls(r, env) {
  const res = [];
  let cur = run(r.dir, 'suite', {}, { TDD_FLOW_CALL_MS: '300', ...env }).result;
  res.push(cur);
  for (let i = 0; i < 40 && cur.running; i++) {
    cur = run(r.dir, 'suite', {}, { TDD_FLOW_CALL_MS: '300', ...env }).result;
    res.push(cur);
  }
  return res;
}
const SLOW = `node -e "setTimeout(() => {}, 1500)"`;

test('AC-4 Must not: with the cache off, a chain of areas over several calls starts a passed area only once', () => {
  const r = passRepo({ withC: true });
  r.stack(r.cmd('a'), `${r.cmd('b')} && ${SLOW}`);
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  const calls = chainCalls(r, { TDD_FLOW_TEST_CACHE: 'off' });
  assert.ok(calls.length > 1, 'the chain spans several calls');
  assert.deepStrictEqual([calls[calls.length - 1].pass, r.runs('a'), r.runs('b')], [true, 1, 1]);
});

test('R1-1 an area that rewrites a file records no pass, yet the chain over several calls does not start it again', () => {
  const r = passRepo({ withC: true });
  const writer = `${r.cmd('a')} && node -e "require('fs').appendFileSync('a/gen.txt','x')"`;
  r.stack(writer, `${r.cmd('b')} && ${SLOW}`);
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  const calls = chainCalls(r, {});
  assert.ok(calls.length > 1, 'the chain spans several calls');
  assert.deepStrictEqual([calls[calls.length - 1].pass, r.runs('a'), r.runs('b')], [true, 1, 1]);
});

test('R1-2 with the cache off and three areas of which two changed, a slow last area does not make the first area start again on the continuing call', () => {
  const r = passRepo({ withC: true });
  r.write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\n' +
    `- test area (a/): \`${r.cmd('a')}\`\n- test area (b/): \`${r.cmd('b')}\`\n- test area (c/): \`${r.cmd('c')} && ${SLOW}\`\ndefault branch: main\n`);
  r.write('a/x.ts', 'x2\n');
  r.write('c/z.ts', 'z2\n');
  const calls = chainCalls(r, { TDD_FLOW_TEST_CACHE: 'off' });
  assert.ok(calls.length > 1, 'the chain spans several calls');
  assert.deepStrictEqual([calls[calls.length - 1].pass, r.runs('a'), r.runs('b'), r.runs('c')], [true, 1, 0, 1]);
});

/** passRepo whose `test command (all)` is a counted command too (runs('all')), with areas a/, b/ and an untouched c/. */
function baselineRepo() {
  const r = passRepo({ withC: true });
  const all = r.cmd('all');
  r.stackWith = (a = r.cmd('a')) => r.write('.tdd-flow/stack.md', `test command (all): \`${all}\`\n- test area (a/): \`${a}\`\n- test area (b/): \`${r.cmd('b')}\`\n- test area (c/): \`${r.cmd('c')}\`\ndefault branch: main\n`);
  r.stackWith();
  r.plan = () => run(r.dir, 'plan', {}).result;
  r.counts = () => [r.runs('all'), r.runs('a'), r.runs('b'), r.runs('c')];
  return r;
}

test('AC-6 the first baseline runs test command (all) although every area has a pass; a restart or a base that moved on does not run it again', () => {
  const r = baselineRepo();
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  assert.strictEqual(r.suite().pass, true);
  assert.deepStrictEqual(r.counts(), [0, 1, 1, 0]);
  const first = r.plan();
  assert.deepStrictEqual([first.baselinePass, r.counts()], [true, [1, 1, 1, 0]]);
  // Must not: a new process (run() starts one per call) or a moved base branch runs the full suite again.
  r.g('add', '-A');
  r.g('commit', '-qm', 'task');
  r.g('switch', '-q', 'main');
  r.write('other.txt', 'o\n');
  r.g('add', 'other.txt');
  r.g('commit', '-qm', 'main moved');
  r.g('switch', '-q', 'feature/x');
  const again = r.plan();
  assert.deepStrictEqual([again.baselinePass, r.counts()], [true, [1, 1, 1, 0]]);
});

test('AC-6 a changed test command (all) runs the full suite again at the next baseline', () => {
  const r = baselineRepo();
  r.write('a/x.ts', 'x2\n');
  assert.strictEqual(r.suite().pass, true);
  assert.strictEqual(r.plan().baselinePass, true);
  assert.deepStrictEqual(r.counts(), [1, 1, 0, 0]);
  const stack = fs.readFileSync(path.join(r.dir, '.tdd-flow/stack.md'), 'utf8');
  r.write('.tdd-flow/stack.md', stack.replace(/test command \(all\): `([^`]*)`/, 'test command (all): `$1 && node -e 0`'));
  assert.strictEqual(r.plan().baselinePass, true);
  assert.strictEqual(r.runs('all'), 2);
});

test('R1-1 AC-6 a base branch merged into the branch makes the next baseline run test command (all) again', () => {
  const r = baselineRepo();
  r.write('a/x.ts', 'x2\n');
  assert.strictEqual(r.suite().pass, true);
  assert.strictEqual(r.plan().baselinePass, true);
  assert.strictEqual(r.runs('all'), 1);
  r.g('add', '-A');
  r.g('commit', '-qm', 'task');
  r.g('switch', '-q', 'main');
  r.write('other.txt', 'o\n');
  r.g('add', 'other.txt');
  r.g('commit', '-qm', 'main moved');
  r.g('switch', '-q', 'feature/x');
  r.g('merge', '-q', '--no-edit', 'main');
  assert.strictEqual(r.plan().baselinePass, true);
  assert.strictEqual(r.runs('all'), 2);
});

test('AC-7 a later baseline starts no test command when only passed areas changed; a changed area runs alone, its failure fails the baseline', () => {
  const r = baselineRepo();
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  r.suite();
  assert.strictEqual(r.plan().baselinePass, true);
  assert.strictEqual(r.runs('all'), 1);
  // A task that changed only b/: its gate passed, it was committed.
  r.write('b/y.ts', 'y3\n');
  assert.strictEqual(r.suite().pass, true);
  r.g('add', '-A');
  r.g('commit', '-qm', 'T-1');
  const next = r.plan();
  assert.deepStrictEqual([next.baselinePass, r.counts()], [true, [1, 1, 2, 0]]);
  assert.match(next.baselineSummary, /earlier pass/i);
  // One area changed since its last pass: only that area runs.
  r.write('a/x.ts', 'x3\n');
  const one = r.plan();
  assert.deepStrictEqual([one.baselinePass, r.counts()], [true, [1, 2, 2, 0]]);
  // Its failure fails the baseline, with its output.
  r.stackWith(`node -e "console.log('area a broke');process.exit(1)"`);
  const red = r.plan();
  assert.strictEqual(red.baselinePass, false);
  assert.match(red.baselineSummary, /area a broke/);
  assert.deepStrictEqual(r.counts().filter((_, i) => i !== 1), [1, 2, 0]);
});

test('R2-1 EC-2 with the cache off a later baseline runs test command (all) again, not only the changed areas', () => {
  const r = baselineRepo();
  const env = { TDD_FLOW_TEST_CACHE: 'off' };
  r.write('a/x.ts', 'x2\n');
  assert.strictEqual(run(r.dir, 'plan', {}, env).result.baselinePass, true);
  assert.strictEqual(r.runs('all'), 1);
  assert.strictEqual(run(r.dir, 'plan', {}, env).result.baselinePass, true);
  assert.strictEqual(r.runs('all'), 2);
});

// ---------- plan: Docker check (faster runs, T-4) ----------
const dockerStack = (marks, extra = '') => `test command (all): \`node -e "require('fs').appendFileSync('${marks}','x')"\`\ntests need: docker (Testcontainers)\ndefault branch: main\n${extra}`;
const dockerSpy = (code, log) => fakeBin('docker', `echo called >> '${log}'\nexit ${code}`);

test('plan stops when the tests need Docker and the engine is not running (AC-8)', () => {
  for (const [label, bin, wording] of [
    ['failing', (log) => dockerSpy(1, log), /the tests need Docker, and `docker info` failed: the engine is not running/],
    ['not installed', () => path.join(os.tmpdir(), 'tdd-flow-no-such-docker-bin'), /the tests need Docker, and `docker` is not installed/],
  ]) {
    const { dir, write } = repo();
    const marks = path.join(dir, 'ran.txt');
    const log = path.join(dir, 'docker.log');
    write('.tdd-flow/stack.md', dockerStack(marks));
    const r = run(dir, 'plan', {}, { TDD_FLOW_DOCKER_BIN: bin(log) });
    assert.strictEqual(r.ok, false, `${label}: ${JSON.stringify(r.result)}`);
    assert.match(r.error, wording, label);
    assert.strictEqual(r.fallback, undefined, label);
    assert.ok(!fs.existsSync(marks), `${label}: no test command started`);
  }
  // Docker not named: docker is never called, and plan goes on.
  const { dir, write } = repo();
  const log = path.join(dir, 'docker.log');
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ndefault branch: main\n');
  const r = run(dir, 'plan', {}, { TDD_FLOW_DOCKER_BIN: dockerSpy(1, log) });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(!fs.existsSync(log), 'docker not called');
});

test('a stopped Docker engine passes the repeat guard on the same run, other failures do not (AC-9)', () => {
  const { dir, write } = repo();
  const runInfo = { workflow: 'tdd-implement', args: { feature: '12-csv' } };
  write('.tdd-flow/stack.md', dockerStack(path.join(dir, 'ran.txt')));
  const down = run(dir, 'plan', {}, { TDD_FLOW_DOCKER_BIN: dockerSpy(1, path.join(dir, 'd.log')) });
  assert.strictEqual(run(dir, 'run-failed', { ...runInfo, error: down.error }).ok, true);
  assert.strictEqual(run(dir, 'plan', { baseline: false, _run: runInfo }).repeatBlocked, undefined);
  assert.strictEqual(run(dir, 'run-failed', { ...runInfo, error: 'context not relayed completely' }).ok, true);
  assert.strictEqual(run(dir, 'plan', { baseline: false, _run: runInfo }).repeatBlocked, true);
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills/implement-spec/SKILL.md'), 'utf8');
  assert.match(skill, /Not for:[^\n]*(Docker|engine is not running)/);
});

test('plan does not ask Docker again while it continues a running baseline (EC-8)', () => {
  const { dir, write } = repo();
  const log = path.join(dir, 'docker.log');
  write('.tdd-flow/stack.md', `test command (all): \`node -e "setTimeout(()=>{},4000)"\`\ntests need: docker (Testcontainers)\ndefault branch: main\n`);
  const first = run(dir, 'plan', {}, { TDD_FLOW_DOCKER_BIN: dockerSpy(0, log), TDD_FLOW_CALL_MS: '300' });
  assert.strictEqual(first.result.running, true, JSON.stringify(first));
  const again = run(dir, 'plan', {}, { TDD_FLOW_DOCKER_BIN: dockerSpy(1, log), TDD_FLOW_CALL_MS: '300' });
  assert.strictEqual(again.ok, true, again.error);
  assert.strictEqual(again.result.running, true);
  const asked = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
  assert.strictEqual(asked, 1, 'docker asked once');
});

test('plan goes on when the engine is up, and with baseline false does not ask Docker (EC-9)', () => {
  const { dir, write } = repo();
  const log = path.join(dir, 'docker.log');
  write('.tdd-flow/stack.md', dockerStack(path.join(dir, 'ran.txt')));
  const up = run(dir, 'plan', {}, { TDD_FLOW_DOCKER_BIN: dockerSpy(0, log) });
  assert.strictEqual(up.ok, true, up.error);
  assert.strictEqual(up.result.baselinePass, true);
  assert.ok(fs.existsSync(log), 'docker asked when the tests need it');
  fs.rmSync(log, { force: true });
  const off = run(dir, 'plan', { baseline: false }, { TDD_FLOW_DOCKER_BIN: dockerSpy(1, log) });
  assert.strictEqual(off.ok, true, off.error);
  assert.ok(!fs.existsSync(log), 'docker not called with baseline false');
});

/** A PATH directory with a fake `caffeinate` that records its arguments (and, when `linger`, its pid, then ignores -w and runs on). */
function fakeCaffeinate(linger) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-caff-'));
  const rec = path.join(bin, 'args.txt');
  const pidFile = path.join(bin, 'pid.txt');
  fs.writeFileSync(path.join(bin, 'caffeinate'),
    `#!/bin/sh\necho "$@" >> '${rec}'\n` + (linger ? `echo $$ > '${pidFile}'\nexec sleep 60\n` : 'exit 0\n'), { mode: 0o755 });
  return { bin, rec, pidFile, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } };
}
const darwin = { skip: process.platform !== 'darwin' && 'macOS only' };

// AC-11
test('an e2e job starts caffeinate once with -d -u -w <job shell pid>, and no other job does', darwin, () => {
  const { dir, write } = repo();
  const caff = fakeCaffeinate(false);
  const pidOut = path.join(dir, 'shell-pid.txt');
  write('.tdd-flow/stack.md', `test command (all): \`node -e 0\`\ntest command (e2e): \`echo $$ > '${pidOut}'\`\ne2e isolated: yes\ndefault branch: main\n`);
  const r = run(dir, 'suite', { e2e: true }, caff.env).result;
  assert.strictEqual(r.pass, true);
  const pid = fs.readFileSync(pidOut, 'utf8').trim();
  assert.deepStrictEqual(fs.readFileSync(caff.rec, 'utf8').trim().split('\n'), [`-d -u -w ${pid}`]);
  // `tdd-flow test -- <e2e command>` does the same.
  fs.rmSync(caff.rec, { force: true });
  const cli = spawnSync(process.execPath, [CLI, 'test', '--', `echo $$ > '${pidOut}'`], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...caff.env, TDD_FLOW_TEST_CACHE: 'off' } });
  assert.strictEqual(cli.status, 0);
  const pid2 = fs.readFileSync(pidOut, 'utf8').trim();
  assert.deepStrictEqual(fs.readFileSync(caff.rec, 'utf8').trim().split('\n'), [`-d -u -w ${pid2}`]);
  // Not for the unit suite or another command.
  fs.rmSync(caff.rec, { force: true });
  assert.strictEqual(run(dir, 'suite', {}, caff.env).result.pass, true);
  spawnSync(process.execPath, [CLI, 'test', '--', 'node -e 0'], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...caff.env, TDD_FLOW_TEST_CACHE: 'off' } });
  assert.ok(!fs.existsSync(caff.rec), 'caffeinate not started for a non-e2e job');
});

// AC-12
test('the keep-awake process ends with the e2e job even when it ignores -w, and a silent job is still killed as hung', darwin, async () => {
  const { dir, write } = repo();
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = async (pid) => { for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); };
  for (const [cmd, extra] of [['node -e 0', {}], ['node -e "process.exit(3)"', {}], ['sleep 30', { TDD_FLOW_TEST_IDLE_MS: '1500', TDD_FLOW_CALL_MS: '20000' }]]) {
    const caff = fakeCaffeinate(true);
    write('.tdd-flow/stack.md', `test command (all): \`node -e 0\`\ntest command (e2e): \`${cmd}\`\ne2e isolated: yes\ndefault branch: main\n`);
    const r = run(dir, 'suite', { e2e: true }, { ...caff.env, ...extra }).result;
    assert.strictEqual(r.pass, cmd === 'node -e 0', `${cmd}: ${JSON.stringify(r)}`);
    const pid = Number(fs.readFileSync(caff.pidFile, 'utf8').trim());
    assert.ok(await gone(pid), `${cmd}: the keep-awake process ${pid} is gone`);
    try { process.kill(pid); } catch { /* already gone */ }
  }
});

// AC-12 (stopped because the files changed)
test('a second suite call with changed files stops the running e2e job and its keep-awake process, even one that ignores -w', darwin, async () => {
  const { dir, write } = repo();
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const caff = fakeCaffeinate(true);
  write('.tdd-flow/stack.md', 'test command (all): `node -e 0`\ntest command (e2e): `sleep 30`\ne2e isolated: yes\ndefault branch: main\n');
  const first = run(dir, 'suite', { e2e: true }, { ...caff.env, TDD_FLOW_CALL_MS: '500' }).result;
  assert.strictEqual(first.running, true, JSON.stringify(first));
  const pid = Number(fs.readFileSync(caff.pidFile, 'utf8').trim());
  assert.ok(alive(pid), 'the keep-awake process runs with the job');
  try {
    write('changed.txt', 'edited\n');
    run(dir, 'suite', { e2e: true }, { ...caff.env, TDD_FLOW_CALL_MS: '500' });
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(!alive(pid), `the keep-awake process ${pid} is gone after the job was stopped`);
  } finally {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
});

// ---------- task ids with a letter (faster runs, T-7) ----------
test('AC-13 task ids with a letter are their own ids; unreadable and repeated ids end plan before Docker and the baseline', () => {
  const lettered = '- [ ] T-4 Build (AC-1)\n- [ ] T-4b Extend\n';
  const table = '| T-4 | Build | tdd | AC-1 | |\n| T-4b | Extend | setup | AC-2 | |\n';
  const specWith = (rows) => SPEC.replace(/\| T-1 \|[\s\S]*$/, rows);
  const { dir, g, read, write } = trackedRepo();
  g('switch', '-q', '-c', 'feature/12-csv');
  const tasks = '.tdd-flow/features/12-csv/tasks.md';
  const spec = '.tdd-flow/features/12-csv/spec.md';
  write(tasks, lettered);
  write(spec, specWith(table));
  const p = run(dir, 'plan', { baseline: false });
  assert.strictEqual(p.ok, true, p.error);
  assert.deepStrictEqual(p.result.tasks.map((t) => [t.id, t.title, t.kind]), [['T-4', 'Build', 'tdd'], ['T-4b', 'Extend', 'setup']]);
  assert.deepStrictEqual(p.result.tasks[1].verify.map((v) => v.manual), [false, true], 'criteria of its own row (AC-2)');
  // Only the named line is ticked.
  write('a.js', 'x\n');
  run(dir, 'commit', { message: 'feat(12-csv): T-4b Extend', files: ['a.js', tasks], tick: { file: tasks, task: 'T-4b' } });
  assert.strictEqual(read(tasks), '- [ ] T-4 Build (AC-1)\n- [x] T-4b Extend\n');
  write(tasks, '- [ ] T-4 Build (AC-1)\n- [ ] T-4b Extend\n');
  write('b.js', 'x\n');
  run(dir, 'commit', { message: 'feat(12-csv): T-4 Build', files: ['b.js', tasks], tick: { file: tasks, task: 'T-4' } });
  assert.strictEqual(read(tasks), '- [x] T-4 Build (AC-1)\n- [ ] T-4b Extend\n');
  // Unchanged readings.
  assert.deepStrictEqual(parseTasks('- [ ] T-4: A\n- [ ] T-4. B\n- [ ] T-4 C\n- [ ] T-40 D\n').map((t) => [t.id, t.title]),
    [['T-4', 'A'], ['T-4', 'B'], ['T-4', 'C'], ['T-40', 'D']]);
  // Unreadable and repeated ids: an error naming file, line and valid form; no Docker, no baseline, no fallback.
  const log = path.join(dir, 'docker.log');
  const marks = path.join(dir, 'ran.txt');
  write('.tdd-flow/stack.md', dockerStack(marks));
  const bad = [
    ['T-4B in tasks.md', '- [ ] T-4 Build (AC-1)\n- [ ] T-4B Extend\n', table, /tasks\.md.*line 2.*T-4B.*valid/is],
    ['T-4.1 in tasks.md', '- [ ] T-4.1 Extend (AC-1)\n', table, /tasks\.md.*line 1.*T-4\.1.*valid/is],
    ['repeated id', '- [ ] T-4 Build (AC-1)\n- [ ] T-4 Again (AC-1)\n', table, /tasks\.md.*line 2.*T-4.*valid/is],
    ['T-4B in the table', lettered, table.replace('| T-4b |', '| T-4B |'), /spec\.md.*T-4B.*valid/is],
  ];
  for (const [label, t, rows, wording] of bad) {
    write(tasks, t);
    write(spec, specWith(rows));
    const r = run(dir, 'plan', {}, { TDD_FLOW_DOCKER_BIN: dockerSpy(1, log) });
    assert.strictEqual(r.ok, false, label);
    assert.match(r.error, wording, label);
    assert.strictEqual(r.fallback, undefined, label);
    assert.ok(!fs.existsSync(log), `${label}: docker not called`);
    assert.ok(!fs.existsSync(marks), `${label}: no baseline`);
  }
});

/** One tdd task with AC-1 (the batch) whose RED test fails; GREEN answers come per call. */
const obsoleteRun = (agents, extraCli = {}) => {
  const task = { id: 'T-1', title: 'Export', done: false, kind: 'tdd', behaviours: [{ ref: 'AC-1', text: 'the export has a header' }] };
  return runImplement({
    cliOut: {
      plan: { result: { slug: '12-csv', status: 'approved', approved: true, testAll: 'npm test', testSingle: 'npm test', baselinePass: true, taskCount: 1, openIds: ['T-1'], tasks: [task] } },
      branch: { result: { branch: 'feature/12-csv' } },
      suite: { result: { ran: true, pass: true, command: 'npm test' } },
      commit: { result: { committed: true, ticked: true, sha: 'abc1234' } },
      block: { result: { logged: true } },
      ...extraCli,
    },
    agents: {
      'T-1 AC-1 RED': { tests: [{ ref: 'AC-1', result: 'FAIL', testFile: 't/new.test.js', testName: 'header', reason: 'no header' }] },
      'T-1 review 1': { verdict: 'APPROVE', testsPass: true, findings: [], uncoveredAcs: [] },
      ...agents,
    },
  });
};
const greenFail = (obsolete, extra = {}) => ({ tests: [{ ref: 'AC-1', pass: true }], suitePass: false, filesChanged: [], summary: 'old test fails', failures: 'old export test fails', obsoleteTests: obsolete, ...extra });
const greenOk = { tests: [{ ref: 'AC-1', pass: true }], suitePass: true, filesChanged: [], summary: 'done' };
const OLD = { testFile: 't/old.test.js', testName: 'exports without header', ref: 'AC-1', reason: 'AC-1 now requires a header line' };
const fixedReply = { tests: [{ ref: 'AC-1', result: 'PASS', testFile: 't/old.test.js', testName: 'exports with header', reason: 'assertion now expects the header', verdict: 'fixed' }] };

test('obsolete tests AC-14 an obsolete test the implementer reports goes to the test-writer before any retry, then GREEN runs again with the verdict', async () => {
  const { calls, prompts } = await obsoleteRun({
    'T-1 AC-1 GREEN': greenFail([OLD]),
    'T-1 AC-1 TEST FIX': fixedReply,
    'T-1 AC-1 GREEN (after test fix)': greenOk,
  });
  const i = calls.indexOf('T-1 AC-1 GREEN');
  assert.deepStrictEqual(calls.slice(i, i + 3), ['T-1 AC-1 GREEN', 'T-1 AC-1 TEST FIX', 'T-1 AC-1 GREEN (after test fix)']);
  assert.ok(!calls.includes('T-1 AC-1 GREEN retry') && !calls.includes('T-1 AC-1 GREEN ESCALATED'));
  const fix = prompts['T-1 AC-1 TEST FIX'];
  for (const part of [OLD.testFile, OLD.testName, OLD.ref, OLD.reason]) assert.ok(fix.includes(part), `TEST FIX prompt lacks ${part}`);
  assert.ok(prompts['T-1 AC-1 GREEN (after test fix)'].includes('assertion now expects the header'));
  assert.match(prompts['T-1 AC-1 GREEN'], /obsoleteTests/);
  assert.doesNotMatch(prompts['T-1 AC-1 GREEN'], /you may (edit|change) (such|the|that) test/i);
});

test('obsolete tests AC-15 the TEST FIX prompt and the test-writer say how to judge an obsolete test; a kept one goes to the arbiter and is confirmed to the implementer', async () => {
  const { calls, prompts } = await obsoleteRun({
    'T-1 AC-1 GREEN': greenFail([OLD]),
    'T-1 AC-1 TEST FIX': { tests: [{ ...fixedReply.tests[0], verdict: 'unchanged', reason: 'the criterion does not touch this assertion' }] },
    'T-1 AC-1 test arbiter': { verdicts: [{ ref: 'AC-1', testWrong: false, reason: 'the criterion keeps this behaviour' }] },
    'T-1 AC-1 GREEN (after test fix)': greenOk,
  });
  const fix = prompts['T-1 AC-1 TEST FIX'];
  const rules = [/read the criterion in `?spec\.md/i, /change only the assertions it contradicts/i, /remove a test only when the criterion removes the behaviour it covers/i];
  for (const re of rules) assert.match(fix, re);
  const agentMd = fs.readFileSync(path.join(__dirname, '..', 'agents', 'test-writer.md'), 'utf8');
  for (const re of rules) assert.match(agentMd, re);
  assert.ok(calls.includes('T-1 AC-1 test arbiter'), 'the kept test goes to the arbiter');
  assert.match(prompts['T-1 AC-1 GREEN (after test fix)'], /confirmed by an independent review[^]*Make production code satisfy this test/);
});

test('obsolete tests AC-16 reports without a criterion start no TEST FIX; they are logged and are part of the retry text and of the block details', async () => {
  const stray = { testFile: 't/old.test.js', testName: 'stray old test', ref: 'old export behaviour', reason: 'looks obsolete to me' };
  const report = greenFail([stray], { testDefects: [{ ref: 'AC-9', reason: 'defect of a test outside the batch' }] });
  const { result, calls, prompts, logs } = await obsoleteRun({ 'T-1 AC-1 GREEN': report, 'T-1 AC-1 GREEN retry': report, 'T-1 AC-1 GREEN ESCALATED': report });
  assert.ok(!calls.some((c) => c.includes('TEST FIX')));
  assert.ok(calls.includes('T-1 AC-1 GREEN retry'));
  assert.match(prompts['T-1 AC-1 GREEN retry'], /stray old test[^]*looks obsolete to me/);
  assert.match(prompts['T-1 AC-1 GREEN retry'], /AC-9[^]*defect of a test outside the batch/);
  assert.ok(logs.some((l) => l.includes('stray old test')), 'the report is logged');
  assert.strictEqual(result.status, 'blocked');
  assert.match(result.details, /stray old test[^]*looks obsolete to me/);
  assert.match(result.details, /AC-9[^]*defect of a test outside the batch/);
});

test('obsolete tests EC-10 a second GREEN that reports another obsolete test gets no second TEST FIX; the report is in the block details', async () => {
  const again = greenFail([{ testFile: 't/other.test.js', testName: 'another old test', ref: 'AC-1', reason: 'second obsolete one' }]);
  const { result, calls } = await obsoleteRun({
    'T-1 AC-1 GREEN': greenFail([OLD]),
    'T-1 AC-1 TEST FIX': fixedReply,
    'T-1 AC-1 GREEN (after test fix)': again,
    'T-1 AC-1 GREEN (after test fix) retry': again,
    'T-1 AC-1 GREEN (after test fix) ESCALATED': again,
  });
  assert.strictEqual(calls.filter((c) => c.includes('TEST FIX')).length, 1);
  assert.strictEqual(result.status, 'blocked');
  assert.match(result.details, /another old test[^]*second obsolete one/);
});

test('AC-17 the review prompt lists each handed-over test the test-writer changed, with the checks to make, and none it left unchanged', async () => {
  const changed = await obsoleteRun({
    'T-1 AC-1 GREEN': greenFail([OLD]),
    'T-1 AC-1 TEST FIX': fixedReply,
    'T-1 AC-1 GREEN (after test fix)': greenOk,
  });
  const review = changed.prompts['T-1 review 1'];
  for (const part of [OLD.testFile, OLD.testName, OLD.ref, OLD.reason]) assert.ok(review.includes(part), `review prompt lacks ${part}`);
  assert.match(review, /criterion contradicts the old assertion/i);
  assert.match(review, /nothing else[^]*weakened or removed/i);
  assert.match(review, /not justif[^]*blocker[^]*behavioural\s*=?\s*true/i);

  const kept = await obsoleteRun({
    'T-1 AC-1 GREEN': greenFail([OLD]),
    'T-1 AC-1 TEST FIX': { tests: [{ ...fixedReply.tests[0], verdict: 'unchanged', reason: 'the criterion does not touch this assertion' }] },
    'T-1 AC-1 test arbiter': { verdicts: [{ ref: 'AC-1', testWrong: false, reason: 'the criterion keeps this behaviour' }] },
    'T-1 AC-1 GREEN (after test fix)': greenOk,
  });
  const keptReview = kept.prompts['T-1 review 1'];
  assert.ok(!keptReview.includes(OLD.testName) && !keptReview.includes(OLD.reason), 'an unchanged test is not listed');
  assert.doesNotMatch(keptReview, /criterion contradicts the old assertion/i);
});

// ---------- review fixes (F-1, F-2) ----------
test('F-1 AC-5 a pass of test command (all) is recorded for the areas: after it only the area whose files changed runs', () => {
  const r = passRepo();
  const all = r.cmd('all');
  r.write('.tdd-flow/stack.md', `test command (all): \`${all}\`\n- test area (a/): \`${r.cmd('a')}\`\n- test area (b/): \`${r.cmd('b')}\`\ndefault branch: main\n`);
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  const first = r.suite();
  assert.deepStrictEqual([first.pass, first.command, r.runs('all')], [true, all, 1]);
  r.write('b/y.ts', 'y3\n');
  const res = r.suite();
  assert.deepStrictEqual([res.pass, res.command, res.cachedAreas, r.runs('all'), r.runs('a'), r.runs('b')], [true, r.cmd('b'), ['a/'], 1, 0, 1]);
});

test('F-2 AC-2 a file outside every area is an input of all areas: merging a change of it from main needs a new run of the areas', () => {
  const r = passRepo({ withC: true });
  r.write('a/x.ts', 'x2\n');
  r.write('b/y.ts', 'y2\n');
  assert.strictEqual(r.suite().pass, true);
  assert.deepStrictEqual([r.runs('a'), r.runs('b')], [1, 1]);
  r.g('add', 'a', 'b');
  r.g('commit', '-qm', 'branch work');
  r.g('switch', '-q', 'main');
  r.write('root.json', '{"v":1}\n');
  r.g('add', 'root.json');
  r.g('commit', '-qm', 'root file');
  r.g('switch', '-q', 'feature/x');
  r.g('merge', '-q', '--no-edit', 'main');
  const res = r.suite();
  assert.strictEqual(res.pass, true);
  assert.deepStrictEqual([res.cached, r.runs('a'), r.runs('b'), r.runs('c')], [false, 2, 2, 0]);
});

test('F-3 each JSDoc stands directly above its own function, and the break in runScoped is indented like its loop body', () => {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'bin', 'tdd-flow'), 'utf8').split('\n');
  const docAbove = (name) => {
    const i = lines.findIndex((l) => l.startsWith(`function ${name}(`) || l.startsWith(`async function ${name}(`));
    assert.ok(i > 0, `${name} found`);
    return lines[i - 1];
  };
  assert.match(docAbove('parseTaskTable'), /^\/\*\*.*task table/, 'parseTaskTable has its JSDoc directly above');
  assert.match(docAbove('tidyJobs'), /^\/\*\*.*old finished job files/, 'tidyJobs has its JSDoc directly above');
  assert.match(docAbove('killAwake'), /^\/\*\*.*keep-awake/, 'killAwake has its JSDoc directly above');
  const b = lines.findIndex((l) => l.includes('if (t.running || !t.pass) break;'));
  assert.ok(b > 0);
  assert.strictEqual(lines[b].match(/^ */)[0].length, lines[b - 1].match(/^ */)[0].length, 'break is indented like the statement before it');
});
