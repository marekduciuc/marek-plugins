// Tests for hooks/scripts/push-gate.cjs: the checks a .tdd-flow/stack.md profile adds, the HEAD cache and the budget.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const gate = require('../hooks/scripts/push-gate.cjs');

/** A git repo with one commit and the given stack.md; no package.json, like a monorepo root. */
function repo(stack) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gate-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, 'src.txt'), 'x\n');
  g('add', 'src.txt');
  g('commit', '-qm', 'init');
  if (stack != null) { fs.mkdirSync(path.join(dir, '.tdd-flow')); fs.writeFileSync(path.join(dir, '.tdd-flow', 'stack.md'), stack); }
  return dir;
}

const env = { ...process.env, PATH: process.env.PATH, TDD_FLOW_PUSH_GATE: '' };
delete env.GIT_DIR;
delete env.GIT_WORK_TREE;
const push = (dir, e = env) => gate.main(JSON.stringify({ tool_input: { command: 'git push -u origin feature/x' }, cwd: dir }), e);
const cacheOf = (dir) => { try { return fs.readFileSync(path.join(dir, '.git', 'tdd-flow-push-gate'), 'utf8').trim(); } catch { return null; } };

test('stackField reads a command line, strips backticks, treats none/unknown as absent', () => {
  const dir = repo('test command (all): `(cd app && npm test)`\ntype check command: none\nlint/format command: unknown (none configured)\n');
  assert.strictEqual(gate.stackField(dir, 'test command (all)'), '(cd app && npm test)');
  assert.strictEqual(gate.stackField(dir, 'type check command'), null);
  assert.strictEqual(gate.stackField(dir, 'lint/format command'), null);
  assert.strictEqual(gate.stackField(dir, 'build command'), null);
  assert.strictEqual(gate.stackField(repo(null), 'test command (all)'), null);
});

test('detectChecks: the stack profile adds its type check before its test command, unless the tests already run it', () => {
  const both = repo('type check command: node -e "process.exit(0)"\ntest command (all): node -e 0\n');
  assert.deepStrictEqual(gate.detectChecks(both, () => true).map((c) => [c.name, c.cmd]), [
    ['type check (.tdd-flow/stack.md)', 'node -e "process.exit(0)"'],
    ['tests (.tdd-flow/stack.md)', 'node -e 0'],
  ]);
  const inside = repo('type check command: npx tsc --noEmit\ntest command (all): npx tsc --noEmit && npm test\n');
  assert.deepStrictEqual(gate.detectChecks(inside, () => true).map((c) => c.name), ['tests (.tdd-flow/stack.md)']);
  assert.deepStrictEqual(gate.detectChecks(repo(null), () => true), []);
});

test('push-gate blocks on a failing stack type check, passes and caches on success', async () => {
  const dir = repo('type check command: node -e "console.log(\'type error in a.ts\'); process.exit(1)"\ntest command (all): node -e 0\n');
  const r = await push(dir);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /type check \(\.tdd-flow\/stack\.md\) failed .*exit 1/);
  assert.match(r.stderr, /type error in a\.ts/);

  // The test command appends to a marker file outside the repo, so the test sees whether the checks ran.
  const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gate-mark-')), 'runs');
  const stack = (extra = '') => fs.writeFileSync(path.join(dir, '.tdd-flow', 'stack.md'),
    `type check command: node -e 0\ntest command (all): node -e "require('fs').appendFileSync(process.env.MARK, 'x')"\n${extra}`);
  const runs = () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0);
  const e = { ...env, MARK: mark };
  stack();
  const ok = await push(dir, e);
  assert.strictEqual(ok.code, 0, ok.stderr);
  assert.strictEqual(runs(), 1);
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }).trim();
  assert.ok(cacheOf(dir).split('\n').every((l) => l.startsWith(`${tree} `)), cacheOf(dir));

  // The cache is keyed on the tree and each check command: unchanged content with the same commands is not run again,
  // also when other lines of stack.md change.
  stack('notes: a note\n');
  assert.strictEqual((await push(dir, e)).code, 0);
  assert.strictEqual(runs(), 1);
  // A changed command runs again for the same commit.
  fs.writeFileSync(path.join(dir, '.tdd-flow', 'stack.md'), 'test command (all): node -e "process.exit(1)"\n');
  assert.strictEqual((await push(dir, e)).code, 2);
});

