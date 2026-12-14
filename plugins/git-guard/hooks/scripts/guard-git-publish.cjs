#!/usr/bin/env node
// PreToolUse hook (matcher: Bash): escalates risky git, gh and publish commands to "ask" or "deny".
// Safe commands get no decision on purpose: the settings allow rules (git add/commit/push) approve them per subcommand.
// A command the guard cannot read (a path variable, a wrapper, a branch change before the commit) is a third
// case, "rewrite": it is denied with an instruction, so the agent runs it again in a form the guard can check.
// Asking the user there would stop an unattended session for a command that is usually harmless.
'use strict'

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

/**
 * The command behind a wrapper that only changes the environment or the priority (`env -u CI npm test`,
 * `time git status`, `nice -n 10 ...`, `nohup ...`, `command git ...`, `timeout 60 ...`, `stdbuf -oL ...`), or null when the line is no such wrapper or has
 * an option this function does not know (`env -S`, `nohup --`): then the wrapper rule decides. `command -v` runs nothing.
 */
function unwrap(tokens) {
  const name = tokens[0]
  let i = 1
  if (name === 'nohup') { /* no options */ }
  else if (name === 'time') { while (tokens[i] === '-p') i++ }
  else if (name === 'nice') { if (tokens[i] === '-n') i += 2; else if (/^-(n?\d+|-adjustment=\d+)$/.test(tokens[i] || '')) i++ }
  else if (name === 'env') {
    for (;;) {
      const w = tokens[i] || ''
      if (w === '-i' || w === '-' || /^--unset=/.test(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) i++
      else if (w === '-u') i += 2
      else break
    }
  } else if (name === 'command') { if (/^-[vV]$/.test(tokens[i] || '')) return [] } // `command -v git` only looks the name up
  else if (name === 'timeout' || name === 'gtimeout') {
    for (;;) {
      const w = tokens[i] || ''
      if (/^(-[fpv]|--foreground|--preserve-status|--verbose|-[sk].+|--signal=.*|--kill-after=.*)$/.test(w)) i++
      else if (/^(-[sk]|--signal|--kill-after)$/.test(w)) i += 2 // the value is the next word
      else break
    }
    if (!/^(\d+(\.\d*)?|\.\d+)[smhd]?$/.test(tokens[i] || '')) return null // the DURATION
    i++
  } else if (name === 'stdbuf' || name === 'gstdbuf') {
    for (;;) {
      const w = tokens[i] || ''
      if (/^(-[ioe].+|--(input|output|error)=.*)$/.test(w)) i++
      else if (/^(-[ioe]|--(input|output|error))$/.test(w)) i += 2 // the MODE is the next word
      else break
    }
  } else return null
  if (i >= tokens.length || tokens[i].startsWith('-')) return null
  // `env cd x` runs /usr/bin/cd in a child and does not move the shell; `time cd` and `command cd` do.
  if (/^(env|nice|nohup|g?timeout|g?stdbuf)$/.test(name) && /^(cd|pushd|popd)$/.test(tokens[i])) return null
  return tokens.slice(i)
}

const KEYWORD = /\b(git|gh|mvnw?|gradlew?|npm|pnpm|yarn|npx|tdd-flow)\b/
const WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'eval', 'xargs', 'exec', 'env', 'command', 'nohup', 'sudo', 'time', 'nice', 'watch', 'parallel', 'timeout', 'gtimeout', 'stdbuf', 'gstdbuf'])
const BRANCH_CHANGERS = new Set(['checkout', 'switch', 'worktree', 'stash', 'reset', 'pull', 'update-ref', 'rebase', 'merge', 'symbolic-ref', 'cherry-pick', 'revert', 'am'])
// Marker segments for the parentheses of a subshell: a `cd` inside `( ... )` ends with it.
const OPEN = '\u0000('
const CLOSE = '\u0000)'
const RANK = { none: 0, ask: 1, rewrite: 2, deny: 3 }

/**
 * Splits a shell command into segments (simple commands) of word tokens. Quotes and escapes are resolved,
 * comments are skipped, and the bodies of $(...) and backticks are collected in `subs` (also those inside
 * unquoted heredoc bodies, which the shell expands). Heredoc bodies are skipped as words but kept in `heredocs`.
 */
