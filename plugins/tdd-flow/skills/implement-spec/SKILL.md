---
name: implement-spec
description: This skill should be used when the user runs /tdd-flow:implement-spec, usually as the prompt of a background session the tdd-flow autopilot started in a spec's worktree. It implements one approved spec unattended - all tasks through tdd-implement, a simplification pass over the whole PR, a code review (the built-in `/code-review`) with one fix round, then push, a pull request and its first CI run (one repair when it is red) - and records the result for the autopilot.
argument-hint: "<feature-slug> [base-branch]"
---

# Implement one spec unattended

Input: $ARGUMENTS - the feature slug, optionally followed by the base branch (default: the repo's default branch).

This runs without a human watching, usually in a `claude --bg` session started by `/tdd-flow:autopilot`. Do not ask questions and do not stop to wait for input: every way this skill ends goes through `tdd-flow run-report`, so the autopilot sees the result. Never merge, release or force-push.

**Shell:** this session's shell keeps a `cd` for every later command, and the paths below are relative to the worktree root. Never use a bare `cd` into a subdirectory. Use a subshell `(cd apps/web && npm ci)` or a tool flag (`npm --prefix`, `mvn -f`, `git -C`). In a git command write every path out, never through a shell variable or `$(...)` (`W=<path>; git -C $W commit`): a git guard hook cannot check such a command and asks for approval, and an unattended run then waits for the user. A search or check that finds nothing answers with exit code 1 (`git grep`, `grep -c` with a count of 0, `diff` of files that differ, `git check-ignore` of a file that is not ignored, `ls` or `test` of a path that is missing). That is the answer, not a failure: do not retry it, and end such a command with `|| true` so it is not shown as an error.

`tdd-flow` is the plugin CLI (on the Bash `PATH`); it takes JSON on stdin and prints `{"ok": ..., "result": ...}`:

```bash
tdd-flow run-report <<'TDD_FLOW_JSON'
{"slug": "<slug>", "status": "blocked", "details": "<step>: <what failed, short>"}
TDD_FLOW_JSON
```

**Report blocked and stop** means: first give the block to the fixer (below); if that does not get the run going again, run `run-report` with `status: "blocked"` and a short `details` (step, reason, what the user must do, and the fixer's `cause` when there is one), print the same in your reply, and end.

**The fixer first.** A block goes to the `tdd-flow:fixer` agent before it goes to the user, so the run does not stop for something that can be repaired in the worktree. Not for: a decision for the user, a PR that is already `MERGED`, "not in the spec's worktree", and a stopped Docker engine (the tests need Docker and the engine is not running: reported as blocked at once, the repeat guard lets the same run start again after the user starts Docker).

1. Ask whether the fixer may try (one attempt per block on a commit, five per worktree):
   ```bash
   tdd-flow fix-attempt <<'TDD_FLOW_JSON'
   {"step": "<task and phase, or the skill step>", "reason": "<the reason as reported, first line>"}
   TDD_FLOW_JSON
   ```
   `allowed: false` → report blocked as above, with `why`.
2. Dispatch the `tdd-flow:fixer` agent with the Agent tool, `model: "fable"` and `effort: "high"` (this skill asks for both), and a prompt that gives the slug, the base branch, the step and the full reason. Wait for its report.
3. By its `status`:
   - `fixed` → run the step it names in `resume` again and go on from there; a workflow step gets `"retryReason": "<its cause>"` added to its args (as an object), because a fix the tree does not show (an installed dependency, a service started) would otherwise be refused as an unchanged repeat. Keep `cause` and `changes` for the PR body (**Fixed during the run**).

A workflow that stops with "failed with these args ... and nothing has changed since" was refused as an unchanged repeat of a failed run: never start it again as it is. Give its earlier error to the fixer as the reason (above).
   - `decision` → **report a decision** with its `user` text.
   - `blocked`, or no usable report → report blocked with its `cause` and `user` text.

**Reuse an earlier decision first.** Before you report a decision, check whether the repo already made it:
1. Run `tdd-flow decisions` with `{"slug": "<slug>"}`. It lists the `## Resolved questions` of every other spec (`slug`, `title`, `id`, `question`, `answer`, `date`, `where`), from the newest copy of each.
2. If an earlier decision covers the same subject and the same behaviour, answer the question from it instead of stopping:
   - write it into `## Resolved questions` of `.tdd-flow/features/<slug>/spec.md` (create the section after Open questions if it is missing), numbered after the highest `Q-<n>` in Open and Resolved questions: `- Q-<n> <question> - **Answer:** <answer>, as decided in <other-slug> Q-<m> (<dd.MM.yyyy of that decision>) → <where it went>`;
   - update the acceptance criteria, edge cases, task table, `tasks.md` and the **Verify** commands the answer changes, as the autopilot's **Decisions** step 3 does (`skills/autopilot/SKILL.md`), and keep `Status: approved`;
   - commit only the spec folder: `git add .tdd-flow/features/<slug> && git commit -m "docs(<slug>): answer Q-<n> from <other-slug> Q-<m>"`;
   - set the uncommitted work of the blocked task aside (`tdd-flow set-aside` with `{"slug": "<slug>", "label": "reuse-Q-<n>"}`), then run the blocked task again (step 1, or the step that stopped). Keep the question, the answer and the source (`<other-slug> Q-<m>`) for the PR body.
3. When no earlier decision fits, see **Decide a plan question yourself** below. Report a decision only for a question that is not a plan question, or when two earlier decisions fit and disagree (name both, with slug and Q id, in the question). A reused decision that blocks the same task a second time is reported as a decision too: say in the question which earlier decision was tried.

**Decide a plan question yourself.** When no earlier decision fits, check what kind of question it is before you stop.

A **plan question** is about how the approved behaviour gets built, and its answer changes only `tasks.md`, the task table, test files and **Verify** lines. No Given/When/Then outcome of any acceptance criterion or edge case changes. These count:
- how tasks are cut or ordered, for example two tasks that must be one because the suite is red between them, or a check that belongs to a later task;
- in which task an existing test is updated, when an approved criterion already states the new value that the test will assert;
- a test fixture or verify command that must use a file tracked in git instead of an ignored one, with the same content checked;
- a name, package, config key or file place the spec left open, when the repo already has the same kind of thing: take the precedent and name its `file:line` in the answer.

These do **not** count and stay a decision for the user: two criteria that contradict each other; a criterion that the code, the framework or the data cannot satisfy as written; removing or loosening an assertion of today's behaviour that no approved criterion changes; a criterion that forbids the test edit you need (an allow-list of test changes); a review finding that needs a product call. If you are not sure which kind it is, it is a decision for the user.

For a plan question, do not stop:
1. Pick the option that keeps every acceptance criterion as approved and the full suite green after each task.
2. Write it into `## Resolved questions` of `.tdd-flow/features/<slug>/spec.md` (create the section after Open questions if it is missing), numbered after the highest `Q-<n>` in Open and Resolved questions: `- Q-<n> <question> - **Answer:** decided by the session: <answer> (<dd.MM.yyyy>) → <where it went: T-<n>, tasks.md, a Verify line>`. Put the options you did not take, each with its reason, on indented lines below it. The words `decided by the session:` are fixed: `tdd-flow decisions` leaves such answers out, so no other spec reuses them.
3. Update the task table, `tasks.md` and the **Verify** lines the answer changes. Do not touch the Given/When/Then of any criterion, and keep `Status: approved`.
4. Commit only the spec folder: `git add .tdd-flow/features/<slug> && git commit -m "docs(<slug>): decide Q-<n>"`.
5. Set the uncommitted work of the blocked task aside (`tdd-flow set-aside` with `{"slug": "<slug>", "label": "decide-Q-<n>"}`), then run the blocked task again (step 1, or the step that stopped). Keep the question, the answer and the options not taken for the PR body.

A task that blocks again after your own decision is reported as a decision for the user: say in the question what you decided and why it did not hold.

**An engineering fact in another spec.** Your branch can make a fact in another spec's text wrong without changing any behaviour: a migration version this branch now takes or passes, a class, file or config key it renamed. That is not a question for the user, and not something to leave in the final message. Correct it yourself when the other spec is not being built: `.tdd-flow/features/<other-slug>/spec.md` says `Status: approved` or `draft`, `tdd-flow board` has no `running` or `blocked` row for it, and `git rev-parse --verify --quiet refs/heads/feature/<other-slug>` finds no branch.
1. Change only that fact in the other spec's `spec.md` and `tasks.md`. Touch no Given/When/Then outcome, no scope line and no `Status:`.
2. Add to its `## Resolved questions`, numbered after its highest `Q-<n>`: `- Q-<n> <question> - **Answer:** decided by the session: <answer> (<dd.MM.yyyy>, from <slug>). <one sentence why>`.
3. Commit only that folder: `git add .tdd-flow/features/<other-slug> && git commit -m "docs(<other-slug>): <the fact> after <slug>"`. Keep it for the PR body (**Changes to other specs**).

When the other spec is being built (a row or a branch exists), do not edit it: leave it a note with `tdd-flow note` and `{"slug": "<other-slug>", "text": "<the fact and what to use instead>"}`, and name the note in the PR body. A change to what another spec's criterion promises, or to its scope, is never this: put it into the PR body as a finding for the user.

**Report a decision and stop** is the same as report blocked, for a block that only the user can resolve because it needs a choice, not a fix. Examples: the spec contradicts itself or the code, an acceptance criterion allows two behaviours, or a review finding needs a product call. Technical failures (a red test, the environment, a merge conflict, the agent limit) stay **report blocked**. Do not guess the answer and do not go on with later tasks.
1. Add the question to `## Open questions` in `.tdd-flow/features/<slug>/spec.md`, numbered after the highest `Q-<n>` in Open and Resolved questions: `- Q-<n> [user] <question> - *assumption if unanswered:* <your recommendation>`. Then the options and the tasks it blocks, on indented lines.
2. Commit only that file: `git add .tdd-flow/features/<slug>/spec.md && git commit -m "docs(<slug>): open question Q-<n>"`. Then set the rest of the uncommitted work aside with `tdd-flow set-aside` and `{"slug": "<slug>", "label": "decision-Q-<n>"}`. The restart needs a clean worktree, and the answer may change the blocked task, so it is redone from the committed code. Mention the patch path in `details`.
3. Report it:
   ```bash
   tdd-flow run-report <<'TDD_FLOW_JSON'
   {"slug": "<slug>", "status": "blocked", "details": "<step>: needs a decision (Q-<n>)", "decision": {"id": "Q-<n>", "question": "<question>", "recommendation": "<recommendation>", "options": ["<option>", "..."], "tasks": ["T-<n>"]}}
   TDD_FLOW_JSON
   ```
   The autopilot asks the user, writes the answer into the spec and starts this skill again, and the run resumes from `tasks.md`.

## 0. Check the place

Look at the place with this one command. Every part answers in words and the command ends with exit code 0, so a missing `node_modules` (normal in a new worktree) is not shown as an error:

```bash
echo "branch: $(git branch --show-current)"; echo "git dir: $(git rev-parse --git-dir)"; echo "common dir: $(git rev-parse --git-common-dir)"; echo "lockfiles:"; git ls-files '*package-lock.json' '*pnpm-lock.yaml' '*yarn.lock' '*bun.lock' '*bun.lockb'; for d in $(git ls-files '*package-lock.json' '*pnpm-lock.yaml' '*yarn.lock' '*bun.lock' '*bun.lockb' | xargs -n1 dirname | sort -u); do [ -d "$d/node_modules" ] && echo "$d: node_modules present" || echo "$d: node_modules missing"; done; echo "open tasks: $(grep -c '^- \[ \] T-' .tdd-flow/features/<slug>/tasks.md || true)"
```

The branch must be `feature/<slug>` and the current directory must be a worktree (the git dir differs from the common dir). Otherwise report blocked ("not in the spec's worktree") and stop.

A new worktree has no installed dependencies. For JavaScript, install them for each directory that has a tracked lockfile (`git ls-files '*package-lock.json' '*pnpm-lock.yaml' '*yarn.lock' '*bun.lock' '*bun.lockb'`) and no `node_modules`, using the frozen command for its lockfile, in a subshell so the shell stays at the worktree root: `(cd apps/web && npm ci)`.

The paths in `shared paths:` of `.tdd-flow/stack.md` are links to the main checkout's data (`tdd-flow worktree` made them). Never remove or replace them, and never delete or reset the data behind them.

| Lockfile | Command |
|---|---|
| `package-lock.json` | `npm ci` |
| `pnpm-lock.yaml` | `pnpm install --frozen-lockfile` |
| `yarn.lock` | `yarn install --immutable` if the repo has `.yarnrc.yml` (Yarn 2+), else `yarn install --frozen-lockfile` |
| `bun.lock` / `bun.lockb` | `bun install --frozen-lockfile` |

In a workspace monorepo, run it once at the root that holds the lockfile. If a frozen install fails, report blocked with its output; never fall back to a command that rewrites the lockfile (`npm install`). Other stacks: if `.tdd-flow/stack.md` or the README names a setup step that creates a local environment (a Python virtualenv, `bundle install`), run it the same way. Build tools that fetch dependencies themselves (Maven, Gradle, Cargo, Go) need nothing.

## 1. Implement the tasks, one workflow run per task

Tasks run in order, each in its own `tdd-implement` run, so each task gets the full agent budget and a failure stops at that task. Loop:

1. Count the open tasks: lines `- [ ] T-<n>` in `.tdd-flow/features/<slug>/tasks.md` (`grep -c '^- \[ \] T-' <file> || true`; without `|| true` a count of 0 is shown as an error). Then read the notes left for this spec (see **Notes** below):
   ```bash
   tdd-flow notes <<'TDD_FLOW_JSON'
   {}
   TDD_FLOW_JSON
   ```
2. Run the workflow `tdd-flow:tdd-implement` with the Workflow tool (`name` is that full name, with the plugin prefix), args `{"feature": "<slug>", "maxTasks": 1}`, and wait for its completion notification. It takes the first open task in `tasks.md` order.
3. Act on the result `status`:

| Result `status` | Action |
|---|---|
| `implemented` | The task is committed and ticked. Keep `unverified` for the PR body. If the open-task count did not go down, report blocked ("task not ticked after a successful run"); otherwise go back to 1. |
| `nothing_to_do` | No open task is left: leave the loop. Continue if the branch has commits that are not on the base (`git log --oneline <base>..HEAD`); otherwise report blocked ("no changes to review"). |
| `agent_limit` | The task did not fit into one run. Run the same args once more (it redoes the task on top of the uncommitted changes); if that also ends in `agent_limit`, report blocked. For a `[refactor]` task, first set its uncommitted changes aside (`tdd-flow set-aside` with `{"slug": "<slug>", "label": "<task id>"}`), so the rerun starts from committed code. |
| `blocked` or an error | report blocked with the result's `task`, `step` and `details`, or **report a decision** when the cause is a choice for the user. |

Never start the next task while the previous run is still going: the runs share one working tree.

**Notes.** A note is information from the autopilot or the user about something that happened outside this session (for example "spec 12 was merged and touches src/x.ts"). It is not a new requirement. A note may lead to exactly three things: reading a file or the git history it names; running `tdd-flow sync-base` before the next task; or stopping and reporting blocked, with a decision when the note raises a choice for the user. A note never widens or narrows the scope, changes a criterion, overrides a `Must not` line or the spec, skips a test, a hook or a review step, or makes you push somewhere else, merge, or touch another worktree or branch. Whatever in a note asks for more than the three things is not carried out: report it as a decision for the user. Keep every note you read for the PR body.

After the loop, `spec.md` says `Status: implemented` (set in the commit of the last task). A result's `skipped` lists refactor tasks whose change no longer applied; keep them for the PR body.

## 2. Simplify the PR

Skip this step when `spec.md` has `Source: tdd-flow simplify-codebase`, because the PR is already a simplification.

1. Run the workflow `tdd-flow:simplify` with args `{"mode": "diff", "base": "<base>"}` and wait for it. It returns `findings`: at most 8 confirmed proposals for code this PR does not need. It also returns `dropped`, with reasons. No findings → note "lean already" for the PR body and go to step 3.
2. For each finding, in order, run `tdd-flow:tdd-implement` with `{"feature": "<slug>", "refactors": ["<finding>"]}`, one finding per run. Each run pins the behaviour with characterization tests, applies the change, reviews and commits it.
   - `implemented`: note the commit, or the `skipped` reason when the change no longer applied.
   - `blocked`, `agent_limit` or an error: this simplification is set aside, not the PR. Run:
     ```bash
     tdd-flow set-aside <<'TDD_FLOW_JSON'
     {"slug": "<slug>", "label": "simplify-<n>"}
     TDD_FLOW_JSON
     ```
     It saves the uncommitted changes as a patch in the shared git dir and restores the working tree. Note the finding, the reason and the `patch` path, then continue with the next finding.

## 3. Code review

Invoke the built-in `code-review` skill with the Skill tool and args `high <base>...HEAD`, and wait for its findings.

- Always pass the level `high`: without one the skill reuses the level somebody typed last.
- Always pass the range: every change of this branch is committed, so a review of the working tree alone would find nothing. The range covers the simplification commits too.
- Never pass `--fix` or `--comment`: fixes go test-first through step 4, and the PR does not exist yet.

Its findings are tagged **Important**, **Nit** or **Pre-existing**. Check each Important finding against the spec (`.tdd-flow/features/<slug>/spec.md`, acceptance criteria and edge cases): drop one only with a technical reason, and keep the reason for the PR body.

If the skill is not available, or it returns no result, dispatch the `tdd-flow:code-reviewer` agent on `git diff <base>...HEAD` against the spec instead. Its blocker and major findings count as Important, its minor findings as Nit.

**End-to-end tests.** The push-gate never runs it, so a slower e2e suite (`test command (e2e)` in `stack.md`) would first run in CI. Run it here, with the Bash tool and `timeout: 600000`; while the printed JSON has `"again": true`, run the identical command again (it continues the same run):

```bash
tdd-flow suite <<'TDD_FLOW_JSON'
{"e2e": true}
TDD_FLOW_JSON
```

- `ran: false` → there is no e2e suite; nothing to do here or in step 5.
- `waiting: true` (with `again`) → another worktree of this repo runs its e2e suite, and only one runs at a time: run the identical command again, it waits for its turn.
- `wrote` → files the run left behind that git does not ignore (a report, traces). Do not commit them; name them in the PR body (**Test plan**) as "not git-ignored", since they keep the e2e pass from being cached.
- `pass: false` → each failing test from `summary` is one Important finding for step 4, written as `"Important: <spec file>:<line> - the existing e2e test \"<test name>\" fails: <error line>. Expected: fix the code, or the test if the spec changed the behaviour it checks; do not add a new test. Check with: tdd-flow test -- <e2e command> <spec file>"`. When `summary` names no test, write one finding with its last lines.

## 4. One fix round

If there are Important findings, run the workflow `tdd-flow:tdd-implement` once more with `{"feature": "<slug>", "findings": [...]}`. Write each finding as one string: `"Important: <file:line> - <issue>. Expected: <fix>"`.

- `implemented` → continue. Do **not** review again (one review pass per change).
- `blocked`, `agent_limit` or an error → report blocked with the details, and say which findings are still open. A finding that needs a product call → **report a decision**.

Nit and Pre-existing findings are not fixed; they go into the PR body.

**Follow-ups.** A postponed change must not stay only in `review.md` or the PR body: nobody reads either after the merge. Collect:

- `Deferred:` findings of the task reviews that no later task picked up: `grep -n "Deferred:" .tdd-flow/features/<slug>/review.md`, without those a later section reports again with `Was deferred in`;
- Nit and Pre-existing findings that ask for a change outside this PR: a duplicate to extract, classes to merge, a pattern later specs will copy. Not style nits.

None → skip. Otherwise record them once:

- `tracker: github` in `stack.md` → one issue, `gh issue create --title "Follow-ups of <slug>" --body-file <file>`: one line per finding with `file:line`, what to change and what makes it due, plus the spec's path. Its link goes into the PR body under **Code review**.
- another tracker or none → append the same lines to the first file of `append-only files` in `stack.md` (for example `TODOS.md`) and commit it as `docs(<slug>): follow-ups`.
- neither → list them in the final report as "follow-ups not recorded".

## 5. Push and open the PR

1. `gh pr list --head feature/<slug> --state all --json number,state,url --limit 1`
   - `MERGED` → report blocked ("feature/<slug> was already merged; start a new branch").
   - `OPEN` → push only (it updates that PR) and use its URL.
2. Take in the new files no task commit took (a task commit stages new files only in the directories the task touched):
   ```bash
   tdd-flow left-out <<'TDD_FLOW_JSON'
   {"commit": true}
   TDD_FLOW_JSON
   ```
   It commits the new files that a tracked file names (a fixture, a class), so the branch builds from a clean clone. Note `referenced` (committed, `sha`) and `other` (left alone) for the PR body (**Tasks**). `withheld` or `reason` → the secret check kept those files out: name them and the reason in the PR body. `tooMany` → nothing was committed (tool output that is not git-ignored): name the count in the PR body.
3. Bring the base in, with the Bash tool and `timeout: 600000` (it may run the generate command; while the printed JSON has `"again": true`, run the identical command again: it resumes the same merge and generate run):
   ```bash
   tdd-flow sync-base <<'TDD_FLOW_JSON'
   {"base": "<base>"}
   TDD_FLOW_JSON
   ```
   It merges `origin/<base>` into the branch, so conflicts with specs merged in the meantime show up here and not when the PR is merged. It never rebases, so an open PR needs no force-push. Running this skill (and the autopilot) is the user's approval for this merge. Conflicts in `generated files` from `stack.md` are resolved by running the `generate command`, in the same merge commit; with nothing to merge, it still regenerates and commits stale generated files. A conflict in a file that only grows (`CHANGELOG*`, `append-only files` in `stack.md`) where both sides only added lines is resolved by keeping the lines of both (`unioned` in the result).
   - `conflict` → report blocked: "`<base>` conflicts in <files>: run `git merge origin/<base>` in the worktree, resolve, commit, then `/tdd-flow:autopilot <slug>`" (`reason` says which files). The merge is already aborted, so the branch is as it was.
   - `generateFailed` → report blocked with `reason`.
   - `merged`, `regenerated` or `unioned` → note it for the PR body (**Test plan**).

   Then check the numbers of the files this branch adds to a sequence the tool applies in order (database migrations): `git diff --name-only --diff-filter=A origin/<base>...HEAD -- <the migrations folder>`. Each must be numbered above every file of that sequence on `origin/<base>`, and the branch leaves no gap below its own files for another spec. If not, renumber this branch's own files in their order (`git mv`; never a file that is already on `<base>`): with timestamp versions to the current time (`date -u +%Y%m%d%H%M%S`, one second apart), so a fresh database and an existing one apply them in the same order; with counting versions to the next free numbers. Then update what names them in this branch (tests, docs, this spec's text), run `tdd-flow suite` (pass `{}`) and commit `fix(<slug>): renumber migrations after <base>`. Another spec that names one of these numbers is corrected as **An engineering fact in another spec** says. Note the renumbering for the PR body (**Test plan**).
4. If step 3 found an e2e suite, run `tdd-flow suite` with `{"e2e": true}` again first, the same way (after the fix round and the merge; an unchanged tree is a cache hit). `pass: false` → report blocked: "e2e tests fail after the fix round: <failing tests from `summary`>". No second fix round, and no push of a red branch.

   Then run the full suite once before the push (after the e2e run: files the e2e run leaves behind change the tree, and the push-gate's cache lookup would miss), from the worktree root, with the Bash tool and `timeout: 600000`:
   ```bash
   tdd-flow test -- '<test command (all)>'
   ```
   Put in the exact text of `test command (all)` from `.tdd-flow/stack.md`, as one argument: the push-gate looks up this command's cached pass by that text, so with a pass here it skips the suite instead of running it within its 540 s budget (the task commits ran only the changed `test area`s). Write a `'` inside the command as `'\''`. It prints `RUNNING` (exit 3) while the run goes on: run the identical command again until it prints PASS or FAIL. FAIL → report blocked: "the full suite fails after the merge of `<base>`: <the failing tests from the output>". No new fix round, and no push of a red branch.
5. `git push -u origin feature/<slug>`. The push-gate hook runs the type check, lint, tests and a secret scan first, after a merge on the merged code. If it blocks the push, report blocked with the gate's message. Never bypass it (`--no-verify`, `TDD_FLOW_PUSH_GATE=off`).
6. With no open PR: `gh pr create --base <base> --head feature/<slug> --title "<type>(<slug>): <spec title>" --body-file <file>`. The spec title is its first `# ` heading. A spec without one takes the issue title (`gh issue view <n> --json title`) when `Source:` names an issue, else the first sentence of `## Goal`. `<type>` is `refactor` for a spec with `Source: tdd-flow simplify-codebase`, otherwise `feat`. (write the body to a file in the scratchpad or a temp directory). Body:
   - **Summary**: the spec's goal, with a link to the source issue if `spec.md` has `Source:` with an issue
   - **Acceptance criteria**: AC ids with one line each
   - **Tasks**: the commits from step 1 (`git log --oneline <base>..HEAD`), refactor tasks skipped with their reason, and the files `left-out` committed or left alone
   - **Simplification**: the changes step 2 applied (commits). Also, with their reasons: proposals refuted by the verifier (`dropped`), proposals set aside, with the patch path, and proposals that no longer applied. "Lean already" if there were none.
   - **Decisions reused**: each question answered from an earlier decision (question, answer, source spec and Q id), if any
   - **Decisions made by the session**: each plan question you decided yourself (Q id, question, answer, the options not taken and why), if any, so the reviewer can overrule them before the merge
   - **Code review**: counts per tag; what the fix round fixed; Nit and Pre-existing findings as a list; findings dropped or set aside, with the reason; the follow-up issue or file, if step 4 recorded follow-ups
   - **Fixed during the run**: each block the fixer repaired (step, `cause`, `changes`), if any
   - **Flaky suite runs**: each entry of `runs` from `tdd-flow flaky` (pass `{}` on stdin): the command, the time and the first lines of `summary`. These suite runs failed and passed when run again on the same files. Leave the section out when `runs` is empty
   - **Not verified here**: the `unverified` list from step 1 (verify commands and browser checks that could not run), if any
   - **Changes to other specs**: each engineering fact you corrected in another spec (its slug and Q id, the fact, the commit) and each note you left for a spec that is being built, if any
   - **Notes received**: every note read in step 1, word for word, and what you did about each, if any
   - **Session use**: the line printed by `node "${CLAUDE_PLUGIN_ROOT}/skills/review-run/scripts/transcript.cjs" cost <this session's transcript file>` (find the file with `transcript.cjs locate <slug>`; take the newest transcript). It gives shares of tokens, not money. Leave the section out if the command fails
   - **Test plan**: the test command from `.tdd-flow/stack.md`, that it passed after the merge of `<base>` (step 4) and the push-gate checked the pushed commit, the e2e command and its result (step 3 and step 5) if there is one, and whether `sync-base` merged `<base>` or regenerated files
   - the attribution line your instructions give for PR descriptions
7. Read the URL that `gh pr create` printed (or `gh pr view --json url`).
8. With `tracker: github` in `stack.md`, confirm the PR before recording it:
   ```bash
   tdd-flow pr-status <<'TDD_FLOW_JSON'
   {"branch": "feature/<slug>"}
   TDD_FLOW_JSON
   ```
   `open` and `pushed` both true → watch its CI (step 6). A `reason` that says origin has the local HEAD but the PR still shows an older commit → run the identical command once more after about 10 s. Otherwise, or if it still does not confirm, report blocked with its `reason` (no PR, a PR that is not open, or one that does not show the local HEAD): a URL alone does not prove the push arrived.

## 6. Watch the first CI run

Without `tracker: github` in `stack.md`, go to step 7. Otherwise wait for the PR's checks, with the Bash tool and `timeout: 600000`; while the printed JSON has `"again": true`, run the identical command again:

```bash
tdd-flow ci-watch <<'TDD_FLOW_JSON'
{"pr": "<PR number>", "maxMinutes": 30}
TDD_FLOW_JSON
```

- `passed` or `none` → step 7.
- `pending` with `offline` (GitHub not reachable, the computer was asleep) is no CI result: keep running the identical command; it gives up by itself after `maxMinutes`.
- `timeout` or `unknown` → step 7 with `details`: "CI not finished after 30 min" (add `offline` or `error` when the result has one). The autopilot watches the PR from there.
- `failed` → one repair, as **The fixer first** says, with step `ci` and the reason `<failingJob>: <first line of log>`. Give the fixer the full `log` and `runUrl`, and say that the PR is open: the fix is a new commit on `feature/<slug>`, never a force-push, and a test that fails only in CI (order, time zone, a missing service) is fixed in the test or its setup, not skipped. `fixed` → `git push origin feature/<slug>` (the push-gate runs; never bypass it), run `ci-watch` once more the same way, and add a PR comment with the fixer's `cause` and `changes` (`gh pr comment <n> --body-file <file>`).
  - Green now → step 7.
  - Still red, `fix-attempt` refused, or the fixer reports `blocked` → step 7 with `details`: "CI red: <failingJob> - <the fixer's cause>". Do not report blocked: the PR exists, and the autopilot takes the repair over.
  - The fixer reports `decision` → **report a decision** with its `user` text. The PR stays open.

## 7. Record the result

```bash
tdd-flow run-report <<'TDD_FLOW_JSON'
{"slug": "<slug>", "status": "done", "prUrl": "<url>", "details": "<from step 6; leave the key out when CI passed>"}
TDD_FLOW_JSON
```

End with one line: slug, PR URL, number of tasks, simplifications applied, number of review findings fixed and the number left in the PR, and the CI result (passed, fixed, red or not finished). Do not hand the user an engineering choice here (a number, a name, a file place, an order): decide it as the rules above say and name the decision in the PR body. Only a choice about behaviour, scope, cost or security is the user's.
