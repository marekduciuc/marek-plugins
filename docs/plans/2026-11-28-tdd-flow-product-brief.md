# tdd-flow: from an idea to a roadmap of epics and issues, with a design system per app

Date: 28.11.2026. Target: tdd-flow 0.40.0.

Status: implemented in tdd-flow 0.40.0. Deviations from this design: the palette hue skip is +40.1 (hues 235-275.1 are avoided); `github-plan` with `createRepo` accepts an existing repo whose history is empty or only the plan commit (a rerun after a failed clone or push finishes) and checks file names before any `gh` call; the plan check also requires `short` and at most 26 children per epic; analyze-requirements MAX_AGENTS 27 → 29; the committed plan copy omits its own `files` key. Known limitation, deferred: the design critic runs only on a recheck, a draft with a `ui` task or a `[ui]` line in tasks.md; a spec with a `## UI` section but no `[ui]` task gets none, because the workflow cannot read spec.md and drafts mark ui tasks with kind `ui`.

## Problem

`analyze-requirements` turns one concrete requirement into one spec. An idea such as "I want an inventory of the food in my fridge" is too thin for it: it stops with at most five clarifying questions, or it writes one huge spec for what is really a whole app. The owner used gstack `/office-hours` to bridge that gap and `/plan-design-review` to check the UI, but both are heavy (683 and 874 lines, telemetry, founder profiles, a second model, gstack's own mockup binary), and gstack as a whole is going to be uninstalled.

The owner already works in a fixed shape on GitHub (repo `symple-crm`):

- **Roadmap** issue (#60): a mermaid diagram of the dependencies between epics, an overview table of phases, and per phase a table of the children with status (✅ merged · 🔨 in progress · 📋 spec approved · 🔎 needs analysis · ⏸ blocked) and dependencies.
- **Epic** issue (#76, title `EPIC: <name> - <summary>`): what and why, a "Scope decisions" table (`Q-n`, decision, `(owner, dd.MM.yyyy)`), notes outside code, a "Children" table (order, child, issue, depends on).
- **Child** issue (#77, title `<Area> #<epic><letter>: <summary> (epic #<epic>)`): a header line `**Epic:** #76 · **Epic child:** Ga · **Depends on:** #36, #27`, then `## Goal`, `## Scope`, `## Out of scope`. One child is exactly one input for `analyze-requirements`, which gives one spec.

No labels, milestones or native GitHub sub-issues: everything is in the issue text.

## Goal

1. From one sentence of an idea, a conversation in chat produces a product brief: who it is for, the problem, what version 1 must do and must not do, the main flows, the screens with their primary action and states, the data.
2. The brief becomes GitHub issues in the owner's shape: a Roadmap, epics, children. A new app starts from zero (a new repo with a Foundation epic first); an existing repo gets a new epic added to its roadmap.
3. Each new app gets its own look, written to `DESIGN.md`: clear, nothing that does not earn its place, built on established practice, with a colour scheme generated at random so no two apps look alike.
4. The UI part of every spec is checked against `DESIGN.md` and the design rules before approval, without extra questions.

## Non-goals

- Generating application code. The Foundation epic's children are `[setup]` work that the normal pipeline (`analyze-requirements` → `tdd-implement` / autopilot) builds.
- Choosing a stack. The backend is always Java Spring Boot (Maven wrapper, PostgreSQL, Flyway) and the web always the symple-crm stack (Next, React, shadcn/Radix, Tailwind, Vitest, Playwright), in the monorepo layout `apps/backend`, `apps/web`, `compose.yaml`.
- Business validation (YC questions, market, fundraising) and founder profiles.
- Mockup images. The design is written as text and tokens; the `[ui]` browser checks of `tdd-implement` show the real result.
- Running `analyze-requirements` for every child automatically.
- Uninstalling gstack. That is a separate step after this works (see [Follow-up](#follow-up-not-in-this-change)).

## Anti-goals

- A design that looks the same in every app (the usual blue shadcn default).
- Epics or children so big that `analyze-requirements` writes one huge spec from one child, or so small that the roadmap is mostly bookkeeping.
- Issues on GitHub that drift from the owner's format, or a second run that creates duplicates.
- Questions asked in a dialog only: every question is in chat, one at a time (the owner's rule).

## Approaches

| | What | Trade-off |
|---|---|---|
| **A (chosen)** | Interactive skill for the conversation; CLI `tdd-flow palette` and `tdd-flow github-plan` for the deterministic steps; one agent checks the breakdown; a `design` critic in `analyze-requirements` | Fixed format and a safe rerun; a few model calls more |
| B | Skill plus a workflow with three analysts and critics for the breakdown, like `analyze-requirements` | More thorough breakdown, several times the cost; the conversation must be in the skill anyway (workflows cannot ask) |
| C | Skill only; the model creates the issues with `gh` | Least code; the format drifts and a run broken half-way creates duplicates |

The owner picked A. For the design check the owner picked a critic in `analyze-requirements` (automatic, no questions, findings become fixes or open questions) over a separate interactive review.

## Design

### 1. Skill `/tdd-flow:product <idea>` (`skills/product/SKILL.md`)

A conversation in chat, Czech when the owner writes Czech; everything written to files and GitHub is in English, like symple-crm.

**Where it runs, decided first:**

- In a git repo whose GitHub remote has an issue titled `Roadmap`: **existing app**. The skill reads the Roadmap, the open epics, `DESIGN.md`, `CLAUDE.md` and `.tdd-flow/stack.md`, and adds one new epic (or more, when the idea really is several).
- Anywhere else: **new app**. The skill proposes a repo name (kebab-case of the app name) and creates it only after the owner confirms it (see step 4).

**Steps:**

1. **Understand the idea**, one question at a time, each built on the last answer. Ground to cover (not read out as a list): who uses it and in which situation; the problem today and how they solve it now; what makes version 1 worth using; what version 1 must not do (anti-goals); the main flows as a user would describe them; the data the app keeps; who else is involved (several users, sharing, roles); limits that change the build (offline, notifications, imports, an external API). The skill stops asking when the answers would no longer change the breakdown. "Just guess" from the owner: the skill proposes and marks it as its own call.
2. **Play back** the brief in chat in chunks of about 200 words (who and why; v1 scope and non-goals; flows; screens; data) and asks what is wrong or missing after each.
3. **Design** (new app; for an existing app only the new screens, against the existing `DESIGN.md`):
   - Screens: for each, the one primary action, what is shown first / second / third, and the empty, loading and error states; what is left out because it does not earn its place.
   - Navigation: the trunk test (where am I, what is here, what can I do, how do I get back).
   - Mobile designed per viewport (375 px and 1280 px at least), touch targets at least 44 px.
   - Accessibility: WCAG 2.2 AA contrast, keyboard path, visible focus, labels.
   - Conventions over novelty; one font family unless there is a reason; a spacing scale.
   - Colours from `tdd-flow palette` (section 3), never chosen by the model.
   - The skill writes this into `DESIGN.md` (structure in section 4) and shows the summary in chat.
4. **Breakdown** into epics and children:
   - New app: epic 1 is always **Foundation** with setup children (section 5); product epics follow.
   - Each child small enough for one spec: one area (backend or web or both for one feature slice), at most about 8 acceptance criteria worth of behaviour, a clear goal and out of scope. A backend child and its web child are separate when the web needs its own screens.
   - Order and dependencies between children and between epics.
   - The skill dispatches **one checker agent** (read-only, Sonnet) on the breakdown with these checks: every child fits one spec; no dependency cycle; Foundation first and every product child depends on what it needs from Foundation; nothing from v1 scope is missing and nothing outside it was added; each UI child names its screens from `DESIGN.md`. The skill fixes what the checker found and says what it changed.
   - The breakdown is shown in chat as the Roadmap would look, with the epics' scope decisions.
5. **Approval**: the owner approves the breakdown in chat. Nothing is written to GitHub before that.
6. **Write**: the skill writes the plan JSON (section 2) and runs `tdd-flow github-plan`. Where files end up (builder check, my calls):
   - **New app:** the approval in step 5 names the repo (`owner/name`, private) and the folder it is cloned into. The plan JSON goes into `files` as `.tdd-flow/product/<app-slug>.json`, so the first commit of the new repo holds it with `DESIGN.md` and `README.md`. Until the repo exists, the skill keeps the plan in its scratch folder; a rerun is given the same file.
   - **Clone folder:** the skill proposes one next to the current folder. It refuses a folder inside another git repo (for example when run from marek-plugins) and asks for another.
   - **Existing app:** the plan goes to `.tdd-flow/product/<epic-slug>.json`. That file and the `DESIGN.md` edit stay uncommitted, as `analyze-requirements` leaves a spec. The skill says so and commits only when the owner asks.
7. **Hand over**: the skill prints the Roadmap URL and the next command, `/tdd-flow:analyze-requirements #<first child>` (Foundation's first child for a new app), and stops.

The brief itself is the epic body (what and why, scope decisions) plus `DESIGN.md`; there is no separate brief file in the repo besides the plan JSON.

### 2. CLI `tdd-flow github-plan`

Input `{plan}` or `{file}` (the plan JSON). Deterministic, no model. Shape:

```json
{
  "repo": "owner/name",
  "createRepo": { "private": true, "description": "..." },
  "files": { "DESIGN.md": "...", "README.md": "..." },
  "epics": [
    {
      "key": "E1",
      "short": "Foundation",
      "title": "EPIC: Foundation - monorepo with Spring Boot backend, Next web, Postgres, CI",
      "body": "<what and why, scope decisions table, notes>",
      "phase": 1,
      "dependsOn": [],
      "children": [
        {
          "key": "E1a",
          "summary": "backend skeleton - Spring Boot, Flyway, health, CI",
          "area": "backend",
          "goal": "...", "scope": ["..."], "outOfScope": ["..."],
          "dependsOn": []
        }
      ]
    }
  ]
}
```

Steps, each skipped when already done, so a rerun after a failure finishes the job:

1. `createRepo`: `gh repo create <repo> --private` (only when it does not exist), clone into the current directory's `<name>/` (only for a new repo), then commit `files` on `main` and push (`docs: product brief and design system`). This is the only push to `main` the tool makes, and only into a repo it created in the same plan.
2. Epics: an issue per epic, found by its exact title first. The body gets the Children table once the children have numbers.
3. Children: an issue per child, found by exact title. The title is built by the tool as in symple-crm #77: `<short> #<epic number><letter>: <summary> (epic #<epic number>)`, where `<short>` is the epic's short name and the letters run a, b, c… in the children's order. The header line is `**Epic:** #<n> · **Epic child:** <code> · **Depends on:** ...`, where `<code>` is the first letter of `<short>` plus the child's letter (`Ga`, `Gb`, as in #76). The same code is used in the epic's Children table, the Roadmap rows and the mermaid diagram. `dependsOn` keys are resolved to `#<n>`; a dependency on an existing issue is given as `#<n>` directly. `area` (backend, web, both) is for the breakdown checker only and does not appear in the issue text (builder check, my call).
4. Epic bodies are edited to hold the Children table with the numbers.
5. Roadmap: created when the repo has none (legend, mermaid, overview, one table per phase); otherwise the new epics are added to the mermaid diagram, the overview and as new phase tables at the end. Existing rows are never changed.

Refuses, changing nothing: a dependency cycle, a key used twice, a `dependsOn` naming an unknown key, `createRepo` for a repo that exists with commits not made by a plan, a missing `gh` login. Returns `{repo, roadmap: {number, url, created}, epics: [{key, number, url, created}], children: [...]}`. `TDD_FLOW_GH_BIN` already lets tests fake `gh`.

### 3. CLI `tdd-flow palette`

Input `{seed?}`. Without a seed it uses a random one and returns it, so the same scheme can be produced again.

- Picks a primary hue at random (OKLCH), avoiding a band around the shadcn default blue so apps do not all look the same, and derives an accent hue (analogous or complementary, also at random).
- Builds the shadcn token set for light and dark: `background`, `foreground`, `card`, `popover`, `primary`, `primary-foreground`, `secondary`, `muted`, `accent`, `destructive`, `border`, `input`, `ring`, `chart-1`…`chart-5`, with neutral greys tinted slightly toward the primary hue.
- Checks WCAG 2.2 contrast after converting to sRGB: text pairs 4.5:1, large text and UI components (border, ring, focus) 3:1. A pair that fails is moved in lightness until it passes; the result lists every pair with its ratio.
- Returns `{seed, light: {token: "oklch(...)"}, dark: {...}, contrast: [{pair, ratio, min, pass}]}`. Every pair passes, or the command fails.
- Plain Node, no dependency (OKLCH → linear sRGB → relative luminance).

### 4. `DESIGN.md` structure

For a **new app** the skill writes `# Design system`, then: `## Principles` (the rules from step 3 that apply, short), `## Colour` (the palette's seed, the token table for light and dark, the contrast table), `## Type` (font family, the scale), `## Spacing and layout` (scale, max widths, breakpoints), `## Components` (the shadcn components the app uses and how: buttons, forms, tables, dialogs, toasts), `## Screens` (per screen: primary action, hierarchy, states, what is left out), `## Accessibility`.

For an **existing app** this structure is not imposed (owner, 28.11.2026). symple-crm's `DESIGN.md`, for example, is in Czech, uses HSL tokens and its own headings ("Barvy", "Zóny obrazovky", "Dělej / Nedělej"), and has no list of screens.

- **The app has a `DESIGN.md`:** the skill adds the new screens (primary action, hierarchy, states, what is left out) in the file's own language and style. It puts them under its list of screens, or under a new section for screens when the file has none. Nothing else in the file changes unless the owner asks.
- **The app has no `DESIGN.md`:** the skill writes one with principles and screens only. There is no colour section and no palette, because the app already has a look.

### 5. The Foundation epic (new app)

Children, in order, all `[setup]` work for `analyze-requirements`, each naming the matching part of symple-crm as the reference (the analyst reads it with `gh`):

1. Backend skeleton: Spring Boot with the Maven wrapper, Flyway, health endpoint, OpenAPI, tests, CI job.
2. Web skeleton: Next, React, Tailwind, shadcn with the `DESIGN.md` tokens as the theme, Vitest, Playwright, CI job.
3. `compose.yaml` with PostgreSQL (and what the app needs locally), `CLAUDE.md`, `.tdd-flow/stack.md` (test commands, dev server command, default branch).
4. Auth only when the brief has users (the owner decides in the conversation).

Deviations from symple-crm decided in the conversation go into the Foundation epic's scope decisions.

### 6. Critic `design` in `analyze-requirements`

Added to `CRITICS` in `workflows/analyze-requirements.js`, only when the spec has a `[ui]` task or a `## UI` section; part of the full lane, and of the small lane only when the spec has a `[ui]` task.

It reads `DESIGN.md` **by meaning, in any language and structure** (owner, 28.11.2026): what counts are the rules, tokens and screens the file states, not its headings. Missing file: one issue, "no DESIGN.md: the look is not settled", as an open question. It checks the spec's UI part:

- every screen or component the spec touches is described in `DESIGN.md`, or the spec says it is new and describes its primary action and states;
- empty, loading and error states are criteria or browser checks, not left out;
- nothing is added that the screen's primary action does not need;
- mobile and desktop viewports are named in the browser checks;
- accessibility is in criteria a test can observe (name, role, keyboard, focus) where a test can observe it;
- colours, type and spacing come from `DESIGN.md` tokens, never new values.

Proof for a serious issue: the spec line and the `DESIGN.md` line, both quoted (added to `PROOF`). Findings go through the existing revision, and what the revision cannot fix becomes an open question for the approval gate. The `testability` critic keeps its existing `[ui]` rules; `design` does not repeat them.

### 7. Docs and version

README: the skill in the Workflows table, a section "Product brief" (the flow, the GitHub shape, `DESIGN.md`, the palette), the two CLI commands in the CLI table, the `design` critic in the analyze-requirements row and in "UI tasks" (which also stops pointing at gstack's design skills). Version 0.39.0 → 0.40.0 in `plugin.json` and `marketplace.json`.

## Constraints

- All questions in chat, one at a time; a question is never left only in a dialog or a file.
- Writing to GitHub (repo, issues, push) only after the owner approved the breakdown in chat, in the same turn's context.
- No new dependencies: the palette maths is plain Node.
- The owner's GitHub shape is the contract; the format of symple-crm #60, #76 and #77 is the reference for tests.

## Left to the builder

- The exact prompts of the skill and the checker agent, within the steps above.
- How the Roadmap's mermaid and tables are edited (append only, existing rows unchanged).
- The hue band to avoid and the derivation of the accent hue, as long as every contrast pair passes and two seeds give visibly different schemes.
- Tests: CLI tests with a fake `gh` for `github-plan` (new repo, existing repo, rerun after a failure, refusals) and table tests for `palette` (contrast of every pair over many seeds, determinism by seed); the `design` critic checked on a fixture spec with and without `DESIGN.md`.

## Follow-up (not in this change)

Uninstalling gstack, after the owner has used `/tdd-flow:product` once: it also removes `/spec`, `/plan-eng-review`, `/browse` and `/write-skill`, which the owner used. Each needs a decision (replace, keep elsewhere, or drop) in its own conversation.
