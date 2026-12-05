# Autopilot dependency queue and unattended merge - Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/tdd-flow:autopilot` starts specs in dependency order, never runs two specs of one serial group at once, and with `--merge` merges green PRs itself so a whole night runs unattended.

**Architecture:** Deterministic rules live in the tdd-flow CLI (`plugins/tdd-flow/bin/tdd-flow`, one Node.js file, commands registered in `COMMANDS` at line ~3999): new `set-depends`, `queue`, `merge-permit`, `merge-pr`. The autopilot skill calls them and only judges what they cannot (proposing dependencies, dispatching the fixer). git-guard reads the same permit file to let the run's merges through.

**Tech Stack:** Node.js (no dependencies), `node:test`, `git`, `gh` (faked in tests via `TDD_FLOW_GH_BIN`).

**Spec:** `docs/superpowers/specs/2026-12-05-autopilot-dependency-queue-design.md`

## Global Constraints

- Dependencies are written as `**Depends on:** <slug>, <slug>` or `**Depends on:** none` in the `spec.md` header, beside `Status` / `Source`. Always slugs.
- A spec without the field is not started: `skipped`, reason `no Depends on field`.
- `stack.md` key is `serial paths:` (never reuse `shared paths:`).
- A serial group is busy from start until the spec's PR is `MERGED` or `CLOSED`.
- Permit: written only by `autopilot --merge` at start; lists the `feature/<slug>` branches of the plan; expires 24 h after writing. File: `<git common dir>/tdd-flow/merge-permit.json`.
- Without a valid permit nothing merges: `merge-pr` refuses, git-guard asks.
- Merge is `gh pr merge <branch> --squash --delete-branch`, only with all checks green and the run `done`.
- On a red PR: one fixer attempt, then one rerun of the failed jobs; still red → `merge blocked`, dependents wait.
- Without `--merge` the autopilot does not poll GitHub for merges; it ends with "waiting on PR #n".
- Questions to the user follow `resolve-questions` "How a question is asked" (numbered, chat text + dialog).
- Release: tdd-flow 0.43.0, git-guard 0.2.0, bumped in both `plugin.json` and `.claude-plugin/marketplace.json`; `claude plugin validate .claude-plugin/marketplace.json` passes.
- Tests: `node --test plugins/tdd-flow/tests/` and `node --test plugins/git-guard/tests/` green.

## Review Focus

1. A dependency cycle across specs (a → b → a): `set-depends` refuses it, `queue` reports both as `skipped: dependency cycle`, never `ready`. Test in Task 1 and Task 3.
2. A dependency on a spec whose PR was **closed** without merge: the dependent stays `waiting` (`depends on <slug> (PR #n closed)`), not `ready`. Test in Task 3.
3. An expired or other-repo permit: `merge-pr` refuses and git-guard asks. Tests in Task 4 and Task 6.
4. A spec that names no file path at all: it counts as a member of every serial group (conservative), so it never runs beside a group member. Test in Task 2.
5. `merge-pr` called while the PR's CI is still pending: returns `again: true` (identical call resumes), never merges. Test in Task 5.

---

### Task 1: `Depends on` field and `tdd-flow set-depends`

**Files:**
- Modify: `plugins/tdd-flow/bin/tdd-flow` (`parseSpec` ~line 722; new `setDepends`; `COMMANDS`; exports)
- Test: `plugins/tdd-flow/tests/cli.test.cjs`

**Interfaces:**
- Produces: `parseSpec(text).dependsOn: string[] | null` (`null` = field missing, `[]` = `none`, `#<n>` entries kept as written). Command `set-depends` input `{slug, dependsOn: string[]}` → `{slug, dependsOn, committed: false}`; writes the field to `.tdd-flow/features/<slug>/spec.md` in the main checkout (after the `Status` line; replaces an existing field). Exported helper `dependencyCycle(graph: Map<string,string[]>) : string[] | null`.

