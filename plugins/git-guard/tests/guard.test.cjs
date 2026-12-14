// Tests for hooks/scripts/guard-git-publish.cjs: what passes, what asks the user, what is denied, and what is
// sent back to the agent to rewrite.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, spawnSync } = require('child_process')

const SCRIPT = path.join(__dirname, '..', 'hooks', 'scripts', 'guard-git-publish.cjs')
const { analyse, decide } = require(SCRIPT)

delete process.env.GIT_DIR
delete process.env.GIT_WORK_TREE

/** A git repo with one commit on `main`; with `branch`, checked out on that branch. Path without symlinks. */
function repo(branch) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-guard-')))
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 't@example.com')
  g('config', 'user.name', 'T')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n')
  g('add', 'a.txt')
  g('commit', '-qm', 'init')
  if (branch) g('switch', '-qc', branch)
  return dir
}

const M = repo()
const F = repo('feature/x')
fs.mkdirSync(path.join(F, 'apps'))
test.after(() => { for (const d of [M, F]) fs.rmSync(d, { recursive: true, force: true }) })

/** A repo on `feature/x` with an origin and, unless `permit` is null, a merge permit with these fields merged in. */
function permitRepo(permit = {}) {
  const dir = repo('feature/x')
  execFileSync('git', ['remote', 'add', 'origin', 'git@example.com:me/app.git'], { cwd: dir })
  if (permit) {
    const file = path.join(dir, '.git', 'tdd-flow', 'merge-permit.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const body = { repo: 'git@example.com:me/app.git', branches: ['feature/a'], expires: new Date(Date.now() + 3600e3).toISOString(), ...permit }
    fs.writeFileSync(file, JSON.stringify(body))
  }
  return dir
}

/** Checks a table of [expected decision, cwd, command]. */
function table(cases) {
  for (const [expected, cwd, command] of cases) {
    const r = analyse(command, cwd)
    assert.strictEqual(r.decision, expected, `${command}\n  -> ${r.decision}: ${r.reason}`)
  }
}

test('plain commands on a feature branch pass, on the default branch ask', () => {
  table([
    ['none', F, 'git commit -m x'],
    ['none', F, 'git add a.txt && git commit -q -m x'],
    ['none', M, `git -C ${F} commit -m x`],
    ['none', M, `cd ${F} && git commit -m x`],
    ['none', F, 'git push -u origin feature/x'],
    ['none', F, 'ls -la'],
    ['ask', M, 'git commit -m x'],
    ['ask', F, `git -C ${M} commit -m x`],
    ['ask', F, 'git push origin main'],
    ['ask', F, 'git tag v1.0.0'],
    ['ask', F, 'gh pr merge 5 --squash'],
    ['ask', F, 'git commit --no-verify -m x'],
    ['ask', F, 'GIT_DIR=/tmp/x git commit -m x'],
    ['ask', M, 'git merge feature/x'],
    ['ask', F, 'npm publish'],
  ])
})

test('force-push and reset --hard are denied', () => {
  table([
    ['deny', F, 'git push --force'],
    ['deny', F, 'git push -f origin feature/x'],
    ['deny', F, 'git push origin +feature/x'],
    ['deny', F, 'git reset --hard HEAD~1'],
    ['deny', M, `W=${F}; git -C $W push --force`],
  ])
})

test('a path variable set at the start of the command is resolved', () => {
  table([
    ['none', F, `W=${F}; git -C $W add a.txt && git -C $W commit -q -F - <<'EOF'\nsubject\n\nbody\nEOF\ngit -C $W log -1`],
    ['none', M, `W=${F}; git -C $W commit -m x`],
    ['none', M, `W=${F}; git -C "\${W}" commit -m x`],
    ['none', M, `W=${F}\ncd $W && git commit -m x`],
    ['none', M, `W=${F}; (cd $W/apps && git commit -m x)`],
    ['ask', F, `W=${M}; git -C $W commit -m x`],
    ['ask', M, `W=${F}; git -C $W push origin main`],
  ])
})

test('a variable the guard cannot trust is sent back to rewrite', () => {
  table([
    ['rewrite', F, 'git -C $W commit -m x'],
    ['rewrite', M, `true && W=${F}; git -C $W commit -m x`],
    ['rewrite', M, `(W=${F}); git -C $W commit -m x`],
    ['rewrite', M, `W=${F} true; git -C $W commit -m x`],
    ['rewrite', M, `W=${F}; W=${M}; git -C $W commit -m x`],
    ['rewrite', M, `W=${F}; W=$(pwd); git -C $W commit -m x`],
    ['rewrite', M, `W=${F}; read W; git -C $W commit -m x`],
    ['rewrite', M, `W=${F}; unset W; git -C $W commit -m x`],
    ['rewrite', M, `W=${F}; cd '$W'; git commit -m x`],
    ['rewrite', M, `PWD=${F}; cd ${M}; git -C $PWD commit -m x`],
    ['rewrite', M, `W=${F}; IFS=/; git -C $W commit -m x`],
    ['rewrite', M, `W=${F}; source ./x.sh; git -C $W commit -m x`],
    ['rewrite', M, `W=${F}; eval "$Z"; git -C $W commit -m x`],
    ['rewrite', M, `W="${F} commit"; git -C $W push`],
    ['rewrite', M, `W=${F}; bash <<'EOF'\ngit -C $W commit -m x\nEOF`],
    ['rewrite', M, `W=${F}; git -C $WX commit -m x`],
  ])
})

test('other commands the guard cannot read are sent back to rewrite', () => {
  table([
    ['rewrite', F, 'bash -c "git commit -m x"'],
    ['rewrite', F, '/usr/bin/git commit -m x'],
    ['rewrite', M, 'git switch -c feature/y && git commit -m x'],
    ['rewrite', F, 'git push origin "$BRANCH"'],
    ['rewrite', F, 'cd - && git commit -m x'],
    ['rewrite', F, 'eval "git commit -m x"'],
  ])
})

test('a wrapper with no direct form asks the user', () => {
  table([
    ['ask', F, 'bash ./scripts/git-release.sh'],
    ['ask', F, 'sudo npm i -g x'],
    ['ask', F, 'xargs git add'],
  ])
})

test('env, time, nice, nohup and command are looked through: the command behind them is checked', () => {
  table([
    // What stopped an unattended run: a test command behind env is no git command at all.
    ['none', F, '(cd apps && env -u CI npm run test:e2e 2>&1 | tail -25)'],
    ['none', F, 'env -u BAR FOO=1 git commit -m x'],
    ['none', F, 'time git commit -m x'],
    ['none', F, 'nice -n 10 nohup npm test'],
    ['none', F, 'command -v gh'],
    ['none', F, 'command git commit -m x'],
    ['ask', M, 'env -u CI git commit -m x'],
    ['ask', F, 'time gh pr merge 5 --squash'],
    ['ask', F, 'env CI=1 npm publish'],
    ['ask', F, 'env GIT_DIR=/tmp/x git commit -m x'],
    ['deny', F, 'nohup env git push --force'],
    ['deny', F, 'time git reset --hard HEAD~1'],
    ['deny', F, 'time -p nice -n 5 env A=1 command git push --force'],
    // A wrapper and an assignment or `!` can follow each other.
    ['deny', F, 'time FOO=1 git push --force'],
    ['deny', F, 'time ! git push --force'],
    ['deny', F, '! git push --force'],
    ['ask', F, 'time GIT_DIR=/x git commit -m x'],
    // `env cd` does not move the shell: the commit still runs where the command started.
    ['ask', M, `env cd ${F} && git commit -m x`],
    ['ask', M, `nohup cd ${F} && git commit -m x`],
    ['ask', M, `nice cd ${F} && git push origin HEAD`],
    ['none', M, `command cd ${F} && git commit -m x`],
    ['ask', F, 'nohup -- git push --force'],
    ['ask', M, 'nohup -- git commit -m x'],
    // An option the guard does not know keeps the old answer.
    ['ask', F, 'env -S "git commit -m x"'],
    ['none', F, 'env'],
  ])
})

test('timeout, gtimeout and stdbuf are looked through: the command behind them is checked', () => {
  table([
    ['deny', F, 'timeout 60 git push --force'],
    ['deny', F, 'timeout -k 5 1m git reset --hard'],
    ['deny', F, 'timeout -s KILL --preserve-status -f -v 2.5s git push -f'],
    ['deny', F, 'timeout --signal=TERM --kill-after=5 -k5 10 git push -f'],
    ['deny', F, 'timeout --signal KILL --kill-after 5 .5 git push -f'],
    ['deny', F, 'stdbuf --output L git push --force'],
    ['deny', F, 'gtimeout 10 git push -f'],
    ['deny', F, 'stdbuf -o0 git push -f'],
    ['deny', F, 'stdbuf --output=L git push --force'],
    ['deny', F, 'stdbuf -i 0 -eL git push -f'],
    ['deny', F, 'gstdbuf -oL git push -f'],
    ['none', F, 'timeout 60 npm test'],
    ['none', F, 'stdbuf -oL npm test'],
    ['none', F, 'timeout --signal INT 30 npm test'],
    ['none', F, 'timeout --kill-after 5 .5 npm test'],
    ['none', F, 'stdbuf --output L npm test'],
    ['ask', M, 'timeout 60 git commit -m x'],
    // An option or a duration the guard does not know keeps the wrapper rule.
    ['ask', F, 'timeout --foo 5 git push -f'],
    ['ask', F, 'timeout 1e3 git push -f'],
    ['ask', F, 'stdbuf --foo git push -f'],
    // `timeout 5 cd x` runs cd in a child and does not move the shell.
    ['ask', M, `timeout 5 cd ${F} && git commit -m x`],
    ['ask', M, `stdbuf -oL cd ${F} && git commit -m x`],
  ])
})

test('a literal absolute path makes the repo known again', () => {
  table([
    ['none', M, `cd "$X" && git -C ${F} commit -m x`],
    ['ask', F, `cd "$X" && git -C ${M} commit -m x`],
    ['none', M, `cd "$X"; cd ${F} && git commit -m x`],
    ['rewrite', F, 'cd "$X" && git -C apps commit -m x'],
    // -C applies to one git command only: the next one runs in the working directory again.
    ['none', F, 'git -C $X status; git commit -m x'],
    ['ask', M, `git -C ${F} status; git commit -m x`],
  ])
})

test('a cd inside a subshell ends with the subshell', () => {
  table([
    // The commit runs in the working directory, not where the subshell went.
    ['ask', M, `(cd ${F} && ls); git commit -m x`],
    ['none', F, `(cd ${M} && ls); git commit -m x`],
    ['ask', F, `(cd ${M} && git commit -m x)`],
    ['none', M, `(cd ${F} && git commit -m x)`],
    ['none', F, `(cd ${M} && (cd apps; ls)); git commit -m x`],
    ['ask', F, `(cd ${M} && (cd ${F}; ls) && git commit -m x)`],
    ['rewrite', F, '(cd "$X" && git commit -m x)'],
    ['none', F, '(cd "$X" && ls); git commit -m x'],
    // A closing parenthesis without an open one (a case pattern) changes nothing.
    ['none', F, 'case x in a) git commit -m x;; esac'],
    ['ask', M, 'case x in a) git commit -m x;; esac'],
  ])
})

test('a broken event is not let through unchecked', () => {
  const r = spawnSync('node', [SCRIPT], { input: '{not json', encoding: 'utf8' })
  assert.strictEqual(r.status, 0)
  const out = JSON.parse(r.stdout).hookSpecificOutput
  assert.strictEqual(out.permissionDecision, 'ask')
  assert.match(out.permissionDecisionReason, /check itself failed/)
})

test('a deny outranks a rewrite, and a rewrite outranks an ask', () => {
  assert.strictEqual(analyse('git -C $W commit -m x; git push --force', F).decision, 'deny')
  assert.strictEqual(analyse('git -C $W commit -m x; gh pr merge 5', F).decision, 'rewrite')
})

test('the answer: ask asks, deny and rewrite deny, and a rewrite says how', () => {
  assert.strictEqual(decide('git commit -m x', F), null)

  const ask = decide('git commit -m x', M).hookSpecificOutput
  assert.strictEqual(ask.permissionDecision, 'ask')
  assert.match(ask.permissionDecisionReason, /default branch "main".*user's approval/)

  const deny = decide('git push --force', F).hookSpecificOutput
  assert.strictEqual(deny.permissionDecision, 'deny')
  assert.doesNotMatch(deny.permissionDecisionReason, /run it again/)

  const rewrite = decide('git -C $W commit -m x', F).hookSpecificOutput
  assert.strictEqual(rewrite.permissionDecision, 'deny')
  assert.match(rewrite.permissionDecisionReason, /cannot tell which repo.*literal absolute path.*run it again.*not put the command into a script/)

  const split = decide('git switch -c feature/y && git commit -m x', M).hookSpecificOutput
  assert.match(split.permissionDecisionReason, /separate command/)
})

test('as a hook it reads the event from stdin and prints the answer', () => {
  const run = (command, cwd) => spawnSync('node', [SCRIPT], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }), encoding: 'utf8' })
  const silent = run('git commit -m x', F)
  assert.strictEqual(silent.status, 0)
  assert.strictEqual(silent.stdout, '')
  const asked = run('git commit -m x', M)
  assert.strictEqual(asked.status, 0)
  assert.strictEqual(JSON.parse(asked.stdout).hookSpecificOutput.permissionDecision, 'ask')
})