function tokenize(src) {
  const segments = [[]]
  const subs = []
  const heredocs = []
  let word = null
  let pendingHeredocs = []
  let i = 0
  const cur = () => segments[segments.length - 1]
  const endWord = () => { if (word !== null) { cur().push(word); word = null } }
  const endSegment = () => { endWord(); if (cur().length) segments.push([]) }
  const add = (s) => { word = (word === null ? '' : word) + s }

  // Reads a $( ... ) body starting after "$(", honouring nested parentheses and quotes. Returns end index.
  function readSubstitution(start) {
    let depth = 1, j = start
    while (j < src.length && depth > 0) {
      const c = src[j]
      if (c === '\\') { j += 2; continue }
      if (c === "'") { const k = src.indexOf("'", j + 1); j = k < 0 ? src.length : k + 1; continue }
      if (c === '"') {
        // A ")" inside double quotes does not close the substitution.
        j++
        while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
        j++
        continue
      }
      if (c === '(') depth++
      else if (c === ')') depth--
      j++
    }
    subs.push(src.slice(start, j - 1))
    return j
  }

  function skipHeredocBodies() {
    // i points just after a newline: skip one body per pending heredoc.
    for (const h of pendingHeredocs) {
      const body = []
      while (i < src.length) {
        const nl = src.indexOf('\n', i)
        const start = i
        const line = src.slice(i, nl < 0 ? src.length : nl)
        i = nl < 0 ? src.length : nl + 1
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break
        body.push(line)
        if (!h.quoted) collectSubstitutions(start, start + line.length)
      }
      heredocs.push(body.join('\n'))
    }
    pendingHeredocs = []
  }

  // An unquoted heredoc body expands $(...) and backticks: collect them like substitutions in the command.
  function collectSubstitutions(from, to) {
    let j = from
    while (j < to) {
      if (src[j] === '\\') { j += 2; continue }
      if (src[j] === '$' && src[j + 1] === '(') { j = readSubstitution(j + 2); continue }
      if (src[j] === '`') { const k = src.indexOf('`', j + 1); subs.push(src.slice(j + 1, k < 0 ? to : k)); j = k < 0 ? to : k + 1; continue }
      j++
    }
  }

  while (i < src.length) {
    const c = src[i]
    if (c === '\\') { if (src[i + 1] === '\n') { i += 2; continue } add(src[i + 1] || ''); i += 2; continue }
    if (c === "'") { const k = src.indexOf("'", i + 1); add(src.slice(i + 1, k < 0 ? src.length : k)); i = k < 0 ? src.length : k + 1; continue }
    if (c === '"') {
      let j = i + 1, s = ''
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < src.length) { s += src[j + 1]; j += 2; continue }
        if (src[j] === '$' && src[j + 1] === '(') { const end = readSubstitution(j + 2); s += src.slice(j, end); j = end; continue }
        if (src[j] === '`') { const k = src.indexOf('`', j + 1); subs.push(src.slice(j + 1, k < 0 ? src.length : k)); s += src.slice(j, k < 0 ? src.length : k + 1); j = k < 0 ? src.length : k + 1; continue }
        s += src[j]; j++
      }
      add(s); i = j + 1; continue
    }
    if (c === '$' && src[i + 1] === '(') { const end = readSubstitution(i + 2); add(src.slice(i, end)); i = end; continue }
    if (c === '`') { const k = src.indexOf('`', i + 1); subs.push(src.slice(i + 1, k < 0 ? src.length : k)); add(src.slice(i, k < 0 ? src.length : k + 1)); i = k < 0 ? src.length : k + 1; continue }
    if (c === '#' && word === null) { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue }
    if (c === '\n') { endSegment(); i++; skipHeredocBodies(); continue }
    if (c === ' ' || c === '\t') { endWord(); i++; continue }
    if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      endWord()
      let j = i + 2
      const strip = src[j] === '-'
      if (strip) j++
      while (src[j] === ' ' || src[j] === '\t') j++
      const m = /^(['"]?)([A-Za-z0-9_.-]+)\1/.exec(src.slice(j))
      if (m) { pendingHeredocs.push({ delim: m[2], strip, quoted: m[1] !== '' }); i = j + m[0].length } else i = j
      continue
    }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') {
      // "2>&1" and ">&" are redirections, not separators.
      if (c === '&' && (src[i - 1] === '>' || src[i + 1] === '>')) { add(c); i++; continue }
      endSegment()
      if (c === '(' || c === ')') { cur().push(c === '(' ? OPEN : CLOSE); endSegment() }
      i++; continue
    }
    if ((c === '{' || c === '}') && word === null && /[\s;]|^$/.test(src[i + 1] || '')) { endSegment(); i++; continue }
    add(c); i++
  }
  endSegment()
  return { segments: segments.filter(s => s.length), subs, heredocs }
}