- [ ] **Step 1: Failing tests**
  - `parseSpec reads Depends on`: `'**Depends on:** 62-limits, 35-f1'` → `['62-limits','35-f1']`; `'- Depends on: none'` → `[]`; no line → `null`; `'**Depends on:** #55'` → `['#55']`.
  - `set-depends writes the field and refuses unknown slugs and cycles`: in `trackedRepo()` with specs `a`, `b`: `{slug:'a', dependsOn:['b']}` → ok and `spec.md` of `a` contains `**Depends on:** b`; then `{slug:'b', dependsOn:['a']}` → error matching `/cycle: b → a → b/`; `{slug:'a', dependsOn:['zz']}` → error `/no spec folder for: zz/`; `{slug:'a', dependsOn:[]}` → `**Depends on:** none`.
- [ ] **Step 2:** `node --test plugins/tdd-flow/tests/cli.test.cjs` → the new tests FAIL.
- [ ] **Step 3:** Implement. Regex in the style of the `Source` line; `#<n>` entries are allowed by `set-depends` (they mark "no spec yet").
- [ ] **Step 4:** Tests PASS, the whole file green.
- [ ] **Step 5:** Commit `tdd-flow: Depends on field and set-depends`.

### Task 2: `serial paths` and the paths a spec touches

**Files:**
- Modify: `plugins/tdd-flow/bin/tdd-flow` (`readStack` ~line 291; new `specPaths`, `serialGroups`)
- Test: `plugins/tdd-flow/tests/cli.test.cjs`

**Interfaces:**
- Produces: `readStack().serialPaths: string[]` (from `serial paths:`, comma-separated, backticks stripped, trailing `/` kept). `specPaths(specText: string, tasksText: string): string[]` = backtick-quoted tokens that contain `/` or end in `.<ext>`. `serialGroups(paths: string[], serial: string[]): string[]` = entries of `serial` that prefix any path; when `paths` is empty → all of `serial`.

- [ ] **Step 1: Failing tests** `serialGroups`: paths `['backend/src/A.java']`, serial `['backend/','web/']` → `['backend/']`; paths `['openapi.json']`, serial `['openapi.json']` → `['openapi.json']`; paths `[]` → `['backend/','web/']`. `readStack` with `serial paths: \`backend/\`, web/` → `['backend/','web/']`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; export `specPaths`, `serialGroups`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `tdd-flow: serial paths in stack.md`.

### Task 3: `tdd-flow queue`

**Files:**
- Modify: `plugins/tdd-flow/bin/tdd-flow` (new `queue`; reuse the selection of `specs` ~line 1594, `readRun`, `runState`)
- Test: `plugins/tdd-flow/tests/cli.test.cjs`

**Interfaces:**
- Consumes: `parseSpec().dependsOn`, `dependencyCycle`, `readStack().serialPaths`, `specPaths`, `serialGroups`.
- Produces: input `{slugs?: string[], parallel?: number}` → `{ready: [{slug,title}], waiting: [{slug, why}], skipped: [{slug, why}], merged: string[], text: string}`. PR states come from one call `gh pr list --state all --json number,state,url,headRefName --limit 200`. A spec counts as merged when its `feature/<slug>` PR is `MERGED`, or when its status on the base is `implemented`/`done` with a merged PR. `ready` holds at most `parallel` minus the specs running now. `why` texts: `depends on <slug> (not started)`, `depends on <slug> (running)`, `depends on <slug> (PR #<n> open)`, `depends on <slug> (PR #<n> closed)`, `depends on <slug> (not approved)`, `depends on #<n> (no spec yet)`, `serial group <path> busy with <slug>`; skipped: `no Depends on field`, `dependency cycle: <a> → <b> → <a>`, plus every reason `specs` already gives.

- [ ] **Step 1: Failing tests** (fake gh via `fakeGh`, fake claude via `fakeClaude`):
  - `queue starts a spec whose dependencies are merged and holds the rest`: specs `a` (none), `b` (Depends on a), `c` (none, no field) → `ready` `[a]`, `waiting` `[{b, 'depends on a (not started)'}]`, and `depends on a (running)` after a run-report `running` for a, `skipped` `[{c, 'no Depends on field'}]`.
  - after gh reports `feature/a` `MERGED` → `b` in `ready`.
  - gh reports `feature/a` `CLOSED` → `b` waiting `depends on a (PR #7 closed)`.
  - serial: `stack.md` `serial paths: backend/`; `a` and `b` both name `` `backend/x.java` ``, both `none` → `ready` `[a]`, `waiting` `[{b,'serial group backend/ busy with a'}]` while a's PR is open; a spec naming no path waits too.
  - cycle written by hand in spec.md → both `skipped` with `dependency cycle`.
  - `parallel: 1` with two independent ready specs → one in `ready`, the other `waiting` `parallel limit 1`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; `text` is one line per spec, ready first.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `tdd-flow: queue orders specs by dependencies and serial groups`.