test('push-gate blocks when a stack profile command is not found, and caches no skipped check', async (t) => {
  // Like `(cd apps/web && npm test)` without node_modules: the profile's command exits 127.
  const dir = repo('test command (all): `tdd-flow-no-such-tool --run`\n');
  const r = await push(dir);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /tests \(\.tdd-flow\/stack\.md\) .* exited 127: a command it runs was not found\. Install the dependencies/);
  assert.match(r.stderr, /hook's PATH/);
  assert.strictEqual(cacheOf(dir), null);

  // An auto-detected check whose tool is missing still only warns, but the commit is not marked as passed.
  const auto = repo(null);
  fs.writeFileSync(path.join(auto, 'go.mod'), 'module x\n');
  execFileSync('git', ['add', 'go.mod'], { cwd: auto });
  execFileSync('git', ['commit', '-qm', 'go'], { cwd: auto });
  const noGo = { ...env, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin' };
  if (spawnSync('sh', ['-c', 'command -v go'], { env: noGo }).status === 0) { t.skip('go is installed in /usr/bin, so the missing-tool case cannot be shown'); return; }
  const w = await push(auto, noGo);
  assert.strictEqual(w.code, 0, w.stderr);
  assert.match(w.stdout, /tests skipped, tool not found \(`go test \.\/\.\.\.`\)/);
  assert.strictEqual(cacheOf(auto), null);
});

test('skipsHooks finds --no-verify and its short and indirect forms, and ignores message text', () => {
  for (const bad of ['git commit --no-verify -m "x"', 'git commit -n -m "x"', 'git commit -anm "x"', 'git commit -m "x" --no-verif',
    'git push --no-verify', 'git push --force --no-verify origin x', 'git -C app commit -qn', 'git add . && git commit -m "x" -n',
    '(cd app && git commit --no-verify)', 'git merge --no-verify main', 'git -c core.hooksPath=/dev/null commit -m "x"',
    'HUSKY=0 git commit -m "x"', 'if true; then git commit -n; fi', 'time git push --no-verify', '/usr/bin/git commit -n', 'git am -n x.patch', 'git commit -m "$(cat <<EOF\nmsg\nEOF\n)" --no-verify']) assert.notStrictEqual(gate.skipsHooks(bad), '', bad);
  for (const ok of ['git commit -m "never use --no-verify"', 'git commit -m "x" -- -n', 'git push -n origin x', 'git commit -uno -m "x"',
    'git commit -m -n', 'git commit --message -n', 'git commit -F - <<EOF\ngit commit --no-verify is blocked\nEOF', 'git merge -n main',
    'git commit -m "$(cat <<EOF\ngit commit -n\nEOF\n)"', 'echo git commit --no-verify', 'git log --grep=--no-verify', 'git commit -am "x"',
    'git commit --amend --no-edit', "git commit -m 'say that `git commit -n` is blocked'", "gh pr create --body 'blocks `git push --no-verify`'",
    "git commit -F- <<'END-MSG'\ntext\ngit commit -n\nEND-MSG", 'git commit-tree -n', 'npm test -- -n']) assert.strictEqual(gate.skipsHooks(ok), '', ok);
});

test('changesHeadBeforePush finds a commit or branch change before the push in the same command', () => {
  const approve = 'set -e\nD=.tdd-flow/features/65-x\nsed -i \'\' \'s/draft/approved/\' $D/spec.md\ngit switch -c chore/approve-spec-65\ngit add $D/spec.md\n' +
    'git commit -q -m "chore(tdd-flow): approve spec 65\n\nCo-Authored-By: X <x@example.com>"\ngit status --porcelain\ngit push -q -u origin chore/approve-spec-65 2>&1 | tail -2';
  const moves = [
    ['git commit -m x && git push', 'git commit'], [approve, 'git switch'], ['git switch -c x; git push -u origin x', 'git switch'],
    ['git merge main && git push', 'git merge'], ['git commit -m x && gh pr create --fill', 'git commit'], ['git pull --rebase && git push', 'git pull'],
    ['git stash && git push && git stash pop', 'git stash'], ['if git commit -m x; then git push; fi', 'git commit'],
    ['git -C app commit -qm x && git -C app push', 'git commit'], ['(cd app && git checkout main && git push)', 'git checkout'],
    ['git commit -F - <<EOF\nmessage\nEOF\ngit push', 'git commit'], ['git reset --soft HEAD~1 && git push', 'git reset'],
  ];
  for (const [cmd, sub] of moves) assert.strictEqual(gate.changesHeadBeforePush(cmd), sub, cmd);
  for (const ok of ['git push && gh pr create --fill', 'git add a && git push', 'git commit -m "then git push"', 'git push; git commit -m x',
    'git commit -m x && git push --dry-run', 'git commit -m x && git push -d origin old', 'git commit -m x', 'git push -u origin feature/x',
    "git push && gh pr create --body-file - <<'EOF'\ngit commit -m x\nEOF", "gh pr create --body 'run `git commit` first'", 'echo git commit && git push',
    'git log --grep=commit && git push', 'git status; git push']) assert.strictEqual(gate.changesHeadBeforePush(ok), '', ok);
});

test('push-gate sends a push that follows a commit in the same command back, without running a check', async () => {
  const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gate-mark-')), 'runs');
  const dir = repo(`test command (all): node -e "require('fs').appendFileSync(process.env.MARK, 'x')"\n`);
  const e = { ...env, MARK: mark };
  const run = (command, e2 = e) => gate.main(JSON.stringify({ tool_input: { command }, cwd: dir }), e2);
  const r = await run('git switch -c docs/x && git commit -qm x && git push -u origin docs/x');
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /BLOCKED by tdd-flow push-gate: `git switch` runs earlier in the same command.*separate command, after this one/);
  assert.strictEqual(fs.existsSync(mark), false);
  // A skipped hook is reported first; with the gate off nothing is checked.
  assert.match((await run('git commit -n -m x && git push')).stderr, /skips the repo's git hooks/);
  assert.strictEqual((await run('git commit -qm x && git push', { ...e, TDD_FLOW_PUSH_GATE: 'off' })).code, 0);
  // The push alone runs the checks.
  assert.strictEqual((await run('git push -u origin docs/x')).code, 0);
  assert.strictEqual(fs.readFileSync(mark, 'utf8'), 'x');
});

test('push-gate blocks a command that skips the git hooks, unless the gate is off', async () => {
  const dir = repo(null);
  const run = (command, e = env) => gate.main(JSON.stringify({ tool_input: { command }, cwd: dir }), e);
  const r = await run('git commit --no-verify -m "x"');
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /--no-verify on `git commit` skips the repo's git hooks/);
  assert.strictEqual((await run('git push --force --no-verify')).code, 2);
  assert.strictEqual((await run('git commit -m "x"')).code, 0);
  assert.strictEqual((await run('git commit --no-verify -m "x"', { ...env, TDD_FLOW_PUSH_GATE: 'off' })).code, 0);
});

test('push-gate does not run the stack test command again when the tdd-flow CLI passed it on the same files', async () => {
  const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gate-mark-')), 'runs');
  const dir = repo(`test command (all): node -e "require('fs').appendFileSync(process.env.MARK, 'x')"\n`);
  const runs = () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0);
  const e = { ...env, MARK: mark };
  const cli = path.join(__dirname, '..', 'bin', 'tdd-flow');
  execFileSync(process.execPath, [cli, 'test'], { cwd: dir, env: e, stdio: 'pipe' });
  assert.strictEqual(runs(), 1);
  assert.strictEqual((await push(dir, e)).code, 0);
  assert.strictEqual(runs(), 1);
  // Other files, other tree: the gate runs the suite itself.
  fs.writeFileSync(path.join(dir, 'src.txt'), 'y\n');
  execFileSync('git', ['commit', '-qam', 'change'], { cwd: dir, stdio: 'pipe' });
  assert.strictEqual((await push(dir, e)).code, 0);
  assert.strictEqual(runs(), 2);
});

