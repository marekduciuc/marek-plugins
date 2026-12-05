'use strict';
// push-gate: PreToolUse gate for Bash. Before Claude runs `git push` or `gh pr create`, run the target
// repo's type check, lint and tests, and scan the unpushed commits for secrets with gitleaks. A git command
// that skips the repo's own hooks (`--no-verify`) is blocked outright. With `test area` lines in .tdd-flow/stack.md only the
// areas the pushed diff touches are tested; a pass is cached per tree and command, so the same content is not tested twice.
// Exit 2 blocks the command and feeds stderr back to Claude. See plugins/tdd-flow/README.md "push-gate".
const { execSync, execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { dropHeredocs } = require('./tdd-guard-bash.cjs');

const BUDGET_MS = 540000; // all checks together; stays under the 600 s hook timeout in hooks.json, whose kill would let the push through
const MIN_CHECK_MS = 5000; // less time than this left: block instead of starting a check that cannot finish
const GIT_PUSH_RE = /\bgit(?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?))*\s+push\b/;
const PUSH_RE = new RegExp(`${GIT_PUSH_RE.source}|\\bgh\\s+pr\\s+create\\b`);
// Docs-only pushes skip the tests. No `.txt`: requirements.txt / CMakeLists.txt are build input.
const DOC_RE = /(\.(md|mdx|rst|adoc|png|jpe?g|gif|svg|webp|ico|pdf)|(^|\/)(LICENSE|NOTICE|AUTHORS|CODEOWNERS)(\.\w+)?)$/i;
// Other files no local suite tests: git's ignore list, CI and GitHub config, tdd-flow's notes, editor settings.
// Not .eslintignore/.prettierignore/.editorconfig: lint and formatters read them.
const NO_SUITE_RE = /(^|\/)(\.gitignore|\.mailmap)$|^(\.github|\.tdd-flow|\.vscode|\.idea)\//;
/** True for a changed file that no test suite checks: docs, images, .gitignore, .github/ and the like. */
const noSuite = (p) => DOC_RE.test(p) || NO_SUITE_RE.test(p);
const CACHE_LINES = 200;
const DIRTY_CMD = "git status --porcelain --untracked-files=no -- . ':(exclude).tdd-flow'";

/** True only for a `git push` that cannot publish code (--dry-run/-n or --delete/-d, no later --no-d*). */
function publishesNothing(seg) {
  const m = seg.match(GIT_PUSH_RE);
  if (!m) return false;
  const toks = seg.slice(m.index + m[0].length).split(/\s+/).filter(Boolean);
  let skip = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t === '--') break;
    if (t === '-o' || t === '--push-option') { i++; continue; }
    if (/^--no-d/.test(t)) return false;
    if (/^(?:-n|--dry-run|-d|--delete)$/.test(t)) skip = true;
  }
  return skip;
}

/**
 * Unquoted push/PR segments of a shell command with the directory each one runs in: `git -C <dir>` or
 * an earlier `cd <dir>` in the same command, also inside `( ... )` or `{ ...; }` (a subshell's cd ends with
 * the subshell), else `cwd`. `head` is the branch of `gh pr create --head/-H <branch>` (an `owner:` prefix
 * dropped). Quoted text and heredoc commit messages are not commands. `bash -c "..."` and `eval` are not
 * parsed (known gap); a quoted --head value is not read.
 */