### Task 4: merge permit

**Files:**
- Modify: `plugins/tdd-flow/bin/tdd-flow` (new `mergePermit`, `readPermit`)
- Test: `plugins/tdd-flow/tests/cli.test.cjs`

**Interfaces:**
- Produces: command `merge-permit` input `{slugs: string[]}` → `{file, branches, expires}`; writes `<git common dir>/tdd-flow/merge-permit.json` = `{repo: <origin URL>, branches: ['feature/<slug>'...], expires: <ISO, now + 24 h>}` (replaces an older one). `{revoke: true}` deletes it. Helper `readPermit(): {repo, branches, expires} | null` returns `null` when missing, expired or `repo` ≠ current origin URL.

- [ ] **Step 1: Failing tests** written → `readPermit` lists `feature/a`; expires set 25 h in the past (edit file) → `null`; origin URL changed → `null`; revoke → file gone.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `tdd-flow: merge permit for one autopilot run`.

### Task 5: `tdd-flow merge-pr`

**Files:**
- Modify: `plugins/tdd-flow/bin/tdd-flow` (new `mergePr`; reuses `prChecks` ~line 1223, `syncBase` ~line 1753 run in the worktree, `cleanup` ~line 3078 logic for one slug, `queue`)
- Test: `plugins/tdd-flow/tests/cli.test.cjs` (extend `fakeGhStore` ~line 3322 with `pr checks`, `pr merge`, `run rerun` if missing)

**Interfaces:**
- Consumes: `readPermit`, `readRun`, `queue`.
- Produces: input `{slug, rerunFailed?: boolean}` → `{slug, pr, merged: boolean, step?, reason?, unblocked: string[]}`, plus `again: true` while checks are pending or sync-base's generate still runs. Steps, in order, each failing with `step` named: `permit` (branch not in `readPermit()`), `run` (run not `done` or no `prUrl`), `pr` (not `OPEN`), `sync` (sync-base in `.claude/worktrees/<slug>`; on new commits `git push` and `again`), `checks` (any `fail` bucket → `merged:false, reason:<failed check names>`; pending → `again`), `merge` (`gh pr merge feature/<slug> --squash --delete-branch`), `base` (`git fetch` + fast-forward of the local base in the main checkout), `cleanup` (this slug only). With `rerunFailed`, before `checks`: `gh run rerun <run id> --failed` for the failed runs of the head commit, once; recorded as `mergeRetried: true` in the run file, a second `rerunFailed` is refused. A failed `checks` step writes `mergeBlocked: <reason>` into the run file. `unblocked` = `queue().ready` slugs that were `waiting` on this slug before.

- [ ] **Step 1: Failing tests**
  - no permit → `{merged:false, step:'permit'}` and no `gh pr merge` in the fake gh log.
  - permit, run `done`, checks green → `merged:true`, fake gh log contains `pr merge feature/12-csv --squash --delete-branch`, worktree gone, `unblocked` lists a spec that depended on `12-csv`.
  - checks pending → `again:true`, no merge.
  - checks red → `merged:false, step:'checks', reason` names the check; run file has `mergeBlocked`.
  - `rerunFailed` twice → second refused with `/already retried/`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `tdd-flow: merge-pr merges a green PR of a permitted run`.

### Task 6: git-guard honours the permit

**Files:**
- Modify: `plugins/git-guard/hooks/scripts/guard-git-publish.cjs` (`analyseGh` ~line 449; command dispatch for `tdd-flow`)
- Test: `plugins/git-guard/tests/guard.test.cjs`
- Modify: `plugins/git-guard/README.md` (table row for `gh pr merge`)

