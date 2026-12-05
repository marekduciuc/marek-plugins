# Autopilot: dependency queue and unattended merge

Date: 2026-12-05 · Plugins: tdd-flow, git-guard

## Intent

On the night of 4-5 Dec 2026 the symple-crm specs ran in "waves" that a session put together by hand: it read the free-text dependencies of each spec ("Depends on #62", "Blocked by F2 merged"), knew that every backend spec regenerates `openapi.json` and edits `OpenApiDocIT` / `FlywayMigrationIT`, and therefore ran one backend and one web spec at a time, starting the next wave after both PRs were merged. A second session merged the PRs. The plan changed several times during the night through messages between the sessions, and sessions stalled waiting for merges and permission prompts.

The goal: `/tdd-flow:autopilot` works through all approved specs of a project overnight without supervision, in an order it computes itself, and merges the PRs itself when the user allowed that at start.

## Goals

- Each spec declares its dependencies in one machine-readable field.
- The autopilot starts a spec as soon as every spec it depends on is merged and no spec of the same serial group is running (dependency-driven queue; "waves" fall out of it, they are not fixed).
- With `--merge`, the autopilot merges a finished PR itself (green CI, review without Important findings), updates the base and starts what that merge unblocked.
- A failing PR does not stop the night: the fixer tries to repair it, then one retry; if it still fails, only the specs that depend on it wait.
- In the morning the user gets a summary: merged, open and why, waiting and on what.

## Non-goals

- Starting a spec before its dependencies are merged and doing only the tasks that are not blocked (task-level dependencies). Tonight such a spec would have ended blocked after T-1 and taken a slot.
- Merging without `--merge`. Without it the autopilot behaves as today, except that it starts specs in dependency order and waits for a PR to show as `MERGED` before starting its dependents.
- A second supervising session. One autopilot session does everything.

## Anti-goals (a failure even if it works)

- A merge into the base that the user did not allow for this run, or of a PR with red CI or an open Important finding.
- git-guard loosened permanently: outside an allowed run, `gh pr merge` asks as it does today.
- Two specs of the same serial group running at once.

## Approaches

1. **Scheduler in the CLI (chosen).** New commands `tdd-flow queue` and `tdd-flow merge-pr` in `plugins/tdd-flow/bin/tdd-flow`, with tests in `plugins/tdd-flow/tests`. The autopilot skill calls them; the model only judges what the CLI cannot (running the fixer, reporting). Fits how tdd-flow already splits deterministic steps (`specs`, `runs-wait`, `conflicts`, `sync-base`) from judgement.
2. **Order decided by the model in the skill.** Rules only as text in `SKILL.md`. Fast to build, but behaves differently each run and cannot be tested; tonight's plan drifted several times.
3. **Separate supervising session.** Exactly tonight's setup: messages crossed, and a session rightly refused instructions from a peer. Rejected.

The user picked 1.

## Design (decided with the user)

### Dependencies in the spec

- New header field in `spec.md`, next to `Status` and `Source`: `**Depends on:** <slug>, <slug>` (or `none`). Always spec slugs, never issue numbers or epic codes.
- `analyze-requirements` writes it: it resolves `#<issue>`, epic child codes (`F2`) and "as decided in <slug>" references to slugs of existing specs. A dependency on something that has no spec yet is written as `#<issue>` and makes the spec not startable (see queue).
- **A spec without the field is not started** (decided by the user). `queue` reports it as `skipped: no Depends on field`.
- **Filling the field in for existing specs is part of this work.** At start, for each approved spec without the field, the autopilot (the model) reads the free-text dependencies in `spec.md` and `tasks.md` ("Depends on #62", "Blocked by F2 merged", "as decided in <slug>") and proposes slugs. Each spec is one question to the user, numbered and with the dialog as `resolve-questions` describes under "How a question is asked". A new CLI command (`tdd-flow set-depends {slug, dependsOn}`) validates the slugs (spec folder exists, no cycle) and writes the field; the change is committed on the base branch before any worktree is created.