function pushTargets(cmd, cwd) {
  const out = [];
  for (const piece of pieces(cmd)) {
    let dir = cwd;
    const outer = []; // dir before each open subshell
    for (const seg of piece.split(/[;&|\n]+/)) {
      for (let i = (seg.match(/^[\s({]*/)[0].match(/\(/g) || []).length; i > 0; i--) outer.push(dir);
      const cd = seg.match(/^[\s({]*cd\s+([^\s'(){}]+)[\s)}]*$/);
      if (cd) dir = path.resolve(dir, cd[1].replace(/^~(?=\/|$)/, process.env.HOME || '~'));
      else if (PUSH_RE.test(seg)) {
        const c = seg.match(/\bgit\s+(?:--[\w-]+(?:=\S+)?\s+)*-C\s+([^\s'()]+)/);
        const t = { seg, dir: c ? path.resolve(dir, c[1]) : dir };
        const h = /\bgh\s+pr\s+create\b/.test(seg) && seg.match(/\s(?:--head(?:=|\s+)|-H\s*)([^\s'(){}]+)/);
        if (h) t.head = h[1].replace(/^[^:/]+:/, '');
        out.push(t);
      }
      for (let i = (seg.match(/[\s)}]*$/)[0].match(/\)/g) || []).length; i > 0 && outer.length; i--) dir = outer.pop();
    }
  }
  return out;
}

/** The command and each of its `$(...)` / backtick substitutions, with quoted text and comments replaced by ''. */
function pieces(cmd) {
  let s = cmd.replace(/\\\r?\n/g, ' ');
  const subs = [];
  const SUB_RE = /\$\(([^()]*)\)|`([^`]*)`/g;
  while (SUB_RE.test(s)) {
    SUB_RE.lastIndex = 0;
    s = s.replace(SUB_RE, (_, a, b) => { subs.push(a ?? b); return "''"; });
  }
  const strip = (p) => p.replace(/'[^']*'|"(?:\\.|[^"\\])*"|(^|\s)#[^\n]*/g, (m, pre) => pre ?? "''");
  return [s, ...subs.filter((b) => !/^\s*cat\s*<</.test(b))].map(strip);
}

// A git command at the start of a segment (after `(`, shell keywords such as `then`, and VAR=value words), its global options, then the subcommand.
const GIT_PREFIX = String.raw`^[\s({]*(?:(?:if|while|until|then|do|else|time|command|exec|!)\s+)*((?:[A-Za-z_]\w*=\S*\s+)*)(?:\S*\/)?git((?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?))*)\s+`;
const GIT_CMD_RE = new RegExp(String.raw`${GIT_PREFIX}(commit|push|merge|rebase|am|cherry-pick)(?![\w-])(.*)$`);
// Subcommands after which HEAD, the branch or the working tree is not what the hook saw before the command ran.
const HEAD_CMD_RE = new RegExp(String.raw`${GIT_PREFIX}(commit|switch|checkout|merge|rebase|pull|cherry-pick|revert|am|reset|stash)(?![\w-])`);
const TAKES_VALUE_SHORT = 'mFCct'; // `git commit` short options whose value is the next word
const ATTACHED_VALUE_SHORT = 'uS'; // ... and those whose value is the rest of the same word (-uno)
const TAKES_VALUE_LONG = /^--(message|file|author|date|template|reuse-message|reedit-message|fixup|squash|cleanup|trailer|pathspec-from-file)$/;

/**
 * Why a command would skip the repo's git hooks, or '' when it does not: `--no-verify` (git also takes the
 * abbreviations `--no-veri` and `--no-verif`) on commit, push, merge, rebase, am or cherry-pick, `-n` on commit
 * (also inside a cluster such as `-anm`) and on am, `-c core.hooksPath=...`, or `HUSKY=0` in front of the command.
 * `git push -n` is a dry run. Text in quotes and in a heredoc body is a message, not a command.
 */
function skipsHooks(cmd) {
  // Heredoc bodies and single-quoted text go first: a backtick inside them is text, not a substitution.
  const plain = dropHeredocs(cmd).replace(/'[^']*'/g, "''");
  for (const piece of pieces(plain)) {
    for (const seg of piece.split(/[;&|\n]+/)) {
      const m = seg.match(GIT_CMD_RE);
      if (!m) continue;
      const [, envWords, globals, sub, rest] = m;
      if (/(^|\s)HUSKY=0\s/.test(envWords)) return `HUSKY=0 in front of \`git ${sub}\``;
      if (/\s-c\s+core\.hookspath=/i.test(globals)) return `-c core.hooksPath on \`git ${sub}\``;
      const toks = rest.split(/\s+/).map((t) => t.replace(/\)+$/, '')).filter(Boolean); // `(cd app && git commit -n)`
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t === '--') break;
        if (/^--no-veri(f|fy)?$/.test(t)) return `${t} on \`git ${sub}\``;
        if (sub === 'am' && t === '-n') return '-n (--no-verify) on `git am`';
        if (sub !== 'commit') continue;
        if (TAKES_VALUE_LONG.test(t)) { i++; continue; }
        if (!/^-[A-Za-z]/.test(t)) continue;
        for (const ch of t.slice(1)) {
          if (ch === 'n') return `-n (--no-verify) on \`git commit\``;
          if (ATTACHED_VALUE_SHORT.includes(ch)) break;
          if (TAKES_VALUE_SHORT.includes(ch)) { if (t.endsWith(ch)) i++; break; }
        }
      }
    }
  }
  return '';
}

/**
 * The git command (`git commit`, `git switch`, ...) that runs before a push or `gh pr create` in the same shell
 * command, or '' when there is none. A hook runs before the whole command: the checks would run on the state before
 * that commit or branch change, not on what is pushed (a docs-only commit made in the same command is not seen, so
 * the full suite runs for it). Scanned like skipsHooks; a dry-run or delete push does not count.
 */
function changesHeadBeforePush(cmd) {
  const plain = dropHeredocs(cmd).replace(/'[^']*'/g, "''");
  for (const piece of pieces(plain)) {
    let moved = '';
    for (const seg of piece.split(/[;&|\n]+/)) {
      if (moved && PUSH_RE.test(seg) && !publishesNothing(seg)) return moved;
      const m = moved ? null : seg.match(HEAD_CMD_RE);
      if (m) moved = `git ${m[3]}`;
    }
  }
  return '';
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A command line of .tdd-flow/stack.md (`test command (all)`, `type check command`), or null when absent/unknown/none. */
function stackField(root, label) {
  let txt;
  try { txt = fs.readFileSync(path.join(root, '.tdd-flow', 'stack.md'), 'utf8'); } catch { return null; }
  const m = txt.match(new RegExp(`^\\s*${esc(label)}:[ \\t]*(.*)$`, 'mi'));
  if (!m) return null;
  const v = m[1].trim();
  const bt = v.match(/`([^`]+)`/);
  const cmd = (bt ? bt[1] : v.replace(/^`+|`+$/g, '')).trim();
  return !cmd || /^(unknown|none|n\/a)\b/i.test(cmd) ? null : cmd;
}
const stackTestCommand = (root) => stackField(root, 'test command (all)');

/**
 * The commands of `cmds` the tdd-flow CLI has as passed on the working tree as it is now (its PASS cache:
 * `tdd-flow test`, the commit step), plus `test command (all)` when that passed. Empty when the CLI cannot tell.
 */
function passedInCli(root, cmds, env) {
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'bin', 'tdd-flow'), 'test-cached'], { cwd: root, input: JSON.stringify({ commands: cmds }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 30000, env });
    const r = JSON.parse(out).result;
    return new Set([...(Array.isArray(r.passed) ? r.passed : []), ...(r.cached === true && r.command ? [r.command] : [])]);
  } catch { return new Set(); }
}

// The gate's own record of passed checks: one line `<tree> <hash of the command>` per pass, newest first, in the
// repo's common git dir (shared by its worktrees). A pass counts only for the same tree, i.e. the same content.
const cmdHash = (cmd) => crypto.createHash('sha256').update(cmd).digest('hex').slice(0, 16);
const readPasses = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
function recordPasses(file, tree, cmds) {
  const add = cmds.map((c) => `${tree} ${cmdHash(c)}`);
  const lines = [...add, ...readPasses(file).filter((l) => !add.includes(l))].slice(0, CACHE_LINES);
  try { fs.writeFileSync(file, `${lines.join('\n')}\n`); } catch { /* cache is optional */ }
}

/** `test area (<path prefix>): \`<command>\`` lines of stack.md (the same format the tdd-flow CLI reads). */
function stackAreas(root) {
  let txt;
  try { txt = fs.readFileSync(path.join(root, '.tdd-flow', 'stack.md'), 'utf8'); } catch { return []; }
  const out = [];
  const re = /^[ \t]*[-*]?[ \t]*test area[ \t]*\(([^)]+)\)[ \t]*:[ \t]*`([^`]+)`/gmi;
  for (let m; (m = re.exec(txt));) {
    const prefix = m[1].trim().replace(/^\.\//, '').replace(/\/*$/, '/');
    const cmd = m[2].trim();
    if (prefix !== '/' && cmd && !/^(unknown|none|n\/a)\b/i.test(cmd)) out.push({ prefix, cmd });
  }
  return out;
}

/**
 * The stack.md test checks for the files the push changes (`changed`, null when unknown): with `test area` lines and
 * every changed file that needs a suite inside some area, one check per changed area; when every area changed, a file
 * lies outside all areas, or the diff is unknown, `test command (all)`.
 */
function stackTestChecks(root, changed) {
  const all = stackTestCommand(root);
  if (!all) return [];
  const full = [{ name: 'tests (.tdd-flow/stack.md)', cmd: all, fromProfile: true, stackTests: true }];
  const areas = stackAreas(root);
  if (!areas.length || !changed) return full;
  const files = changed.filter((f) => !noSuite(f));
  if (!files.length || files.some((f) => !areas.some((a) => f.startsWith(a.prefix)))) return full;
  const hit = areas.filter((a) => files.some((f) => f.startsWith(a.prefix)));
  if (hit.length === areas.length) return full;
  const cmds = [...new Set(hit.map((a) => a.cmd))];
  return cmds.map((cmd) => ({ name: `tests of ${hit.filter((a) => a.cmd === cmd).map((a) => a.prefix).join(', ')} (.tdd-flow/stack.md test area)`, cmd, fromProfile: true, stackTests: true, area: true }));
}

/** Checks for the repo root: [{name, cmd, needs}]. `needs` is a path that must exist first. `changed`: see stackTestChecks. */
function detectChecks(root, hasCmd, changed = null) {
  const has = (f) => fs.existsSync(path.join(root, f));
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  const checks = [];
  let test = null;
  if (has('package.json')) {
    let scripts = {};
    try { scripts = JSON.parse(read('package.json')).scripts || {}; } catch { /* unreadable: no scripts */ }
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
    const runS = (n) => (pm === 'npm' ? `npm run --silent ${n}` : `${pm} run ${n}`);
    const tc = ['typecheck', 'type-check', 'check-types', 'tsc'].find((n) => scripts[n]);
    if (tc) checks.push({ name: `typecheck (${tc})`, cmd: runS(tc), needs: 'node_modules' });
    else if (has('tsconfig.json') && has('node_modules/.bin/tsc')) checks.push({ name: 'typecheck (tsc)', cmd: 'npx --no-install tsc --noEmit', needs: 'node_modules' });
    if (scripts.lint) checks.push({ name: 'lint', cmd: runS('lint'), needs: 'node_modules' });
    if (scripts.test && !/no test specified/.test(scripts.test)) test = { cmd: pm === 'npm' ? 'npm test --silent' : `${pm} test`, needs: 'node_modules' };
  } else if (has('mvnw') || has('pom.xml')) {
    test = { cmd: has('mvnw') ? './mvnw -q -B test' : 'mvn -q -B test' };
  } else if (has('gradlew') || has('build.gradle') || has('build.gradle.kts')) {
    test = { cmd: has('gradlew') ? './gradlew test --quiet' : 'gradle test --quiet' };
  } else if (has('pytest.ini') || has('conftest.py') || /\[tool\.pytest/.test(read('pyproject.toml')) ||
    ((has('pyproject.toml') || has('setup.cfg') || has('tox.ini')) && (has('tests') || has('test')))) {
    const py = has('uv.lock') && hasCmd('uv') ? 'uv run pytest' : has('.venv/bin/python') ? '.venv/bin/python -m pytest' : 'python3 -m pytest';
    test = { cmd: `${py} -q`, pytest: true };
  } else if (has('go.mod')) {
    test = { cmd: 'go test ./...' };
  } else if (has('Cargo.toml')) {
    test = { cmd: 'cargo test --quiet' };
  } else if (fs.readdirSync(root).some((f) => /\.(sln|csproj)$/.test(f))) {
    test = { cmd: 'dotnet test --nologo -v q' };
  }
  // A stack profile knows the repo better than the root manifests (a monorepo has none): its type check runs
  // first, unless the test command already contains it, and its test command replaces the detected one.
  const stackTests = stackTestChecks(root, changed);
  const stackTypeCheck = stackField(root, 'type check command');
  if (stackTypeCheck && !(stackTests.length && stackTests.every((c) => c.cmd.includes(stackTypeCheck)))) {
    const i = checks.findIndex((c) => c.name.startsWith('typecheck'));
    if (i >= 0) checks.splice(i, 1);
    checks.unshift({ name: 'type check (.tdd-flow/stack.md)', cmd: stackTypeCheck, fromProfile: true });
  }
  if (stackTests.length) checks.push(...stackTests);
  else if (test) checks.push({ name: 'tests', ...test });
  return checks;
}

/**
 * Run a shell command in its own process group; on timeout kill the whole group, so a grandchild
 * (vitest worker, gradle) cannot keep the hook alive past its own timeout. Resolves {code, out, timedOut}.
 */
function runCheck(cmd, cwd, timeoutMs, env) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve({ out, ...r }); } };
    const child = spawn('/bin/sh', ['-c', cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const add = (d) => { out = (out + d).slice(-200000); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { kill(); finish({ code: null, timedOut: true }); }, timeoutMs);
    child.on('error', (e) => finish({ code: 127, out: String(e) }));
    child.on('close', (code) => finish({ code, timedOut: false }));
    // A daemon that keeps the pipes open must not stall us after the command itself exited.
    child.on('exit', (code) => setTimeout(() => { kill(); finish({ code, timedOut: false }); }, 2000).unref());
  });
}

async function main(input, env = process.env) {
  const res = { code: 0, stderr: '', stdout: '' };
  const warnings = [];
  const block = (msg) => { res.code = 2; res.stderr += `BLOCKED by tdd-flow push-gate: ${msg}\n`; return res; };
  const finish = () => { if (warnings.length) res.stdout = JSON.stringify({ systemMessage: `tdd-flow push-gate: ${warnings.join(' | ')}` }) + '\n'; return res; };

  if ((env.TDD_FLOW_PUSH_GATE || '').toLowerCase() === 'off') return res;
  let cmd = '';
  let cwd = env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const data = JSON.parse(input);
    cmd = data.tool_input?.command || '';
    if (data.cwd) cwd = data.cwd;
  } catch { return res; } // not hook JSON: let it through
  // Before anything is filtered out: a force push or a dry run that skips the hooks is still a skip.
  const skip = skipsHooks(cmd);
  if (skip) return block(`${skip} skips the repo's git hooks. Run the command without it and fix what the hook reports. If the hook itself is broken, tell the user instead of going around it.`);
  const targets = pushTargets(cmd, cwd).filter((t) => !publishesNothing(t.seg));
  if (!targets.length) return res;
  // A plain force push is denied by the global git guard anyway; don't make the user wait for the suite.
  if (targets.some((t) => GIT_PUSH_RE.test(t.seg) && /\s(--force|-f)(\s|$)/.test(t.seg))) return res;
  const moved = changesHeadBeforePush(cmd);
  if (moved) return block(`\`${moved}\` runs earlier in the same command, so the checks would run on the state before it, not on what is pushed. Run the push (and \`gh pr create\`) as a separate command, after this one.`);

  const runEnv = { ...env, CI: 'true' }; // one-shot mode for watch-by-default runners (vitest, jest)
  const git = (c, dir) => { try { return execSync(c, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, env: runEnv }).trim(); } catch { return ''; } };
  const hasCmd = (c) => !!git(`command -v ${c}`, cwd);
  const deadline = Date.now() + BUDGET_MS;

  const gitA = (args, dir) => { try { return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, env: runEnv }).trim(); } catch { return ''; } };
  const cacheFileOf = (root) => path.join(path.resolve(root, git('git rev-parse --git-common-dir', root) || '.git'), 'tdd-flow-push-gate');

  /** The checks for `rev` of the repo at `root` (see README "push-gate": own gate, pre-push hook, no code changed). */
  const planChecks = (root, rev, gitPush) => {
    const hooksDir = git('git config core.hooksPath', root) || git('git rev-parse --git-path hooks', root);
    const gitPrePush = (() => { try { fs.accessSync(path.resolve(root, hooksDir, 'pre-push'), fs.constants.X_OK); return true; } catch { return false; } })();
    let ownGate = false;
    try { ownGate = fs.readdirSync(path.join(root, '.claude', 'hooks')).some((f) => f.startsWith('pre-push-check')); } catch { /* no hooks dir */ }
    const defRef = git('git symbolic-ref --quiet --short refs/remotes/origin/HEAD', root) ||
      ['origin/main', 'origin/master'].find((r) => git(`git rev-parse --verify --quiet ${r}`, root)) || '';
    const diff = defRef ? gitA(['diff', '--name-only', '--no-renames', `${defRef}...${rev}`, '--'], root) : null;
    const changed = diff === null || (diff === '' && !gitA(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], root)) ? null : diff.split('\n').filter(Boolean);
    const noCode = changed !== null && changed.length > 0 && changed.every(noSuite);
    return ownGate || noCode || (gitPrePush && gitPush) ? [] : detectChecks(root, hasCmd, changed);
  };
  /** Whether `cmd` passed on `tree` (the gate's record), or, for an area's command, `test command (all)` did. */
  const passedOn = (passes, tree, root) => (c) => !!tree && [c.cmd, ...(c.area ? [stackTestCommand(root)] : [])].some((x) => passes.includes(`${tree} ${cmdHash(x)}`));

  const roots = new Map(); // repo root -> whether a `git push` (not only `gh pr create`) targets it
  for (const t of targets) {
    const top = git('git rev-parse --show-toplevel', t.dir);
    if (!top) continue;
    let root = top;
    if (t.head) {
      // gh pr create --head <branch>: check that branch where it is checked out, not the checkout the command runs in.
      const wt = gitA(['worktree', 'list', '--porcelain'], top).split('\n\n')
        .map((b) => ({ dir: (b.match(/^worktree (.+)$/m) || [])[1], branch: (b.match(/^branch refs\/heads\/(.+)$/m) || [])[1] }))
        .find((w) => w.dir && w.branch === t.head);
      if (wt) root = wt.dir;
      else {
        // Not checked out anywhere: its pushed head must already have passed the checks (the push of it ran them).
        const pushed = gitA(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${t.head}^{commit}`], top);
        if (!pushed) return block(`\`gh pr create --head ${t.head}\`: ${t.head} is not checked out in any worktree of ${top} and has no pushed head (origin/${t.head}), so the checks cannot run on it. Push it from its checkout first, and run \`gh pr create\` there, e.g. \`(cd <its worktree> && gh pr create ...)\`.`);
        const tree = gitA(['rev-parse', `${pushed}^{tree}`], top);
        const ok = passedOn(readPasses(cacheFileOf(top)), tree, top);
        if (!planChecks(top, pushed, false).every(ok)) return block(`\`gh pr create --head ${t.head}\`: no passing check run is recorded for the pushed head of ${t.head} (origin/${t.head}, ${pushed.slice(0, 7)}), and ${t.head} is not checked out in any worktree of ${top}. Check it out (\`git switch ${t.head}\` or a worktree) and run \`gh pr create\` there, e.g. \`(cd <its worktree> && gh pr create ...)\`.`);
        continue;
      }
    }
    roots.set(root, roots.get(root) || GIT_PUSH_RE.test(t.seg));
  }
  for (const [root, gitPush] of roots) {
    // ---- Tests, lint, type check ----
    const detected = planChecks(root, 'HEAD', gitPush);
    const tree = git('git rev-parse HEAD^{tree}', root);
    const cacheFile = cacheFileOf(root);
    const gatePassed = passedOn(readPasses(cacheFile), tree, root);
    const checks = detected.filter((c) => !gatePassed(c));
    if (checks.length) {
      let skipped = false;
      const dirty = git(DIRTY_CMD, root);
      if (dirty) return block(`uncommitted changes in ${root}; the checks run on the working tree, so commit or stash them first:\n${dirty}`);
      // A suite the tdd-flow CLI passed on these very files (`tdd-flow test`, the commit step) is not run a second time.
      const stackCmds = checks.filter((c) => c.stackTests).map((c) => c.cmd);
      const cli = stackCmds.length ? passedInCli(root, stackCmds, runEnv) : new Set();
      const allPassed = cli.has(stackTestCommand(root));
      for (const c of checks) {
        if (c.needs && !fs.existsSync(path.join(root, c.needs))) return block(`${c.needs} is missing in ${root} - install dependencies first (e.g. \`npm ci\`).`);
        if (c.stackTests && (cli.has(c.cmd) || (c.area && allPassed))) continue;
        const left = deadline - Date.now();
        if (left < MIN_CHECK_MS) return block(`${c.name} not run: the ${BUDGET_MS / 1000} s check budget is used up.`);
        const r = await runCheck(c.cmd, root, left, runEnv);
        if (r.timedOut) return block(`${c.name} (\`${c.cmd}\`) timed out after ${Math.round(left / 1000)} s (shared check budget; a first run may still be filling the dependency cache, retry once).`);
        if (r.code === 0 || (c.pytest && r.code === 5)) continue; // pytest 5 = no tests collected
        // The stack profile declares its commands as the repo's checks: one that cannot run must not let the push through.
        if (r.code === 127 && c.fromProfile) {
          return block(`${c.name} (\`${c.cmd}\`) exited 127: a command it runs was not found. Install the dependencies (e.g. \`npm ci\`), or make the tool available on the hook's PATH (Claude Code's environment, not your login shell: nvm, pyenv, asdf and sdkman shims may be missing there), then push again:\n${r.out.trim().split('\n').slice(-20).join('\n')}`);
        }
        if (r.code === 127 || (c.pytest && /No module named pytest/.test(r.out))) { warnings.push(`${c.name} skipped, tool not found (\`${c.cmd}\`)`); skipped = true; continue; }
        return block(`${c.name} failed (\`${c.cmd}\`, exit ${r.code}). Fix these before pushing:\n${r.out.trim().split('\n').slice(-40).join('\n')}`);
      }
      const after = git(DIRTY_CMD, root);
      if (after) return block(`the checks modified tracked files (a lint --fix or formatter?). Review and commit them, then push again:\n${after}`);
      // A skipped check verified nothing, so this tree is not marked as passed.
      if (tree && !skipped) recordPasses(cacheFile, tree, checks.map((c) => c.cmd));
    }

    // ---- Secret scan on commits that are on no remote yet ----
    if (!hasCmd('gitleaks')) { warnings.push('gitleaks is not installed, secret scan skipped (`brew install gitleaks`)'); continue; }
    const left = deadline - Date.now();
    if (left < MIN_CHECK_MS) return block('secret scan not run: the check budget is used up.');
    const g = await runCheck('gitleaks git --no-banner --redact --exit-code 3 --log-level warn --log-opts="HEAD --not --remotes" .', root, left, runEnv);
    if (g.timedOut) return block(`secret scan timed out after ${Math.round(left / 1000)} s.`);
    if (g.code === 3) return block(`gitleaks found secrets in unpushed commits of ${root}. Remove them from the commits, or add the fingerprint of a false positive to .gitleaksignore:\n${g.out.trim().split('\n').slice(-40).join('\n')}`);
    if (g.code !== 0) warnings.push(`gitleaks could not scan (exit ${g.code}), secret scan skipped: ${g.out.trim().split('\n').slice(-2).join(' ')}`);
  }
  return finish();
}

if (require.main === module) {
  let input = '';
  process.stdin.on('data', (c) => { input += c; });
  process.stdin.on('end', async () => {
    const r = await main(input);
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exit(r.code);
  });
}

module.exports = { main, pushTargets, skipsHooks, changesHeadBeforePush, publishesNothing, detectChecks, stackField, stackTestCommand, stackAreas, stackTestChecks, noSuite, runCheck };