/** Runs a read-only git command in `dir`; returns trimmed stdout, or null if it fails. */
function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim()
  } catch (e) {
    return null
  }
}

/**
 * Branches a valid merge permit of the repo at `dir` lists, or null. The permit is written by `tdd-flow merge-permit`
 * to <git common dir>/tdd-flow/merge-permit.json as {repo, branches, expires}; it counts when `repo` is the origin URL
 * of `dir`, `branches` is an array and `expires` is in the future. Anything unreadable gives null.
 */
function permittedBranches(dir) {
  if (!dir) return null
  const url = git(dir, ['remote', 'get-url', 'origin'])
  const common = git(dir, ['rev-parse', '--git-common-dir'])
  if (!url || !common) return null
  try {
    const permit = JSON.parse(fs.readFileSync(path.join(path.resolve(dir, common), 'tdd-flow', 'merge-permit.json'), 'utf8'))
    if (!permit || permit.repo !== url || !Array.isArray(permit.branches) || !(Date.parse(permit.expires) > Date.now())) return null
    return permit.branches
  } catch (e) {
    return null
  }
}

/** Branch names treated as the default branch: main, master, origin/HEAD and init.defaultBranch. */
function defaultBranches(dir) {
  const set = new Set(['main', 'master'])
  const head = git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (head) set.add(head.replace(/^origin\//, ''))
  const init = git(dir, ['config', '--get', 'init.defaultBranch'])
  if (init) set.add(init)
  return set
}

/** Names the shell itself sets or reads: a value assigned to them is not a plain path variable. */
const SHELL_NAMES = /^(GIT_.*|PWD|OLDPWD|IFS|CDPATH|HOME|PATH)$/

/**
 * Variables that certainly hold a literal absolute path: `NAME=/abs/path;` statements at the very start of the
 * command (they run unconditionally in the current shell). A name is dropped when it is assigned twice, is a
 * shell-managed name, appears anywhere later other than as $NAME or ${NAME} (reassignment, read, unset, for),
 * or is used inside single quotes, where the shell does not expand it. Any IFS in the command drops all.
 */
function prefixVars(command) {
  const vars = new Map()
  const twice = new Set()
  const statement = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(\/[A-Za-z0-9_.\/@+-]*)[ \t]*[;\n]/
  let rest = command
  for (let m; (m = statement.exec(rest)); rest = rest.slice(m[0].length)) {
    if (vars.has(m[1])) twice.add(m[1])
    vars.set(m[1], m[2])
  }
  if (!vars.size || /\bIFS\b/.test(command)) return new Map()
  for (const name of [...vars.keys()]) {
    const uses = new RegExp(`\\$\\{${name}\\}|\\$${name}(?![A-Za-z0-9_])`, 'g')
    const elsewhere = new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`)
    const singleQuoted = new RegExp(`'[^']*\\$\\{?${name}(?![A-Za-z0-9_])[^']*'`)
    if (twice.has(name) || SHELL_NAMES.test(name) || elsewhere.test(rest.replace(uses, '')) || singleQuoted.test(command)) vars.delete(name)
  }
  return vars
}

/** Flags in a short-option cluster such as "-fu", or null for other tokens. */
const shortFlags = (t) => (/^-[A-Za-z]+$/.test(t) ? t.slice(1) : null)

/**
 * Decision for one shell command: {decision: none|ask|rewrite|deny, reason, how, branchChanged}. `how` tells how
 * to rewrite the command and is set for `rewrite` only. `inheritedBranchChange` is
 * true when an enclosing command may switch branches, so branch-dependent checks cannot trust the current branch.
 */
function analyse(command, cwd, inheritedBranchChange = false, inheritedVars = null) {
  const result = { decision: 'none', reason: '', how: '', branchChanged: false }
  const raise = (decision, reason, how = '') => { if (RANK[decision] > RANK[result.decision]) { result.decision = decision; result.reason = reason; result.how = how } }
  if (!KEYWORD.test(command)) return result

  const { segments, subs, heredocs } = tokenize(command)
  // Bodies of $(...) and backticks are commands too: they get the same checks. Their position relative to the
  // outer segments is not tracked, so a branch change on either side counts for all (conservative both ways).
  // After a cd/pushd/popd the substitution's repo is unknown: branch-dependent checks then ask.
  const subDir = segments.some(t => /^(cd|pushd|popd)$/.test(t[0])) ? '' : cwd
  // Path variables set at the start of the command. A sourced file or eval can change them unseen: then none
  // is trusted. $(...) bodies inherit them; a heredoc script runs in a child shell and does not.
  const first = (t) => t.find(w => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) || ''
  const vars = segments.some(t => /^(source|\.|eval)$/.test(first(t))) ? new Map() : (inheritedVars || prefixVars(command))
  const expand = (arg) => arg.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => (vars.has(a || b) ? vars.get(a || b) : m))
  const checkSubs = (changed) => subs.map(s => analyse(s, subDir, changed, vars))
  const subChanged = checkSubs(inheritedBranchChange).some(r => r.branchChanged)
  // A heredoc fed to a shell (`bash <<EOF`, `cat <<EOF | sh`) is a script: check its body as a command.
  const runsShell = segments.some(t => /^(bash|sh|zsh|dash|ksh|source|\.)$/.test(path.basename(t[0] || '')))
  const scripts = runsShell ? heredocs.filter(b => KEYWORD.test(b)) : []

  let dir = cwd
  let dirKnown = Boolean(cwd)
  let branchChanged = inheritedBranchChange || subChanged
  const home = os.homedir()
  const resolveDir = (base, arg) => path.resolve(base, arg.replace(/^~(?=$|\/)/, home))
  const unreadable = (arg) => /[$`]|^~[^/]/.test(arg)
  // A literal absolute path names the directory whatever came before it.
  const isLiteralAbsolute = (arg) => /^(\/|~(\/|$))/.test(arg)

  // The directory as it was before each open subshell: `(cd x && ...)` does not move the commands after it.
  const outer = []
  for (let tokens of segments) {
    if (tokens[0] === OPEN) { outer.push({ dir, dirKnown }); continue }
    if (tokens[0] === CLOSE) { const before = outer.pop(); if (before) ({ dir, dirKnown } = before); continue }
    // Leading `!` and variable assignments (GIT_* can redirect git to another repo), then a wrapper that runs the rest
    // of the line unchanged (`env`, `time`, `nice`, `nohup`, `command`, `timeout`, `stdbuf`): repeated, because each can follow the other
    // (`time FOO=1 env -u CI git push`). What is left is checked as the command itself.
    for (;;) {
      while (tokens.length && (tokens[0] === '!' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) {
        if (/^GIT_/.test(tokens[0])) raise('ask', `${tokens[0].split('=')[0]} changes which repo git uses`)
        tokens = tokens.slice(1)
      }
      const rest = tokens.length ? unwrap(tokens) : null
      if (!rest) break
      for (const w of tokens.slice(1, tokens.length - rest.length)) {
        if (/^GIT_[A-Za-z0-9_]*=/.test(w)) raise('ask', `${w.split('=')[0]} changes which repo git uses`)
      }
      tokens = rest
    }
    if (!tokens.length) continue
    const cmd = tokens[0]
    const base = path.basename(cmd)
    if ((cmd === 'export' || cmd === 'declare' || cmd === 'typeset') && tokens.slice(1).some(t => /^GIT_/.test(t))) {
      raise('ask', 'exporting a GIT_* variable changes which repo git uses')
      continue
    }

    if (cmd === 'cd') {
      const arg = tokens[1] === undefined ? undefined : expand(tokens[1])
      if (arg === undefined) dir = home
      else if (arg === '-' || unreadable(arg)) dirKnown = false
      else { dir = resolveDir(dir || home, arg); if (isLiteralAbsolute(arg)) dirKnown = true }
      continue
    }
    if (cmd === 'pushd' || cmd === 'popd') { dirKnown = false; continue }
    if (WRAPPERS.has(base)) {
      if (KEYWORD.test(tokens.slice(1).join(' '))) {
        // Inline code (`bash -c "..."`, `eval "..."`) can be run directly. A script file or another wrapper
        // has no direct form the guard could check, so the user decides.
        const inline = base === 'eval' || (/^(bash|sh|zsh|dash)$/.test(base) && tokens.some(t => /^-[a-z]*c$/.test(t)))
        const reason = `a git/gh/publish command run through "${base}" cannot be checked`
        if (inline) raise('rewrite', reason, `Run that command directly, without "${base}"`)
        else raise('ask', reason)
      }
      continue
    }
    if ((base === 'git' || base === 'gh') && cmd !== base) { raise('rewrite', `"${cmd}" is called by path and cannot be checked`, `Call it as "${base}"`); continue }

    if (cmd === 'git') analyseGit(tokens.slice(1))
    else if (cmd === 'gh') analyseGh(tokens.slice(1))
    else if (base === 'tdd-flow' || (base === 'node' && path.basename(tokens[1] || '') === 'tdd-flow')) {
      const sub = tokens[base === 'node' ? 2 : 1]
      // approvedByPerson is the status pane's merge PR button: from Claude it is never covered by the permit.
      if (sub === 'merge-pr' && (/approvedByPerson/.test(command) || !(dirKnown && permittedBranches(dir)))) raise('ask', 'tdd-flow merge-pr merges a pull request')
      // A spec PR is never on an autopilot's permit: the status pane's merge button is the only unasked caller.
      if (sub === 'merge-spec') raise('ask', 'tdd-flow merge-spec merges a spec pull request')
    }
    else if (/^(\.\/)?mvnw?$/.test(cmd) && tokens.some(t => t === 'deploy' || /^release:[a-z-]+$/.test(t))) raise('ask', 'Maven deploy/release publishes artifacts')
    else if (/^(\.\/)?gradlew?$/.test(cmd) && tokens.some(t => /^publish[A-Za-z]*$|^uploadArchives$/.test(t))) raise('ask', 'Gradle publish publishes artifacts')
    else if (/^(npm|pnpm|yarn)$/.test(cmd) && (tokens[1] === 'publish' || (cmd === 'npm' && tokens[1] === 'version'))) raise('ask', `${cmd} ${tokens[1]} publishes or versions a package`)
    else if (cmd === 'npx' && tokens.includes('changeset') && tokens.includes('publish')) raise('ask', 'changeset publish publishes packages')
  }
  // Second pass over the substitutions and scripts, now knowing whether the outer command changes branches.
  for (const r of [...checkSubs(branchChanged), ...scripts.map(b => analyse(b, subDir, branchChanged))]) {
    raise(r.decision, r.reason, r.how)
    if (r.branchChanged) branchChanged = true
  }
  result.branchChanged = branchChanged
  return result

  function analyseGit(args) {
    let gitDir = dir
    // -C applies to this git command only: it does not move the shell, so it never changes `dirKnown`.
    let known = dirKnown
    let i = 0
    // Global options before the subcommand.
    while (i < args.length && args[i].startsWith('-')) {
      const a = args[i]
      if (a === '-C') { const d = expand(args[i + 1] || ''); if (unreadable(d)) known = false; else { gitDir = resolveDir(gitDir || home, d); if (isLiteralAbsolute(d)) known = true } i += 2; continue }
      if (a === '-c' || /^--(git-dir|work-tree|namespace|exec-path|config-env)(=|$)/.test(a)) {
        raise('ask', `git ${a} can change hooks or the target repo`)
        i += a.includes('=') ? 1 : 2
        continue
      }
      i++
    }
    const sub = args[i]
    const rest = args.slice(i + 1)
    if (!sub) return
    const where = () => (known && gitDir ? gitDir : null)

    if (sub === 'reset' && rest.includes('--hard')) { raise('deny', "'git reset --hard' is never run by Claude. Ask the user to run it themselves"); return }
    if (sub === 'cherry-pick') { raise('ask', 'git cherry-pick rewrites or combines history'); branchChanged = true; return }
    if (sub === 'merge' || sub === 'rebase') { analyseMergeRebase(sub, rest, where()); branchChanged = true; return }
    if (sub === 'tag') {
      const listing = rest.length === 0 || rest.some(t => t === '-l' || t === '--list' || t === '--contains' || t === '--points-at')
      if (!listing) raise('ask', 'git tag creates or changes a release tag')
      return
    }
    if (sub === 'commit') { analyseCommit(rest, where()); return }
    if (sub === 'push') { analysePush(rest, where()); return }
    if (BRANCH_CHANGERS.has(sub)) { branchChanged = true; return }
    if (sub === 'branch' && rest.some(t => /^-(f|m|M|c|C)$|^--(force|move|copy)$/.test(t))) branchChanged = true
  }

  /** Current branch, or null with an "ask" raised when it cannot be known safely. */
  function currentBranch(gitDir, action) {
    if (!gitDir) { raise('rewrite', `cannot tell which repo this git ${action} runs in`, 'Give git the repo as a literal absolute path (`git -C /abs/path ...`, no shell variable and no `$(...)`), or run git plainly in the working directory without a `cd` before it'); return null }
    if (branchChanged) { raise('rewrite', `the branch changes earlier in this command, so the git ${action} target cannot be checked`, `Run the git ${action} as a separate command, after the one that changes the branch`); return null }
    const b = git(gitDir, ['branch', '--show-current'])
    if (!b) { raise('ask', `git ${action} on a detached HEAD, an empty repo or a path that is not a repo`); return null }
    return b
  }

  /**
   * git merge / rebase: free on a feature branch, which only that branch's history touches. Asks on the default
   * branch, and for `git rebase <upstream> <branch>`, which first switches to <branch>.
   */
  function analyseMergeRebase(sub, rest, gitDir) {
    const takesValue = sub === 'merge' ? new Set(['-m', '-F', '-s', '-X', '--message', '--file', '--strategy', '--strategy-option', '--into-name'])
      : new Set(['--onto', '-s', '-X', '--strategy', '--strategy-option', '-x', '--exec'])
    const positional = []
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i]
      if (sub === 'rebase' && (t === '-x' || /^--exec(=|$)/.test(t))) { raise('ask', 'git rebase --exec runs commands this guard cannot check'); return }
      if (takesValue.has(t)) { i++; continue }
      if (!t.startsWith('-')) positional.push(t)
    }
    if (sub === 'rebase' && positional.length > 1) { raise('ask', `git rebase ${positional[1]} first switches to that branch`); return }
    const branch = currentBranch(gitDir, sub)
    if (branch && defaultBranches(gitDir).has(branch)) raise('ask', `git ${sub} on the default branch "${branch}"`)
  }

  function analyseCommit(rest, gitDir) {
    const takesValue = new Set(['-m', '-F', '-C', '-c', '-t', '--author', '--date', '--file', '--message', '--template', '--fixup', '--squash', '--trailer', '--cleanup', '--reuse-message', '--reedit-message'])
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i]
      if (t === '--no-verify') raise('ask', 'git commit --no-verify skips the pre-commit hooks')
      const flags = shortFlags(t)
      if (flags) {
        if (flags.includes('n')) raise('ask', 'git commit -n skips the pre-commit hooks')
        if (/[mFCct]$/.test(flags)) i++
        continue
      }
      if (takesValue.has(t)) i++
    }
    const branch = currentBranch(gitDir, 'commit')
    if (branch && defaultBranches(gitDir).has(branch)) raise('ask', `git commit on the default branch "${branch}"`)
  }

  function analysePush(rest, gitDir) {
    const positional = []
    const takesValue = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec'])
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i]
      if (/^--(force|force-with-lease|force-if-includes|mirror)(=|$)/.test(t)) { raise('deny', `force-push (${t}) is never run by Claude. Ask the user to run it themselves`); continue }
      if (/^--(all|branches|tags|follow-tags|delete|prune|no-verify)$/.test(t)) { raise('ask', `git push ${t}`); continue }
      if (/^--(repo|receive-pack|exec)(=|$)/.test(t)) { raise('ask', `git push ${t.split('=')[0]} changes the push target`); if (!t.includes('=')) i++; continue }
      if (takesValue.has(t)) { i++; continue }
      if (t.startsWith('--')) continue
      const flags = shortFlags(t)
      if (flags) {
        if (flags.includes('f')) raise('deny', `force-push (${t}) is never run by Claude. Ask the user to run it themselves`)
        if (flags.includes('d')) raise('ask', 'git push -d deletes a remote branch')
        if (flags.endsWith('o')) i++
        continue
      }
      positional.push(t)
    }
    const [remote, ...refspecs] = positional
    for (const r of refspecs) if (r.startsWith('+')) raise('deny', `force-push refspec "${r}" is never run by Claude. Ask the user to run it themselves`)
    // A target built by expansion ($var, $(...), backticks, globs, braces) cannot be checked.
    const computed = positional.find(t => /[$`{}?*[]/.test(t))
    if (computed) { raise('rewrite', `git push target "${computed}" is computed and cannot be checked`, 'Name the remote and the branch literally'); return }
    if (remote && remote !== 'origin') raise('ask', `git push to "${remote}", not origin`)

    const branch = currentBranch(gitDir, 'push')
    if (!branch) return
    const defaults = defaultBranches(gitDir)
    if (!refspecs.length) {
      if (defaults.has(branch)) { raise('ask', `git push of the default branch "${branch}"`); return }
      const target = git(gitDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}'])
      if (!remote && !target) { raise('rewrite', 'git push without a refspec, and the push target cannot be resolved', 'Name the target: `git push -u origin <branch>`'); return }
      if (target && defaults.has(target.replace(/^[^/]+\//, ''))) raise('ask', `git push of "${branch}" goes to the default branch "${target}"`)
      return
    }
    for (const r of refspecs) {
      if (r.startsWith(':')) { raise('ask', `git push "${r}" deletes a remote branch`); continue }
      if (r.includes('*') || /^refs\/(?!heads\/)/.test(r) || r.includes('refs/tags/')) { raise('ask', `git push refspec "${r}" is not a plain branch`); continue }
      const [src, dst] = r.replace(/^\+/, '').split(':')
      const target = (dst || src).replace(/^refs\/heads\//, '')
      const name = target === 'HEAD' || target === '@' ? branch : target
      if (defaults.has(name)) raise('ask', `git push "${r}" targets the default branch "${name}"`)
    }
  }

  function analyseGh(args) {
    const [group, action] = args
    if (group === 'pr' && action === 'merge') {
      // Allowed only for the branch named as the first positional argument, when a valid permit lists it.
      // Flags that take a value are skipped with it, so a sha is never taken for the branch.
      const withValue = /^(-b|--body|-F|--body-file|-t|--subject|-A|--author-email|-R|--repo|--match-head-commit)$/
      let branch
      for (let j = 2; j < args.length; j++) {
        if (withValue.test(args[j])) { j++; continue }
        if (args[j].startsWith('-')) continue
        branch = args[j]
        break
      }
      // -R/--repo (also attached `-Rx/y`) and GH_REPO/GH_HOST anywhere in the command point gh at another repo.
      const otherRepo = args.some(t => /^(-R|--repo)/.test(t)) || /\bGH_(REPO|HOST)=/.test(command)
      const listed = branch && !otherRepo && dirKnown && !unreadable(branch) ? permittedBranches(dir) : null
      if (!listed || !listed.includes(branch)) raise('ask', 'gh pr merge merges a pull request')
    }
    else if (group === 'release' && /^(create|upload|edit|delete|delete-asset)$/.test(action || '')) raise('ask', `gh release ${action} changes a release`)
    else if (group === 'api') {
      const i = args.findIndex(t => t === '-X' || t === '--method')
      const method = i >= 0 ? (args[i + 1] || '').toUpperCase() : (args.find(t => /^(-X|--method=)/.test(t)) || '').replace(/^(-X|--method=)/, '').toUpperCase()
      const writes = /^(POST|PUT|PATCH|DELETE)$/.test(method) || args.some(t => /^(-f|-F|--field|--raw-field|--input)$/.test(t))
      if (writes && args.some(t => /\/(merge|merges|releases|git\/refs|git\/tags)(\/|$)/.test(t))) raise('ask', 'gh api call that merges, releases or moves refs')
    }
  }
}

function main() {
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', d => { input += d })
  process.stdin.on('end', () => {
    let out
    try {
      const data = JSON.parse(input || '{}')
      const command = (data.tool_input && data.tool_input.command) || ''
      out = decide(command, data.cwd || process.env.CLAUDE_PROJECT_DIR || '')
    } catch (e) {
      // A guard that fails must not let the command through unchecked.
      out = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `git guard: the check itself failed (${e.message}), so this command was not checked.` } }
    }
    if (out) process.stdout.write(JSON.stringify(out))
  })
}

/** The hook's answer for one command, or null when the guard has no objection. */
function decide(command, cwd) {
  const { decision, reason, how } = analyse(command, cwd)
  if (decision === 'none') return null
  const text = decision === 'deny'
    ? `git guard: ${reason}.`
    : decision === 'rewrite'
      ? `git guard: ${reason}. ${how}, then run it again: the rewritten command is checked as usual. Do not get around this check another way, and do not put the command into a script.`
      : `git guard: ${reason}. Needs the user's approval in the current turn (rules §2).`
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision === 'ask' ? 'ask' : 'deny', permissionDecisionReason: text } }
}

if (require.main === module) main()
module.exports = { analyse, decide, tokenize, prefixVars }