**Interfaces:**
- Consumes: the permit file format of Task 4 (read directly: `git rev-parse --git-common-dir` in the command's directory, then `tdd-flow/merge-permit.json`; same validity rules: not expired, `repo` = `git remote get-url origin`).
- Produces: `gh pr merge <arg>` → no decision when `<arg>` is a branch listed in a valid permit; otherwise `ask` as today (a number, no argument, or no permit). `tdd-flow merge-pr` → no decision with a valid permit, `ask` (`tdd-flow merge-pr merges a pull request`) without one.

- [ ] **Step 1: Failing tests** in `repo('feature/x')` with an `origin` remote: permit for `feature/a` → `gh pr merge feature/a --squash` none; `gh pr merge 12` ask; `gh pr merge feature/b` ask; expired permit → ask; `tdd-flow merge-pr <<'J'\n{"slug":"a"}\nJ` with permit → none, without → ask.
- [ ] **Step 2:** `node --test plugins/git-guard/tests/` → FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** README row: "`gh pr merge` | asks the user, except for a branch of a running `autopilot --merge` (permit, 24 h)". Commit `git-guard: let a permitted autopilot run merge`.

### Task 7: analyze-requirements writes `Depends on`

**Files:**
- Modify: `plugins/tdd-flow/agents/requirements-analyst.md` (spec header template)
- Modify: `plugins/tdd-flow/workflows/analyze-requirements.js` (synthesis prompt; the cross-spec critic checks the field)
- Test: `plugins/tdd-flow/tests/cli.test.cjs` (`parseSpec` on the template header)

**Interfaces:**
- Consumes: `parseSpec().dependsOn`.
- Produces: every new spec has the field: slugs of existing specs, `#<n>` for an issue without a spec, `none` otherwise. Issue numbers and epic codes (`F2`, `#62`) are resolved to slugs by matching `Source` lines of existing specs.

- [ ] **Step 1:** Failing test: the header example in `requirements-analyst.md` (read the file, take the fenced header block) parses to `dependsOn` not `null`.
- [ ] **Step 2:** FAIL. **Step 3:** Edit agent and workflow text. **Step 4:** PASS.
- [ ] **Step 5:** Commit `tdd-flow: analyze-requirements writes Depends on`.

### Task 8: autopilot skill, README, release

**Files:**
- Modify: `plugins/tdd-flow/skills/autopilot/SKILL.md`
- Modify: `plugins/tdd-flow/README.md` (commands table: `set-depends`, `queue`, `merge-permit`, `merge-pr`; autopilot section)
- Modify: `plugins/tdd-flow/.claude-plugin/plugin.json` (0.43.0), `plugins/git-guard/.claude-plugin/plugin.json` (0.2.0), `.claude-plugin/marketplace.json` (both)

- [ ] **Step 1:** `argument-hint` gets `[--merge]`. New step **1a Dependencies**: for each approved spec that `queue` skips with `no Depends on field`, read its `spec.md`/`tasks.md` free text, propose slugs, ask one numbered question per spec ("How a question is asked"), then `set-depends` and one commit `docs: Depends on for <n> specs` on the base before any worktree.
- [ ] **Step 2:** Step 1b+: print `queue.text` as the plan; with `--merge` run `merge-permit {slugs: <every planned slug>}` and say until when it is valid.
- [ ] **Step 3:** Step 2 starts `queue.ready` instead of the first N runnable. Step 3: after each `runs-wait`, for each `done` spec with `--merge`: `merge-pr` (repeat while `again`); on `step:'checks'` or `step:'sync'` conflict → dispatch the `fixer` agent in `.claude/worktrees/<slug>` with the reason, then `merge-pr {rerunFailed: true}`; still not merged → note `merge blocked`. Then `queue` and start what is `ready`. Without `--merge`: no `merge-pr`; when nothing runs and only PR waits remain, stop.
- [ ] **Step 4:** Summary: merged PRs (with the session's "Decisions made by the session" per PR), open with reason, waiting with `why`; `merge-permit {revoke:true}` at the end.
- [ ] **Step 5:** README sections; version bumps; run `claude plugin validate .claude-plugin/marketplace.json` → passes; both test suites green.
- [ ] **Step 6:** Commit `tdd-flow 0.43.0, git-guard 0.2.0: dependency queue and unattended merge`.
