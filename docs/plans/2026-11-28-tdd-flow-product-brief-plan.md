# tdd-flow product brief Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/tdd-flow:product` turns an idea into a Roadmap, epics and child issues on GitHub in the owner's format, with a `DESIGN.md` and a random accessible palette per app; a `design` critic checks UI specs against it.

**Architecture:** An interactive skill holds the conversation and the approval. Two deterministic CLI commands in `bin/tdd-flow` do the rest: `palette` (OKLCH colour maths with WCAG contrast checks) and `github-plan` (repo, issues, roadmap through `gh`, safe to rerun). `workflows/analyze-requirements.js` gets one more critic.

**Tech Stack:** Node (CommonJS, no dependencies) for the CLI, `node:test` for its tests, `gh` CLI, Claude Code skills (Markdown) and workflow scripts (JS).

**Spec:** `docs/plans/2026-11-28-tdd-flow-product-brief.md`

## Global Constraints

- No new dependency (`package.json` does not exist; keep it so). Colour maths in plain Node.
- CLI convention: JSON on stdin, prints `{"ok":true,"result":{...}}` or `{"ok":false,"error":"..."}`; a new command is one entry in `COMMANDS` (`bin/tdd-flow:2892`).
- `gh` is called as `process.env.TDD_FLOW_GH_BIN || 'gh'` (the existing `gh()` helper, `bin/tdd-flow:68`).
- GitHub format is the contract: Roadmap = issue titled exactly `Roadmap`; epic title `EPIC: <name> - <summary>`; child title `<short> #<epic number><letter>: <summary> (epic #<epic number>)`; child header `**Epic:** #<n> · **Epic child:** <code> · **Depends on:** <#a, #b or –>`; child sections `## Goal`, `## Scope`, `## Out of scope`; status legend `✅ merged · 🔨 in progress (autopilot) · 📋 spec approved, waiting · 🔎 needs analysis · ⏸ blocked by a dependency`.
- Text written to GitHub and files is English; the chat is in the owner's language.
- Every question to the owner is in chat, one at a time; nothing is written to GitHub before the owner approved the breakdown in chat.
- Version 0.39.0 → 0.40.0 in `plugins/tdd-flow/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`; run `claude plugin validate .claude-plugin/marketplace.json`.
- Full suites after each task: `node --test plugins/tdd-flow/tests/` and `claude plugin test plugins/tdd-flow`.

## Review Focus

1. **Rerun after a failure half-way** (issues created, roadmap not): the rerun creates nothing twice and finishes the roadmap. → Task 3, `github-plan rerun after a failure creates nothing twice`.
2. **Existing repo with a Roadmap the owner edited by hand**: new phases are appended, no existing line changes. → Task 3, `github-plan appends to an existing roadmap without changing its lines`.
3. **Palette seeds near the edges** (very light or saturated hues such as yellow): every pair still passes or the command fails, never a silent failing pair. → Task 1, `palette: every contrast pair passes for 500 seeds`.
4. **Text with Markdown special characters in the plan** (`|` in a summary breaks a table row): table cells escape `|`. → Task 2, `render escapes pipes in table cells`.
5. **A spec without UI in an existing repo**: the design critic adds no agent call. → Task 4, `designApplies is false for a spec without ui tasks`.

---

### Task 1: `tdd-flow palette`

**Files:**
- Modify: `plugins/tdd-flow/bin/tdd-flow` (new section `// ---------- palette ----------` before `const COMMANDS`; entry `palette` in `COMMANDS`; export `palette` in `module.exports`)
- Test: `plugins/tdd-flow/tests/cli.test.cjs` (new section `// ---------- palette (0.40.0) ----------` at the end)