// ---------- scope and reuse: subshell cd, gh pr create --head, test areas, cache by tree ----------

const g = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
/** repo() on a feature branch, with origin/main at the first commit (the default branch the diff is taken from). */
function featureRepo(stack) {
  const dir = repo(stack);
  if (stack != null) { g(dir, 'add', '.tdd-flow/stack.md'); g(dir, 'commit', '-qm', 'stack'); }
  g(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  g(dir, 'switch', '-qc', 'feature/x');
  return dir;
}
const commitFile = (dir, file, text = 'x\n') => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
  g(dir, 'add', file);
  g(dir, 'commit', '-qm', `change ${file}`);
};
/** A check command that appends its name to the MARK file, so a test sees which checks ran. */
const markCmd = (name) => `node -e "require('fs').appendFileSync(process.env.MARK, '${name};')"`;
function marker() {
  const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gate-mark-')), 'runs');
  return { e: { ...env, MARK: mark }, ran: () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : ''), reset: () => fs.rmSync(mark, { force: true }) };
}
const AREAS = `test command (all): \`${markCmd('all')}\`\n- test area (apps/web/): \`${markCmd('web')}\`\n- test area (apps/api): \`${markCmd('api')}\`\n`;

test('pushTargets follows a cd inside a subshell or a group, and the subshell ends its cd', () => {
  const dirs = (c) => gate.pushTargets(c, '/repo').map((t) => t.dir);
  assert.deepStrictEqual(dirs('(cd /x/wt && gh pr create --base main)'), ['/x/wt']);
  assert.deepStrictEqual(dirs('( cd /x/wt; git push -u origin x )'), ['/x/wt']);
  assert.deepStrictEqual(dirs('{ cd /x/wt; git push; }'), ['/x/wt']);
  assert.deepStrictEqual(dirs('cd /x/wt && git push'), ['/x/wt']);
  assert.deepStrictEqual(dirs('(cd /x/wt && npm test) && git push'), ['/repo']);
  assert.deepStrictEqual(dirs('(cd /x/a) && git push'), ['/repo']);
  assert.deepStrictEqual(dirs('{ cd /x/wt; npm test; } && git push'), ['/x/wt']);
});

