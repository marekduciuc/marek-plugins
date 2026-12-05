---
name: product
description: This skill should be used when the user runs /tdd-flow:product, or asks to "turn an idea into a roadmap", "plan a new app", "break this product into epics" or "make a product brief". It talks an idea through in chat, writes DESIGN.md with a generated palette, and creates the Roadmap, epics and child issues on GitHub in the owner's format, ready for analyze-requirements.
argument-hint: "<idea>"
---

# Product: from an idea to a Roadmap, epics and child issues

Input: $ARGUMENTS - the idea, often one sentence. Without it, ask for the idea.

Language: talk in the owner's language (Czech when they write Czech). Everything written to files and GitHub is in English. Dates are `dd.MM.yyyy`.

`tdd-flow` is the plugin CLI (on the Bash `PATH`); it takes JSON on stdin and prints `{"ok": ..., "result": ...}` or `{"ok": false, "error": ...}`.

**Questions:** every question goes in chat as plain text, one per message, headed `Question <k>` in the owner's language (Czech: `Otázka 3`; there is no total, because each question builds on the last answer), and you wait for the answer. When the AskUserQuestion tool is available and the question has two to four real answers, ask it there as well, after the text. Never leave a question only in a dialog or a file.

## 1. Where it runs

Decide this first, before the first question.

- **Existing app:** the current folder is a git repo with a GitHub remote, and `gh issue list --search "Roadmap in:title" --state all --json number,title` returns an issue titled exactly `Roadmap`. Read the Roadmap (`gh issue view <n>`), the open epics (issues titled `EPIC: ...`), `DESIGN.md`, `CLAUDE.md` and `.tdd-flow/stack.md` when they exist. Take `repo` from `gh repo view --json nameWithOwner`. You add one new epic, or several when the idea really is several.
- **New app:** anywhere else. You propose the repo name (kebab-case of the app name) later, in step 5.

Say in one line which case it is and why.

## 2. Conversation

Understand the idea one question at a time, each built on the last answer. Cover this ground, but do not read it out as a list:

- who uses it and in which situation;
- the problem today and how they solve it now;
- what makes version 1 worth using;
- what version 1 must not do (anti-goals);
- the main flows, as a user would describe them;
- the data the app keeps;
- who else is involved (several users, sharing, roles);
- limits that change the build (offline, notifications, imports, an external API).

Stop asking when the answers would no longer change the breakdown. When the owner says "just guess" (or "odhadni"), propose an answer, mark it as your own call, and go on.

Then play the brief back in chunks of about 200 words, one per message: (1) who and why; (2) v1 scope and non-goals; (3) flows; (4) screens; (5) data. End each chunk with "what is wrong or missing?" and fix what the owner says before the next chunk.

## 3. Design

New app: the whole design. Existing app: only the new screens, against the existing `DESIGN.md`.

Apply these rules:

- per screen: the one primary action; what is shown first, second, third; the empty, loading and error states; what is left out because it does not earn its place;
- navigation passes the trunk test: where am I, what is here, what can I do, how do I get back;
- designed per viewport, at least 375 px and 1280 px; touch targets at least 44 px;
- WCAG 2.2 AA contrast, a keyboard path, visible focus, labels;
- conventions over novelty; one font family unless there is a reason; a spacing scale.

**Colours (new app only)** come from the CLI, never from you. Call it without a seed:

```bash
tdd-flow palette <<'TDD_FLOW_JSON'
{}
TDD_FLOW_JSON
```

Record the returned `seed` in `DESIGN.md` → `## Colour` with the `light` and `dark` token tables and the `contrast` table (mode, pair, ratio, min, pass). On `ok: false` show the error and stop.

**`DESIGN.md` for a new app**, in this order: `# Design system`, `## Principles` (the rules above that apply, short), `## Colour`, `## Type` (font family, scale), `## Spacing and layout` (scale, max widths, breakpoints), `## Components` (the shadcn components the app uses and how: buttons, forms, tables, dialogs, toasts), `## Screens` (per screen: primary action, hierarchy, states, what is left out), `## Accessibility`. Keep it in your scratch folder until step 6 puts it into the plan's `files`.

**Existing app:** do not impose that structure.
- With a `DESIGN.md`: add the new screens (primary action, hierarchy, states, what is left out) in the file's own language and style, under its list of screens, or under a new screens section when it has none. Change nothing else unless the owner asks.
- Without one: write a `DESIGN.md` with principles and screens only. No colour section, no palette: the app already has a look.

Show a short summary of the design in chat.

## 4. Breakdown

**New app: epic 1 is always Foundation** (`short: "Foundation"`), product epics follow. Its children, in order, all `[setup]` work. Each names the symple-crm part to copy as the reference (resolve `<owner>/symple-crm` once with `gh repo view symple-crm --json nameWithOwner`):

1. Backend skeleton: Spring Boot with the Maven wrapper, Flyway, health endpoint, OpenAPI, tests, CI job. Reference `apps/backend`.
2. Web skeleton: Next, React, Tailwind, shadcn with the `DESIGN.md` tokens as the theme, Vitest, Playwright, CI job. Reference `apps/web`.
3. `compose.yaml` with PostgreSQL (and what the app needs locally), `CLAUDE.md`, `.tdd-flow/stack.md` (test commands, dev server command, default branch). No port literal anywhere: every port is a variable whose default comes from the project's block (`tdd-flow ports` with `{"write": true}` assigns it and writes `dev ports` into `stack.md`: web = base, backend = base+10, database = base+20, other services from base+30). Reference `compose.yaml`, `CLAUDE.md`, `.tdd-flow/stack.md`.
4. Auth, only when the brief has users (ask the owner).