**Interfaces:**
- Produces: `palette({seed?: string|number}) -> {seed: string, primaryHue: number, accentHue: number, light: Record<Token,string>, dark: Record<Token,string>, contrast: {mode:'light'|'dark', pair:string, ratio:number, min:number, pass:boolean}[]}`; values are `oklch(L C H)` strings with L 0–1 (3 decimals), C (3 decimals), H (1 decimal).
- Tokens (shadcn 4): `background foreground card card-foreground popover popover-foreground primary primary-foreground secondary secondary-foreground muted muted-foreground accent accent-foreground destructive border input ring chart-1 chart-2 chart-3 chart-4 chart-5`.
- Checked pairs (min ratio): text 4.5 — `foreground/background`, `card-foreground/card`, `popover-foreground/popover`, `primary-foreground/primary`, `secondary-foreground/secondary`, `muted-foreground/muted`, `muted-foreground/background`, `accent-foreground/accent`, `background/destructive`; UI 3.0 — `border/background`, `input/background`, `ring/background`, `primary/background`, `destructive/background`.

- [ ] **Step 1: Write the failing tests**

```js
const { palette } = require(CLI);
const TOKENS = ['background','foreground','card','card-foreground','popover','popover-foreground','primary','primary-foreground','secondary','secondary-foreground','muted','muted-foreground','accent','accent-foreground','destructive','border','input','ring','chart-1','chart-2','chart-3','chart-4','chart-5'];

test('palette: every contrast pair passes for 500 seeds, in light and dark', () => {
  for (let s = 0; s < 500; s++) {
    const p = palette({ seed: s });
    assert.deepStrictEqual(Object.keys(p.light).sort(), [...TOKENS].sort());
    assert.deepStrictEqual(Object.keys(p.dark).sort(), [...TOKENS].sort());
    assert.strictEqual(p.contrast.length, 28, `seed ${s}`); // 14 pairs × 2 modes
    for (const c of p.contrast) assert.ok(c.pass && c.ratio >= c.min, `seed ${s} ${c.mode} ${c.pair} ${c.ratio}`);
  }
});

test('palette: the same seed gives the same scheme, and the primary hue avoids the default-blue band', () => {
  assert.deepStrictEqual(palette({ seed: 'fridge' }), palette({ seed: 'fridge' }));
  const hues = Array.from({ length: 500 }, (_, s) => palette({ seed: s }).primaryHue);
  assert.ok(hues.every((h) => h < 235 || h > 275));
  assert.ok(new Set(hues.map((h) => Math.floor(h / 30))).size >= 9); // spread over the wheel
});

test('palette: without a seed it picks one and returns it; values are oklch()', () => {
  const p = palette({});
  assert.match(p.seed, /^[0-9a-z]+$/);
  assert.deepStrictEqual(palette({ seed: p.seed }).light, p.light);
  assert.match(p.light.primary, /^oklch\(0\.\d{3} 0\.\d{3} \d{1,3}\.\d\)$/);
  assert.strictEqual(run(os.tmpdir(), 'palette', { seed: 7 }).result.seed, '7');
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="palette" plugins/tdd-flow/tests/cli.test.cjs`
Expected: FAIL, `palette is not a function`.

- [ ] **Step 3: Implement `palette(inp)` in `bin/tdd-flow`**

