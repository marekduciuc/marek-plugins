# Status pane: queue and specs awaiting you

Date: 2026-12-14 · Plugin: tdd-flow

## Intent

The status pane (`hooks/register.tsx`, `/tdd-status`) shows only specs that have a worktree or a run. You cannot see which approved specs come next and in what order, or which drafts are waiting for your approval. The pane gets a lower part that shows the pipeline and lets you approve specs and merge PRs without leaving it.

## Layout (decided with the user)

```
Specs                                                    <- today's list, unchanged
● UX fixes 82-ux-fixes                       running
  5/10 done · T-6 Settings: inline…
  GREEN · issue #82 · PR #90 · claude attach 75e0d7f4   [copy] [open]
● Customer search 83-search                     done
  8/8 done · PR #91 ready to merge                       [merge PR]
─────────────────────────────────────────────────────────
Queue                      │ Awaiting you
[start autopilot]          │ 90-invoices  Invoices
1 ○ 89-tags       ready    │
2 ○ 84-export              │   draft · 12 tasks · after 84-export
    after 82-ux-fixes      │   [approve]
  ○ 85-roles               │ 92-sso  Single sign-on
    after 83-search        │   draft · 2 open questions
3 ○ 86-audit               │   resolve questions first
    after 84-export        │ 93-tags-v2  Tags v2
skipped                    │   spec PR #95 open · CI green
  87-reports  no Depends on│   [merge]
```

1. **Top: Specs.** Today's list stays as it is. A `done` spec whose implementation PR is open gets a **merge PR** button.
2. **Bottom left: Queue.** Only approved specs on the base branch that have not started yet (not running, no open PR, not merged), grouped in waves by `Depends on`. Wave 1 can start now. Wave n waits only on specs of earlier waves or on specs that are running or open at the top. Each row says what it waits for (`after <slug>`, `serial group <path>`). Approved specs the autopilot would skip go dim at the bottom of the column with the reason (`no Depends on field`, cycle, blocked last time, uncommitted changes).
3. **Bottom right: Awaiting you.** Two kinds of row:
   - **Draft** (`Status: draft` in the main checkout): title, task count, dependencies, **approve** button. A spec with open questions has no button, only "resolve questions first".
   - **Spec PR open** (a `spec/<slug>` PR): PR number, CI state, **merge** button.
4. The layout is always one column on top and two columns side by side below it, at every pane width (text in a column is cut with an ellipsis when narrow). An empty column keeps its heading with a dim "nothing here". Merged specs are not shown anywhere.
5. **start autopilot** button at the top of the Queue column, only when no autopilot runs and the Queue has a spec in wave 1. It starts `/tdd-flow:autopilot --merge` in the current session (as the answer button runs answer-decision); one button, no variant without `--merge` (every autopilot run of 7-13 Dec 2026 in symple-crm and plyn used `--merge`). PRs it does not merge (red CI, conflict) stay at the top with **merge PR**. While it runs the button is gone.

## Buttons

- **approve:** branch `spec/<slug>` from the current `origin/<base>`, `Status: approved` in `spec.md`, commit only the spec folder, push, `gh pr create`. The main checkout is not switched or changed. The row turns into "spec PR #n open". Refused with a one-line reason: open questions, `spec/<slug>` already exists, no origin, push or PR creation fails.
- **merge** (spec PR): squash merge with `gh pr merge` only when the checks are green, then the local base is fast-forwarded when the main checkout is clean on it. After the next refresh the spec leaves the right column and shows up in its wave in the Queue.
- **merge PR** (implementation PR at the top): the press is your approval. Runs `tdd-flow merge-pr` for that slug (sync with the base, green CI, squash merge, worktree removed) with a merge permit written for that one branch only, for that one call.
- While a button runs, its row says `approving…` / `merging…`. A refusal shows the CLI's error line in the row.

## Data (as built)

- `tdd-flow pipeline`: `{queue: [{slug, title, wave, why}], skipped: [{slug, why}], awaiting: [{slug, title, kind: "draft"|"spec-pr", tasks, dependsOn, openQuestions, prNumber, prUrl, checks}], openPrs: [{slug, prNumber, prUrl}], autopilotRunning}`. It shares `startPlan` with `queue` (one home for merged / running / open / why), without the parallel limit. One `gh pr list`, plus `gh pr checks` per open spec PR (no `statusCheckRollup` on 200 PRs).
- The pane reads `pipeline` on `/tdd-status`, every 60 s and after a button, only while the pane is open; `status` stays every 10 s with no `gh` call.
- `approve` builds its commit with plumbing on a temporary index (`read-tree`, `hash-object`, `update-index`, `write-tree`, `commit-tree`, `update-ref` with an empty old value), so the main checkout is never switched and no repo hook runs.
- `merge-spec` drops the main checkout's draft copy when it equals the merged spec apart from the Status line, so the base fast-forwards; an edited copy is kept and reported.
- **merge PR** runs `merge-pr {approvedByPerson: true}`: no permit is written or read, so an autopilot's 24 h permit is never replaced or revoked by a press.
- Button presses share one `actions` atom (`restart`, `approve`, `merge-spec`, `merge-pr`, `autopilot`).
- Follow-up in git-guard (its own PR): ask before `tdd-flow merge-spec` and before `merge-pr` with `approvedByPerson` when Claude runs them through Bash.

## Non-goals

- Starting a single spec from the pane: the button starts the whole autopilot, which picks the specs from the Queue.
- Editing a spec or answering its open questions in the pane (that is `/tdd-flow:resolve-questions`).
- Merging anything without a button press.

## Files

- `plugins/tdd-flow/bin/tdd-flow`: `pipeline`, `approve`, `merge-spec`
- `plugins/tdd-flow/hooks/register.tsx`: lower two-column part, buttons, merge PR button on done rows
- `plugins/tdd-flow/types/index.d.ts`
- `plugins/tdd-flow/tests/`
- `plugins/tdd-flow/README.md` (Status pane, CLI table)
- version 0.47.0 in `plugins/tdd-flow/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`