test('pushTargets reads the branch of gh pr create --head / -H', () => {
  const heads = (c) => gate.pushTargets(c, '/repo').map((t) => t.head || '');
  assert.deepStrictEqual(heads('gh pr create --base main --head feature/y --fill'), ['feature/y']);
  assert.deepStrictEqual(heads('gh pr create --head=feature/y --fill'), ['feature/y']);
  assert.deepStrictEqual(heads('gh pr create -H owner:feature/y'), ['feature/y']);
  assert.deepStrictEqual(heads('gh pr create -Hfeature/y --fill'), ['feature/y']);
  assert.deepStrictEqual(heads('(gh pr create --fill --head feature/y)'), ['feature/y']);
  assert.deepStrictEqual(heads('gh pr create --fill && git push --head-x'), ['', '']);
});

test('stackTestChecks runs only the test areas the diff touches, else test command (all)', () => {
  const dir = repo(AREAS);
  const cmds = (changed) => gate.stackTestChecks(dir, changed).map((c) => c.cmd);
  assert.deepStrictEqual(cmds(['apps/web/src/a.ts']), [markCmd('web')]);
  assert.deepStrictEqual(cmds(['apps/api/A.java', 'README.md', '.github/workflows/ci.yml']), [markCmd('api')]);
  assert.deepStrictEqual(cmds(['apps/web/a.ts', 'apps/api/A.java']), [markCmd('all')]); // every area: the full suite
  assert.deepStrictEqual(cmds(['apps/web/a.ts', 'package.json']), [markCmd('all')]); // a file outside every area
  assert.deepStrictEqual(cmds(null), [markCmd('all')]); // diff unknown
  assert.deepStrictEqual(cmds(['apps/apix/a.ts']), [markCmd('all')]); // a prefix is a directory, not a name start
  assert.deepStrictEqual(gate.stackTestChecks(repo(`test command (all): \`${markCmd('all')}\`\n`), ['apps/web/a.ts']).map((c) => c.cmd), [markCmd('all')]);
  assert.deepStrictEqual(gate.stackTestChecks(repo(null), ['a.ts']), []);
});

