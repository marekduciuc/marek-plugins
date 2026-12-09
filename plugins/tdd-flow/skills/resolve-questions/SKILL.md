---
name: resolve-questions
description: This skill should be used when the user runs /tdd-flow:resolve-questions, or asks to "answer the open questions of a spec", "go through the spec questions", "resolve the open questions" or "clarify the spec before approval". It walks the Open questions of one tdd-flow spec one at a time in chat and updates spec.md (and tasks.md) after each answer.
argument-hint: "[feature-slug]"
---

# Resolve the open questions of a spec

Input: $ARGUMENTS - the feature slug. Without it, use `feature` from `.tdd-flow/state.json`. If neither names a spec, list the folders in `.tdd-flow/features/` whose `spec.md` has entries under `## Open questions`, and ask which one.

Files: `.tdd-flow/features/<slug>/spec.md` and `tasks.md`. The format is in the `requirements-analyst` agent: questions are lines `- Q-<n> [user|tech] <question> - *assumption if unanswered:* <assumption>` under `## Open questions`. `[user]`, or no tag, is a question for the user. `[tech]` is an engineering choice (a name, a config key, a test's assertion, an index) that is answered from the code and not asked.

## 1. Show all questions

Read `spec.md`.

**Settle the `[tech]` questions first.** For each open `[tech]` question, look how the repo already does the same kind of thing (the neighbouring class, the existing config keys, a test of the same shape, a written convention) and decide. If your answer differs from the assumption, change the criteria, tasks and **Verify** lines as step 2 describes. Then record all of them in one call:

```bash
tdd-flow settle-questions <<'TDD_FLOW_JSON'
{"slug": "<slug>", "settled": [{"id": "Q-<n>", "answer": "<one sentence with the reason>", "basis": "<file>:<line>", "where": "<ids the answer touches, or no change>"}]}
TDD_FLOW_JSON
```

`basis` is a line of a file tracked in git that shows the precedent. The command moves each accepted question to `## Resolved questions` as `settled from <file>:<line>: <answer>`, turns a refused one (`refused`, with the reason) into a `[user]` question, and returns `open`: every question that is still open. Leave out a question that turns out to change what a user sees or gets, and one you find no file for: change its tag to `[user]` in `spec.md`.

Print the answers settled from the code as a list, one line each (id, answer, basis), also the ones already in `## Resolved questions`. Do not ask about them.

**Reopen a settled answer.** When the user names a resolved question (`/tdd-flow:resolve-questions <slug> Q-<n>`, or "I want Q-<n> differently"), ask it as in step 2 with the settled answer as the assumption. Then replace the answer and date of its line under `## Resolved questions` (without `settled from`), and change what the new answer decides.

Then print every open question in chat as a numbered list: id, question, and the assumption. Also print the spec's `Status`. If there are none, say so and stop.

If the status is `approved` or later (`implemented`, `done`), say that an answer which changes the acceptance criteria or tasks sets the spec back to `draft`. Then it needs approval again before the autopilot or `tdd-implement` takes it. Ask whether to go on.

## 2. One question at a time

**How a question is asked.** The autopilot, ship-feature and the analyze-requirements workflow ask their questions the same way:
- Head it `Question <k> of <n> · <id>`, in the user's language (Czech: `Otázka 2 z 5 · Q-7`). `n` is the length of the numbered list printed before the first question. A skipped question still counts. A question that an answer raises adds one to `n`, and its header says so (`Question 6 of 6 (new)`).
- Write the whole question in chat as plain text first. Then, when the AskUserQuestion tool is available, ask the same question with it as well: header `Q <k>/<n>`, the question text with its id, and options: the assumption or recommendation first (its label ends with `(Recommended)`), then at most two other answers that decide something different, then `Skip`. The user's own wording goes through the dialog's free-text answer. When you cannot name two real answers, ask in text only.
- The dialog never replaces the text: some screens show only the chat, others only the dialog. A background session has no dialog and asks in text only.
- One question per message and per dialog. Wait for the answer before the next one.

For each question, in order:

1. Ask it as above: the id, the question, why it matters (which AC, edge case or task depends on it) and the assumption. Next to the assumption, show the precedent: the closest earlier answer on the same subject from `tdd-flow decisions` (run it once, before the first question, with `{"slug": "<slug>"}`), as `<other-slug> Q-<m>: <answer> (<date>)`, or "no earlier decision". When the user takes it, write the answer as `<answer>, as decided in <other-slug> Q-<m>`. The user can answer it, accept the assumption, or skip it. Do not ask the next question in the same message. Wait for the answer.
2. Apply the answer to `spec.md` right away:
   - **Move the question.** Take it out of `## Open questions` and put it under `## Resolved questions` (create the section after Open questions if it is missing): `- Q-<n> <question> - **Answer:** <answer> (<dd.MM.yyyy>) → <where it went: AC-3, EC-2, Out of scope, or "no change">`. An accepted assumption is written as `**Answer:** assumption accepted: <assumption>`.
   - **Change what the answer decides.** Edit the acceptance criteria (Given/When/Then), edge cases, out of scope and the task table, and every **Verify** command that lists files, paths or allowed changes the answer touches (for example an allow-list of existing tests that may change). Keep the existing ids. A new criterion takes the next free number (`AC-7`, `EC-4`), and a removed one is deleted, not renumbered, so references stay valid.
   - **Keep `tasks.md` in step** with the task table: the same ids, titles and AC lists.
   - **Set `Status: draft`** if the spec was approved and the answer changed criteria or tasks.
3. In one line, say what changed (sections and ids). If an answer raises a new question, add it to `## Open questions` with an assumption and ask it at the end.

A skipped question stays under `## Open questions` as it is.

## 3. Check the spec again

Skip this step when no answer changed the acceptance criteria, edge cases or tasks, or when it already ran in this conversation (once only, so questions and rechecks cannot go in circles).

An answer can bring in what the critics removed before: a task after which the suite is red, a criterion that contradicts another one or an existing test. First copy `spec.md` and `tasks.md` to a new temporary folder (`mktemp -d`): the answers are not committed, so `git diff` could not tell them from what the recheck changes. Then run the workflow `tdd-flow:analyze-requirements` with args `{"feature": "<slug>", "mode": "recheck"}` and wait for it. It runs the critics on the spec as it is now and revises it. It never changes what `## Resolved questions` decided, and it leaves ticked tasks as they are.

- `spec_rechecked` → show what it changed (`diff -u <copy> <file> || true` for both files: `diff` exits 1 when the files differ, which is the expected case here; with `specChanged: false` say that nothing changed), and `existingTestsChanged`, `crossSpecFindings` and `unresolvedFindings` if they are not empty. Ask the questions that are open now and were not asked yet, one at a time, as in step 2.
- `agent_limit` or an error → say so and go on; the spec is as the answers left it. Do not start the recheck again: an unchanged rerun is refused ("failed with these args"). Name the error to the user as a tdd-flow error to look into with `/tdd-flow:review-run`.

## 4. Finish

Print the result:
- the answered questions, each with where it went;
- the questions still open;
- whether `Status` changed.

Then ask whether to approve the spec (`Status: approved`). Set it only on an explicit yes in this conversation. Do not commit. Tell the user to commit `spec.md` and `tasks.md` when they are done: on the base branch for a new spec, or in its worktree (`.claude/worktrees/<slug>`) for a spec the autopilot stopped with a decision. A spec there must say `Status: approved` again before `/tdd-flow:autopilot <slug>` takes it. If it was `implemented`, add a task for the answer first, as in the autopilot's Decisions step 3.