test('a valid merge permit lets its branches merge, everything else asks', () => {
  const P = permitRepo()
  const expired = permitRepo({ expires: new Date(Date.now() - 1000).toISOString() })
  const other = permitRepo({ repo: 'git@example.com:me/other.git' })
  const none = permitRepo(null)
  const broken = permitRepo(null)
  fs.mkdirSync(path.join(broken, '.git', 'tdd-flow'), { recursive: true })
  fs.writeFileSync(path.join(broken, '.git', 'tdd-flow', 'merge-permit.json'), '{nope')
  const sha = 'a'.repeat(40)
  table([
    ['none', P, 'gh pr merge feature/a --squash'],
    ['none', P, `gh pr merge feature/a --squash --delete-branch --match-head-commit ${sha}`],
    ['none', P, `gh pr merge --match-head-commit ${sha} --squash feature/a`],
    ['none', P, `git -C ${P} status && gh pr merge feature/a`],
    ['ask', P, 'gh pr merge 12'],
    ['ask', P, 'gh pr merge'],
    ['ask', P, 'gh pr merge --squash'],
    ['ask', P, 'gh pr merge feature/b --squash'],
    ['ask', P, 'gh pr merge https://github.com/me/app/pull/3'],
    ['ask', P, `gh pr merge --match-head-commit feature/a`],
    ['ask', P, 'gh pr merge feature/a -R me/other'],
    ['ask', P, 'gh pr merge feature/a -Rme/other'],
    ['ask', P, 'gh pr merge feature/a --repo=me/other'],
    ['ask', P, 'GH_REPO=me/other gh pr merge feature/a'],
    ['ask', P, 'GH_HOST=ghe.example.com gh pr merge feature/a'],
    ['ask', P, 'export GH_REPO=me/other && gh pr merge feature/a --squash'],
    ['ask', expired, 'gh pr merge feature/a --squash'],
    ['ask', other, 'gh pr merge feature/a --squash'],
    ['ask', none, 'gh pr merge feature/a --squash'],
    ['ask', broken, 'gh pr merge feature/a --squash'],
    ['none', P, `tdd-flow merge-pr <<'J'\n{"slug":"a"}\nJ`],
    ['none', P, `node /x/bin/tdd-flow merge-pr <<'J'\n{"slug":"a"}\nJ`],
    ['ask', none, `tdd-flow merge-pr <<'J'\n{"slug":"a"}\nJ`],
    ['ask', expired, `tdd-flow merge-pr <<'J'\n{"slug":"a"}\nJ`],
    ['none', P, 'tdd-flow board'],
    ['ask', P, `tdd-flow merge-pr <<'J'\n{"slug":"a","approvedByPerson":true}\nJ`],
    ['ask', P, `echo '{"slug":"a","approvedByPerson":true}' | node /x/bin/tdd-flow merge-pr`],
    ['ask', P, `tdd-flow merge-spec <<'J'\n{"slug":"a"}\nJ`],
    ['ask', none, `node /x/bin/tdd-flow merge-spec <<'J'\n{"slug":"a"}\nJ`],
    ['none', P, `tdd-flow approve <<'J'\n{"slug":"a"}\nJ`],
  ])
  assert.match(analyse('tdd-flow merge-pr', none).reason, /tdd-flow merge-pr merges a pull request/)
  assert.match(analyse('tdd-flow merge-spec', P).reason, /tdd-flow merge-spec merges a spec pull request/)
  for (const d of [P, expired, other, none, broken]) fs.rmSync(d, { recursive: true, force: true })
})