test('detectChecks keeps the stack type check unless every selected test command contains it', () => {
  const dir = repo('type check command: tsc -b\ntest command (all): tsc -b && x\n- test area (a/): `tsc -b && pytest a`\n- test area (b/): `vitest`\n- test area (c/): `go test`\n');
  const names = (changed) => gate.detectChecks(dir, () => true, changed).map((c) => c.cmd);
  assert.deepStrictEqual(names(['a/x.py', 'b/x.ts']), ['tsc -b', 'tsc -b && pytest a', 'vitest']);
  assert.deepStrictEqual(names(['a/x.py']), ['tsc -b && pytest a']);
});

test('noSuite: docs, .gitignore, .github/ and .tdd-flow/ need no suite; build files do', () => {
  for (const p of ['README.md', 'docs/a.png', '.gitignore', 'apps/web/.gitignore', '.github/workflows/ci.yml', '.github/CODEOWNERS', '.tdd-flow/stack.md', 'LICENSE'])
    assert.strictEqual(gate.noSuite(p), true, p);
  for (const p of ['package.json', 'apps/web/src/a.ts', 'requirements.txt', '.eslintignore', '.prettierignore', '.editorconfig', 'pom.xml', 'apps/github/x.ts'])
    assert.strictEqual(gate.noSuite(p), false, p);
});

test('push-gate runs no suite for a push of only .gitignore and .github/ changes', async () => {
  const m = marker();
  const dir = featureRepo(AREAS);
  commitFile(dir, '.gitignore', 'dist/\n');
  commitFile(dir, '.github/workflows/ci.yml', 'name: ci\n');
  const r = await push(dir, m.e);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(m.ran(), '');
});

test('push-gate runs only the changed area\'s command, and the full suite for a change outside the areas', async () => {
  const m = marker();
  const dir = featureRepo(AREAS);
  commitFile(dir, 'apps/api/A.java', 'class A {}\n');
  assert.strictEqual((await push(dir, m.e)).code, 0);
  assert.strictEqual(m.ran(), 'api;');
  m.reset();
  commitFile(dir, 'build.gradle', '// x\n');
  assert.strictEqual((await push(dir, m.e)).code, 0);
  assert.strictEqual(m.ran(), 'all;');
});