- Seed: `String(inp.seed ?? crypto.randomBytes(4).readUInt32BE().toString(36))`; RNG mulberry32 over the FNV-1a hash of the seed string.
- Primary hue uniform in [0, 360) minus [235, 275] (draw in [0, 320) and add 40 when ≥ 235); accent hue = primary + one of ±30 (analogous) or 180 (complementary), chosen by the RNG.
- Conversion OKLCH → OKLab → linear sRGB with Björn Ottosson's matrices; out of gamut: lower C in steps of 0.005 until every channel is in [0, 1]. Relative luminance from linear sRGB (`0.2126 R + 0.7152 G + 0.0722 B`), ratio `(L1 + 0.05) / (L2 + 0.05)`.
- Starting L/C per token (light | dark): background 0.99/0.005 | 0.17/0.01; foreground 0.20/0.02 | 0.96/0.01; card, popover = background (dark: L 0.21); primary 0.55/0.15 | 0.72/0.14; primary-foreground 0.99/0.01 | 0.18/0.02; secondary, muted, accent 0.95/0.02 | 0.27/0.02 (accent uses the accent hue); their foregrounds as foreground, muted-foreground 0.48/0.02 | 0.72/0.02; destructive 0.55/0.20 hue 27 | 0.65/0.19 hue 27; border, input 0.62/0.02 | 0.52/0.02; ring = primary; chart-1…5 at primary hue +0/+72/+144/+216/+288, L 0.62 | 0.70, C 0.14. Neutrals take the primary hue.
- Fix-up: for a failing pair move the first token's L away from the second's (darker in light, lighter in dark; for `primary-foreground/primary` and `background/destructive` move the second token) in steps of 0.01, at most 60 steps; still failing → throw `palette: <mode> <pair> cannot reach <min>:1 (seed <seed>)`.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test --test-name-pattern="palette" plugins/tdd-flow/tests/cli.test.cjs`
Expected: 3 pass.

- [ ] **Step 5: Commit**

```bash
git add plugins/tdd-flow/bin/tdd-flow plugins/tdd-flow/tests/cli.test.cjs
git commit -m "tdd-flow: palette command - random OKLCH scheme with WCAG contrast"
```

### Task 2: `github-plan` validation and rendering (pure)

**Files:**
- Modify: `plugins/tdd-flow/bin/tdd-flow` (new section `// ---------- github-plan ----------`; export `checkPlan`, `childTitle`, `childCode`, `childBody`, `childrenTable`, `roadmapBody`, `roadmapAppend`)
- Test: `plugins/tdd-flow/tests/cli.test.cjs`