Deviations from symple-crm decided in the conversation go into Foundation's scope decisions.

**Children.** Each child is exactly one input for `analyze-requirements`, so it must fit one spec: one area (`backend`, `web`, or `both` for one feature slice), at most about 8 acceptance criteria worth of behaviour, a clear goal and out of scope. Split a backend child from its web child when the web needs its own screens. At most 26 children per epic. Set the order and `dependsOn` between children and between epics; a product child depends on what it needs from Foundation. In an existing app, a dependency on an existing issue is `#<n>`.

**Epics.** Title `EPIC: <name> - <summary>`; `short` is the name used in child titles. Body: what and why, then

```markdown
## Scope decisions

| # | Decision |
|---|---|
| Q-1 | <decision> (owner, dd.MM.yyyy) |
```

with one row per decision from the conversation; a "just guess" answer is `(Claude's call, dd.MM.yyyy)`. `phase` numbers run on from the last phase in an existing Roadmap. The tool adds the Children table, child titles and the Roadmap itself.

**Check.** Dispatch one read-only checker with the Agent tool: `subagent_type: "tdd-flow:code-reviewer"`, `model: "sonnet"`. Give it the full breakdown (epics, children with area, goal, scope, out of scope, dependencies), the v1 scope and non-goals from step 2, and the path of the `DESIGN.md` draft. Tell it to change no file and to report each finding with the child or epic key for these checks:

1. every child fits one spec;
2. no dependency cycle;
3. Foundation comes first and every product child depends on what it needs from Foundation (new app);
4. nothing from the v1 scope is missing and nothing outside it was added;
5. each UI child names its screens from `DESIGN.md`.

Fix what it found and say in chat what you changed. Then show the breakdown as the Roadmap would look: per phase, the epic with its scope decisions and a table of children (order, title, depends on).

## 5. Approval

Ask the owner to approve the breakdown in chat. Nothing is written to GitHub before an explicit yes in this conversation. Changes asked for go back to step 4 (the checker runs again only when the change adds, removes or splits children).

For a new app, the approval message also names:
- the repo `owner/name`, private (owner from `gh api user --jq .login`);
- the clone folder: propose `<parent of the current folder>/<name>`. Check it with `git -C <nearest existing parent> rev-parse --show-toplevel 2>/dev/null || true`; when that prints a path, the folder is inside a git repo: refuse it and ask for another.

## 6. Write

Write the plan JSON (`repo`, for a new app `createRepo`, `files`, `epics` with `key`, `short`, `title`, `body`, `phase`, `dependsOn` and `children` with `key`, `summary`, `area`, `goal`, `scope`, `outOfScope`, `dependsOn`):

- **New app:** `createRepo: {"private": true, "description": "<one line>", "dir": "<absolute clone folder>"}`. Write the plan to your scratch folder as `<app-slug>.json`. Its `files` hold `DESIGN.md`, a short `README.md` (what the app is, a link to the Roadmap issue to come, "see DESIGN.md") and `.tdd-flow/product/<app-slug>.json` with the plan itself (without its `files` key). The tool commits them as the repo's first commit.
- **Existing app:** no `createRepo`, no `files`. Write the plan to `.tdd-flow/product/<epic-slug>.json` in the repo. It and the `DESIGN.md` edit stay uncommitted.

Run:

```bash
tdd-flow github-plan <<'TDD_FLOW_JSON'
{"file": "<absolute path of the plan>"}
TDD_FLOW_JSON
```

On `ok: false` show the `error`, fix the cause it names, and offer to run the same command with the same file again: a rerun finds what was already created by title and finishes the rest. Every plan error is refused before the first write, so fix and rerun freely then. After a run that created anything, rerun the same file unchanged: never edit titles, `short`, `summary`, child order or `phase` between runs, an edited plan creates duplicates.

## 7. Hand over

Print:
- the Roadmap URL (`result.roadmap.url`) and whether it was created;
- the epics and children: number, title, URL;
- the next command, `/tdd-flow:analyze-requirements #<first child>` (Foundation's first child for a new app), and for a new app the clone folder to run it in;
- for an existing app: `.tdd-flow/product/<epic-slug>.json` and `DESIGN.md` are uncommitted; commit only when the owner asks.

Then stop.

## Never

- Write to GitHub (repo, issues, push) before the owner approved the breakdown in chat.
- Ask a question only in a dialog or a file, or two questions in one message.
- Choose a stack: the backend is Java Spring Boot (Maven wrapper, PostgreSQL, Flyway with timestamp versions `V<yyyyMMddHHmmss>__<what>.sql` and `spring.flyway.out-of-order: true`, so parallel specs never pick the same version), the web the symple-crm stack (Next, React, shadcn/Radix, Tailwind, Vitest, Playwright), in `apps/backend`, `apps/web`, `compose.yaml`.
- Pick colours yourself, or generate application code or mockup images.
- Ask business questions (market, YC, fundraising) or build a founder profile.
- Run `analyze-requirements` for the children yourself.