test('push-gate keys its cached pass by tree: same content skips, other content runs again', async () => {
  const m = marker();
  const dir = featureRepo(`test command (all): \`${markCmd('all')}\`\n`);
  commitFile(dir, 'src.txt', 'y\n');
  assert.strictEqual((await push(dir, m.e)).code, 0);
  assert.strictEqual(m.ran(), 'all;');
  // A new commit with the same tree (amended message, a merge that changed nothing) does not run the suite again.
  g(dir, 'commit', '--amend', '-qm', 'other message');
  assert.strictEqual((await push(dir, m.e)).code, 0);
  assert.strictEqual(m.ran(), 'all;');
  // Other content: a stale pass never counts.
  commitFile(dir, 'src.txt', 'z\n');
  assert.strictEqual((await push(dir, m.e)).code, 0);
  assert.strictEqual(m.ran(), 'all;all;');
  // Back to content that passed before: that pass counts again.
  commitFile(dir, 'src.txt', 'y\n');
  assert.strictEqual((await push(dir, m.e)).code, 0);
  assert.strictEqual(m.ran(), 'all;all;');
});

test('push-gate does not run an area command the tdd-flow CLI passed on the same files', async () => {
  const m = marker();
  const dir = featureRepo(AREAS);
  commitFile(dir, 'apps/web/a.ts', 'export {}\n');
  const cli = path.join(__dirname, '..', 'bin', 'tdd-flow');
  execFileSync(process.execPath, [cli, 'test', '--', markCmd('web')], { cwd: dir, env: m.e, stdio: 'pipe' });
  assert.strictEqual(m.ran(), 'web;');
  assert.strictEqual((await push(dir, m.e)).code, 0);
  assert.strictEqual(m.ran(), 'web;');
});

test('push-gate checks the worktree of `(cd <wt> && gh pr create)` and of gh pr create --head <branch>', async () => {
  const m = marker();
  const main = featureRepo(`test command (all): \`node -e "require('fs').appendFileSync(process.env.MARK, require('path').basename(process.cwd()) + ';')"\`\n`);
  g(main, 'switch', '-q', 'main');
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-gate-wt-')), 'wt');
  g(main, 'worktree', 'add', '-q', wt, 'feature/x');
  commitFile(wt, 'src.txt', 'wt\n');
  const run = (command) => gate.main(JSON.stringify({ tool_input: { command }, cwd: main }), m.e);
  const r = await run(`(cd ${wt} && gh pr create --base main --fill)`);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(m.ran(), 'wt;');
  m.reset();
  commitFile(wt, 'src.txt', 'wt2\n');
  const h = await run('gh pr create --base main --head feature/x --fill');
  assert.strictEqual(h.code, 0, h.stderr);
  assert.strictEqual(m.ran(), 'wt;');
});

test('gh pr create --head <branch> that no worktree has checked out: passes only on a cached pass of its pushed head', async () => {
  const m = marker();
  const dir = featureRepo(`test command (all): \`${markCmd('all')}\`\n`);
  commitFile(dir, 'src.txt', 'y\n');
  g(dir, 'update-ref', 'refs/remotes/origin/feature/x', 'HEAD');
  assert.strictEqual((await push(dir, m.e)).code, 0); // the push of feature/x ran and cached the suite
  g(dir, 'switch', '-qc', 'feature/other', 'main');
  const run = (command) => gate.main(JSON.stringify({ tool_input: { command }, cwd: dir }), m.e);
  const ok = await run('gh pr create --head feature/x --fill');
  assert.strictEqual(ok.code, 0, ok.stderr);
  assert.strictEqual(m.ran(), 'all;');
  // Not pushed, or pushed without a pass: blocked, never checked on the wrong checkout.
  g(dir, 'branch', '-q', 'feature/new', 'main');
  const b = await run('gh pr create --head feature/new --fill');
  assert.strictEqual(b.code, 2);
  assert.match(b.stderr, /feature\/new is not checked out/);
  commitFile(dir, 'other.txt', 'o\n');
  g(dir, 'update-ref', 'refs/remotes/origin/feature/x', 'HEAD');
  g(dir, 'switch', '-q', 'main');
  const s = await run('gh pr create --head feature/x --fill');
  assert.strictEqual(s.code, 2);
  assert.match(s.stderr, /no passing check run/);
  assert.strictEqual(m.ran(), 'all;');
});