### Serial groups

- New `stack.md` key `serial paths:` (not `shared paths:`, which already means paths shared across worktrees), e.g. `serial paths: backend/`.
- A spec belongs to the group of an entry when a file path named in its `spec.md` or `tasks.md` falls under it. At most one running spec per group.

### `tdd-flow queue`

Input: the run's slugs (or none = every spec), whether `--merge` is on. Output per spec: `ready` (start now), `waiting` with the reason (`depends on <slug> (running | PR #n open | not approved)`, `serial group <path> busy with <slug>`), or `skipped` (not approved, dependency without a spec, dependency cycle). Also the plan as text for the start of the run. It respects `--parallel N` (the existing default).

### `tdd-flow merge-pr`

Input: slug. Steps, each stopping with an error that names it:
1. The run is `done` with a `prUrl`, the PR is open.
2. Review: the PR body has no open Important finding (implement-spec already lists them).
3. `sync-base` into the branch; on change, push and wait for CI.
4. CI green (`gh pr checks`).
5. `gh pr merge --squash --delete-branch`, fast-forward the local base, cleanup of that spec.
Returns what it did and which specs the merge unblocked.

### Failure handling

When CI is red or the merge conflicts: dispatch the `fixer` agent on the spec's worktree, push, wait for CI; then one retry of the failed CI jobs (flaky tests, #134 in symple-crm). Still red: the PR stays open, the run is recorded as `merge blocked: <reason>`, its dependents wait, independent specs continue.

### git-guard: permission for one run

- `autopilot --merge`, at start (the user is present), writes a permission file: the `feature/<slug>` branches of the plan, the repo, an expiry of 24 h.
- git-guard lets `gh pr merge` through without asking only when the PR's head branch is in a valid permission file of the same repo. Everything else asks as today.

### Autopilot skill

- `--merge` flag; without it, today's behaviour plus `queue` ordering.
- At start: print the `queue` plan; write the git-guard permission when `--merge`.
- After each `runs-wait` return: for a `done` spec with `--merge`, run `merge-pr` (fixer and retry on failure); then `queue` and start what is `ready`.
- Summary: merged, open with reason, waiting with reason.

## Calls made after the builder check (not decided by the user)

- **Where the merge permission is enforced:** in two places. `tdd-flow merge-pr` refuses to merge without a valid permission file that lists the spec's branch; git-guard treats `tdd-flow merge-pr` like `gh pr merge` (passes only with that permission, asks otherwise). A direct `merge-pr` without `--merge` therefore never merges unasked.
- **"No open Important finding":** a `done` run already means it: implement-spec ends `blocked` when the fix round fails, so a `done` PR has none open. `merge-pr` checks the run status, not PR prose. The session's "Decisions made by the session" do not block the merge; they are listed in the morning summary per PR.
- **A serial group is busy until the PR of its spec is merged or closed**, not only while the session runs (tonight's rule: `openapi.json` and the IT files clash at merge otherwise). Without `--merge`, the group stays busy until someone merges by hand.
- **Without `--merge`, the autopilot does not poll GitHub for merges.** When nothing runs and the rest waits on open PRs, it ends with a "waiting on PR #n" summary; a later `/tdd-flow:autopilot` continues from `queue`.
- **Fixer on a red PR:** a `done` run's session has finished, so the autopilot dispatches the fixer itself in the spec's worktree. One fixer attempt and then one CI retry per PR; the counter is kept in the run file.

## Left to the builder

- Exact JSON shapes of `queue` and `merge-pr`, and where the permission file lives (outside the repo's tracked files).
- How "file paths named in spec.md / tasks.md" are extracted, and what a spec that names no path does with serial groups.
- How `merge-pr` waits for CI (reuse the existing CI polling of the deploy workflow).
- Version bumps (tdd-flow and git-guard, plugin.json and marketplace.json) and README sections.