**Interfaces:**
- Plan shape (from the spec, section 2): `{repo, createRepo?: {private: boolean, description: string, dir: string}, files?: Record<path,string>, epics: Epic[]}`; `Epic = {key, short, title, body, phase: number, dependsOn: string[], children: Child[]}`; `Child = {key, summary, area: 'backend'|'web'|'both', goal, scope: string[], outOfScope: string[], dependsOn: string[]}`. `dependsOn` items are plan keys or `#<n>`. `createRepo.dir` is the absolute folder to clone into.
- `checkPlan(plan) -> void`, throws on: missing `repo` (`owner/name`), a key used twice (epics and children share one key space), an unknown `dependsOn` key, a dependency cycle (over children, with an epic's `dependsOn` meaning every child of that epic), an epic without children, `area` outside the three values.
- `childCode(epic, index) -> string`: first letter of `short` (upper case) + `'abcdefghijklmnopqrstuvwxyz'[index]`.
- `childTitle(epic, epicNumber, index, child) -> string`: `${short} #${epicNumber}${letter}: ${summary} (epic #${epicNumber})`.
- `childBody(epicNumber, code, depends: string[], child) -> string`: header line, blank line, `## Goal`, goal, `## Scope` bullets, `## Out of scope` bullets (`–` line when empty). `depends` are `#<n>` strings; empty → `–`.
- `childrenTable(epic, rows: {code, number, depends: string[]}[]) -> string`: `## Children` + table `| Order | Child | Issue | Depends on |`, Child cell = `<code> <summary>`.
- `roadmapBody(entries) -> string` and `roadmapAppend(existing: string, entries) -> string`, `entries = {epic, number, children: {number, summary, depends}[]}[]`. New body: intro line, legend, `## Epic dependencies` with a ```` ```mermaid ```` `flowchart LR` (`E<n>["#<n> <short><br/>(phase <p>)"]`, edges from `dependsOn` epics), `## Overview` table `| Phase | Epic | When |`, then per epic `## Phase <p> - #<n> <short>` with `| Order | Child | Status | Depends on |`, status `🔎 needs analysis`. Append: inserts new nodes and edges before the closing ```` ``` ```` of the first mermaid block (adds the block when none), new rows at the end of the Overview table, new phase sections at the end; no existing line changes.
- Table cells escape `|` as `\|`.

- [ ] **Step 1: Write the failing tests**

```js
const { checkPlan, childTitle, childCode, childBody, childrenTable, roadmapBody, roadmapAppend } = require(CLI);
const EPIC = { key: 'E1', short: 'Gmail', title: 'EPIC: Gmail integration - inquiries', body: 'Why.', phase: 7, dependsOn: [],
  children: [{ key: 'E1a', summary: 'connect mailboxes', area: 'backend', goal: 'Connect.', scope: ['Poll the label'], outOfScope: [], dependsOn: ['#36'] },
             { key: 'E1b', summary: 'web | queue', area: 'web', goal: 'Show.', scope: ['Queue page'], outOfScope: ['Push'], dependsOn: ['E1a'] }] };

test('checkPlan refuses duplicate keys, unknown dependencies, cycles and a bad area', () => {
  checkPlan({ repo: 'o/r', epics: [EPIC] });
  const bad = (change, re) => assert.throws(() => checkPlan(change(structuredClone({ repo: 'o/r', epics: [EPIC] }))), re);
  bad((p) => { p.repo = 'r'; return p; }, /repo must be "owner\/name"/);
  bad((p) => { p.epics[0].children[1].key = 'E1a'; return p; }, /key E1a is used twice/);
  bad((p) => { p.epics[0].children[1].dependsOn = ['E9']; return p; }, /E1b depends on unknown E9/);
  bad((p) => { p.epics[0].children[0].dependsOn = ['E1b']; return p; }, /dependency cycle: E1a → E1b → E1a/);
  bad((p) => { p.epics[0].children[0].area = 'db'; return p; }, /E1a: area must be backend, web or both/);
});

test('child title, code and body follow symple-crm #77', () => {
  assert.strictEqual(childCode(EPIC, 0), 'Ga');
  assert.strictEqual(childTitle(EPIC, 76, 0, EPIC.children[0]), 'Gmail #76a: connect mailboxes (epic #76)');
  assert.strictEqual(childBody(76, 'Ga', ['#36', '#27'], EPIC.children[0]),
    '**Epic:** #76 · **Epic child:** Ga · **Depends on:** #36, #27\n\n## Goal\nConnect.\n\n## Scope\n- Poll the label\n\n## Out of scope\n–\n');
});

test('render escapes pipes in table cells', () => {
  const t = childrenTable(EPIC, [{ code: 'Ga', number: 77, depends: ['#36'] }, { code: 'Gb', number: 78, depends: ['#77'] }]);
  assert.match(t, /\| 2 \| Gb web \\\| queue \| #78 \| #77 \|/);
});

test('roadmapAppend adds nodes, overview rows and a phase without changing existing lines', () => {
  const fresh = roadmapBody([{ epic: EPIC, number: 76, children: [{ number: 77, summary: 'connect mailboxes', depends: ['#36'] }] }]);
  assert.match(fresh, /^## Epic dependencies$/m);
  assert.match(fresh, /E76\["#76 Gmail<br\/>\(phase 7\)"\]/);
  assert.match(fresh, /^\| 1 \| #77 connect mailboxes \| 🔎 needs analysis \| #36 \|$/m);
  const next = { ...EPIC, key: 'E2', short: 'Suppliers', phase: 8, dependsOn: ['#76'] };
  const appended = roadmapAppend(fresh, [{ epic: next, number: 90, children: [{ number: 91, summary: 'firm roles', depends: [] }] }]);
  for (const line of fresh.split('\n')) assert.ok(appended.split('\n').includes(line), line);
  assert.match(appended, /E76 --> E90/);
  assert.match(appended, /^## Phase 8 - #90 Suppliers$/m);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="checkPlan|child title|render escapes|roadmapAppend" plugins/tdd-flow/tests/cli.test.cjs`
Expected: FAIL, `checkPlan is not a function`.

- [ ] **Step 3: Implement the seven functions with the signatures above in `bin/tdd-flow`**

Cycle check: depth-first search over the child graph, the error names the path.

- [ ] **Step 4: Run to verify they pass**

Same command. Expected: 4 pass.

- [ ] **Step 5: Commit**

```bash
git add plugins/tdd-flow/bin/tdd-flow plugins/tdd-flow/tests/cli.test.cjs
git commit -m "tdd-flow: github-plan format - checks and rendering in the symple-crm shape"
```

### Task 3: `tdd-flow github-plan` against GitHub

**Files:**
- Modify: `plugins/tdd-flow/bin/tdd-flow` (`githubPlan(inp)`; `'github-plan': githubPlan` in `COMMANDS`)
- Test: `plugins/tdd-flow/tests/cli.test.cjs` (helper `fakeGhStore()`)

**Interfaces:**
- Consumes: Task 2's functions.
- Produces: `githubPlan({plan?, file?}) -> {repo, created: boolean, roadmap: {number, url, created}, epics: {key, number, url, created}[], children: {key, number, url, created}[]}`.
- `gh` calls (all through `gh()`): `auth status`; `repo view <repo> --json name`; `repo create <repo> --private|--public --description <d>`; `repo clone <repo> <dir>`; `issue list -R <repo> --state all --limit 1000 --json number,title,body,url`; `issue create -R <repo> --title <t> --body-file <f>` (prints the URL; the number is its last path part); `issue edit <n> -R <repo> --body-file <f>`. Files are committed with `git` in `<dir>`: `git add -A`, `git commit -m "docs: product brief and design system"`, `git push origin HEAD:main`.

- [ ] **Step 1: Write the fake and the failing tests**

`fakeGhStore()` returns `{env, store}`: a Node script `gh` (shebang `#!/usr/bin/env node`) that keeps `{repos: {<repo>: {bare: <path>, issues: [{number, title, body, url}]}}}` in a JSON file, answers the calls above (repo create makes a bare git repo with `git init --bare -b main`; repo clone runs `git clone <bare> <dir>`), and fails `issue create` once when `FAIL_CREATE_AT=<n>` is set and the next number is `n`.

```js
test('github-plan creates the repo, commits the files, then epics, children with real numbers and the roadmap', () => {
  const { env, store } = fakeGhStore();
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tdd-flow-new-')), 'fridge');
  const plan = { repo: 'o/fridge', createRepo: { private: true, description: 'Fridge', dir }, files: { 'DESIGN.md': '# Design system\n' }, epics: [EPIC] };
  const out = run(os.tmpdir(), 'github-plan', { plan }, env);
  assert.strictEqual(out.ok, true, out.error);
  const issues = store().repos['o/fridge'].issues;
  assert.deepStrictEqual(issues.map((i) => i.title), ['EPIC: Gmail integration - inquiries', 'Gmail #1a: connect mailboxes (epic #1)', 'Gmail #1b: web | queue (epic #1)', 'Roadmap']);
  assert.match(issues[2].body, /^\*\*Epic:\*\* #1 · \*\*Epic child:\*\* Gb · \*\*Depends on:\*\* #2$/m);
  assert.match(issues[0].body, /## Children/);
  assert.strictEqual(execFileSync('git', ['-C', dir, 'show', 'origin/main:DESIGN.md']).toString(), '# Design system\n');
});

test('github-plan rerun after a failure creates nothing twice', () => {
  const { env, store } = fakeGhStore({ repos: ['o/app'] });
  const first = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/app', epics: [EPIC] } }, { ...env, FAIL_CREATE_AT: '3' });
  assert.strictEqual(first.ok, false);
  const second = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/app', epics: [EPIC] } }, env);
  assert.strictEqual(second.ok, true, second.error);
  const titles = store().repos['o/app'].issues.map((i) => i.title);
  assert.strictEqual(new Set(titles).size, titles.length);
  assert.deepStrictEqual(second.result.epics.map((e) => e.created), [false]);
});

test('github-plan appends to an existing roadmap without changing its lines', () => {
  const old = 'Order in which the epics are implemented.\n\n## Overview\n\n| Phase | Epic | When |\n|---|---|---|\n| 1 | #10 Backend | now |\n';
  const { env, store } = fakeGhStore({ repos: ['o/crm'], issues: { 'o/crm': [{ number: 60, title: 'Roadmap', body: old }] } });
  const out = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/crm', epics: [{ ...EPIC, phase: 2 }] } }, env);
  assert.strictEqual(out.ok, true, out.error);
  const body = store().repos['o/crm'].issues.find((i) => i.number === 60).body;
  for (const line of old.split('\n')) assert.ok(body.split('\n').includes(line), line);
  assert.match(body, /^## Phase 2 - #61 Gmail$/m);
  assert.strictEqual(out.result.roadmap.created, false);
});

test('github-plan refuses before any gh write: not logged in, createRepo for an existing repo, a bad plan', () => {
  assert.match(run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/a', epics: [EPIC] } }, fakeGh(null)).error, /gh: not logged in/);
  const { env, store } = fakeGhStore({ repos: ['o/a'] });
  const out = run(os.tmpdir(), 'github-plan', { plan: { repo: 'o/a', createRepo: { private: true, description: '', dir: '/tmp/x' }, epics: [EPIC] } }, env);
  assert.match(out.error, /o\/a already exists: drop createRepo to add to it/);
  assert.deepStrictEqual(store().repos['o/a'].issues, []);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test --test-name-pattern="github-plan" plugins/tdd-flow/tests/cli.test.cjs`
Expected: FAIL, `unknown command github-plan` (or the shape the dispatcher prints for it).

- [ ] **Step 3: Implement `githubPlan(inp)`**

Order: read the plan (`inp.plan`, or `readJSON(inp.file)`), `checkPlan`, `gh auth status`, repo exists check, then the spec's steps 1–5. An issue counts as existing when its title matches exactly; the existing one's number is used. `createRepo.dir` must not exist or be empty, and must not be inside a git work tree (`git -C <parent> rev-parse --is-inside-work-tree`), else refuse `<dir> is inside the git repo <top>: choose a folder outside it`. Body text goes through a temp file (`--body-file`), never the command line.

- [ ] **Step 4: Run to verify they pass**

Same command. Expected: 4 pass. Then the full suite: `node --test plugins/tdd-flow/tests/` → all pass.

- [ ] **Step 5: Commit**

```bash
git add plugins/tdd-flow/bin/tdd-flow plugins/tdd-flow/tests/cli.test.cjs
git commit -m "tdd-flow: github-plan command - repo, epics, children and roadmap, safe to rerun"
```

### Task 4: `design` critic in analyze-requirements

**Files:**
- Modify: `plugins/tdd-flow/workflows/analyze-requirements.js` (near `CRITICS`, line ~354; `PROOF`, line ~403; `LIGHT`, line ~453; meta phase detail line 10)
- Test: `plugins/tdd-flow/tests/cli.test.cjs`

**Interfaces:**
- Produces: a top-level `function designApplies(recheck, drafts, tasks)` → `boolean`: `recheck || drafts.some(d => (d.tasks || []).some(t => t.kind === 'ui')) || tasks.some(t => /\[ui\]/.test(t))`, placed between the markers `// design critic: when it runs` and `// end design critic` so a test can extract it.
- Critic entry `{ key: 'design', ask }` added to `CRITICS` only when `designApplies(recheck, drafts, spec.tasks)`; in `LIGHT` too, so the small lane runs it for a ui spec. `PROOF.design = 'the spec line and the DESIGN.md line, both quoted'`.
- `ask` (exact intent, wording to the builder): read `DESIGN.md` at the repo root **by meaning, in any language and structure**; no file → one major issue "no DESIGN.md: the look is not settled" with fix = an open question; in a recheck with no `[ui]` task and no `## UI` section → no issues. Check: every screen or component the spec touches is described in DESIGN.md or the spec marks it new with its primary action and states; empty, loading and error states are criteria or browser checks; nothing the screen's primary action does not need; mobile and desktop viewports named in the browser checks; accessibility in criteria a test can observe where one can; colours, type and spacing only from DESIGN.md tokens. Do not repeat the testability critic's `[ui]` rules.

- [ ] **Step 1: Write the failing test**

```js
test('designApplies is false for a spec without ui tasks, true with one, always in a recheck', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'analyze-requirements.js'), 'utf8');
  const block = src.match(/\/\/ design critic: when it runs[\s\S]*?\/\/ end design critic/)[0];
  const designApplies = new Function(`${block}\nreturn designApplies;`)();
  assert.strictEqual(designApplies(false, [{ tasks: [{ kind: 'tdd' }] }], ['- [ ] T-1 Export (AC-1)']), false);
  assert.strictEqual(designApplies(false, [{ tasks: [{ kind: 'ui' }] }], []), true);
  assert.strictEqual(designApplies(false, [], ['- [ ] T-2 Form (AC-2) [ui]']), true);
  assert.strictEqual(designApplies(true, [], []), true);
  assert.match(src, /key: 'design'/);
  assert.match(src, /design: 'the spec line and the DESIGN\.md line, both quoted'/);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test --test-name-pattern="designApplies" plugins/tdd-flow/tests/cli.test.cjs`
Expected: FAIL, the regex match is `null`.

- [ ] **Step 3: Add `designApplies`, the critic, `PROOF.design`, `'design'` in `LIGHT`, and "design (ui specs)" in the Critique phase detail**

`drafts` is `[]` in a recheck (declare it where the recheck path skips drafting, if it is not in scope there).

- [ ] **Step 4: Run to verify it passes**

Same command → PASS. Then `claude plugin validate plugins/tdd-flow` → passed.

- [ ] **Step 5: Commit**

```bash
git add plugins/tdd-flow/workflows/analyze-requirements.js plugins/tdd-flow/tests/cli.test.cjs
git commit -m "tdd-flow: design critic for ui specs, reads DESIGN.md by meaning"
```

### Task 5: Skill `/tdd-flow:product`

**Files:**
- Create: `plugins/tdd-flow/skills/product/SKILL.md`

**Interfaces:**
- Consumes: `tdd-flow palette`, `tdd-flow github-plan` (Tasks 1–3); next step `/tdd-flow:analyze-requirements #<n>`.
- Frontmatter: `name: product`; `description:` "This skill should be used when the user runs /tdd-flow:product, or asks to "turn an idea into a roadmap", "plan a new app", "break this product into epics" or "make a product brief". It talks an idea through in chat, writes DESIGN.md with a generated palette, and creates the Roadmap, epics and child issues on GitHub in the owner's format, ready for analyze-requirements."; `argument-hint: "<idea>"`.

- [ ] **Step 1: Write `SKILL.md`** with these sections, following the spec's section 1 step by step (the spec is the source; the skill states each rule once):
  1. *Where it runs* — the existing-app test (git repo + GitHub remote + issue titled `Roadmap`, via `gh issue list --search "Roadmap in:title"`), what it reads there, otherwise new app.
  2. *Conversation* — one question at a time in chat, each built on the last answer; the ground to cover; stop when answers no longer change the breakdown; "just guess" → propose and mark as own call; play back in ~200-word chunks (who and why; v1 scope and non-goals; flows; screens; data), each ending with "what is wrong or missing?".
  3. *Design* — the rules list from the spec (primary action, hierarchy, states, nothing that does not earn its place, trunk test, 375 px and 1280 px, 44 px targets, WCAG 2.2 AA, conventions, one font family, spacing scale); colours only from `tdd-flow palette`, called without a seed, with the returned seed recorded in `DESIGN.md` → `## Colour`; the `DESIGN.md` structure for a new app; for an existing app only screens in the file's own language and style, no palette when it has no DESIGN.md.
  4. *Breakdown* — Foundation first for a new app (the four children from spec section 5, each naming the symple-crm part to copy: `apps/backend`, `apps/web`, `compose.yaml`, `CLAUDE.md`, `.tdd-flow/stack.md`); child size rule; dispatch one read-only checker (`Agent`, `subagent_type: "tdd-flow:code-reviewer"`, model sonnet) with the five checks from the spec, fix what it finds, say what changed; show the breakdown as the Roadmap would look.
  5. *Approval* — the owner approves in chat; for a new app the message names `owner/name`, private, and the clone folder (proposed next to the current folder; refused inside a git repo).
  6. *Write* — plan JSON location per case (new app: scratch folder first, then in `files` as `.tdd-flow/product/<app-slug>.json`; existing app: `.tdd-flow/product/<epic-slug>.json`, uncommitted); run `tdd-flow github-plan <<'TDD_FLOW_JSON' {"file": "<path>"} TDD_FLOW_JSON`; on `ok: false` show the error and offer the rerun (safe).
  7. *Hand over* — Roadmap URL, the issue list, the next command, what is uncommitted; stop.
  Plus a short *Never* list: no GitHub write before approval; no question only in a dialog; no stack choice (Java Spring + symple-crm web); no code generation; no business/YC questions.

- [ ] **Step 2: Validate**

Run: `claude plugin validate plugins/tdd-flow`
Expected: `✔ Validation passed`, the skill listed.

- [ ] **Step 3: Commit**

```bash
git add plugins/tdd-flow/skills/product/SKILL.md
git commit -m "tdd-flow: product skill - idea to roadmap, epics and issues with DESIGN.md"
```

### Task 6: Docs, version, final checks

**Files:**
- Modify: `plugins/tdd-flow/README.md`, `plugins/tdd-flow/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `docs/plans/2026-11-28-tdd-flow-product-brief.md` (Status line)

- [ ] **Step 1: README**
  - Workflows table: a `/tdd-flow:product <idea>` (skill) row.
  - New section `## Product brief` after `## Workflows`' subsections: the flow, the GitHub shape (Roadmap / epic / child, with the title and header formats), `DESIGN.md`, the palette, rerun safety.
  - CLI table: `palette` and `github-plan` rows (input, output, refusals).
  - analyze-requirements row and `### UI tasks`: the `design` critic; replace the sentence naming gstack's `design-consultation`, `design-review`, `qa` with one pointing at `/tdd-flow:product` for the design and the `design` critic for the check.
- [ ] **Step 2: Version** 0.39.0 → 0.40.0 in both manifests; design doc Status → `implemented in tdd-flow 0.40.0` plus any deviations.
- [ ] **Step 3: Full verification**

Run: `node --test plugins/tdd-flow/tests/` → all pass (172 + 12 new); `claude plugin test plugins/tdd-flow` → 16 pass; `claude plugin validate .claude-plugin/marketplace.json` → passed.

- [ ] **Step 4: Manual check** — run `/tdd-flow:product "evidence potravin v lednici"` up to the approval of the breakdown (no GitHub write), and `tdd-flow palette` twice to see two different schemes.

- [ ] **Step 5: Commit**

```bash
git add plugins/tdd-flow/README.md plugins/tdd-flow/.claude-plugin/plugin.json .claude-plugin/marketplace.json docs/plans/2026-11-28-tdd-flow-product-brief.md docs/plans/2026-11-28-tdd-flow-product-brief-plan.md
git commit -m "tdd-flow 0.40.0: product brief - idea to roadmap, DESIGN.md, palette, design critic"
```
