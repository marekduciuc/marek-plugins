'use strict';
// Tests for the pure functions of bin/console.cjs. Run from the repo root: node --test plugins/tdd-flow/tests/
const test = require('node:test');
const assert = require('node:assert');
const consoleMod = require('../bin/console.cjs');

const T = (hm) => `2026-12-14T${hm}:00.000Z`;
const MIN = 60000;
const NOW = Date.parse(T('13:00'));

test('AC-3 timing sums phase groups per spec and in total, counts the open entry up to now, skips bad entries, computes analysis and questions, ranks bottlenecks, and timingTotal sums projects', () => {
  const { timing, timingTotal } = consoleMod;
  const runs = {
    a: { slug: 'a', phases: [
      { phase: 'RED', task: 'T-1', start: T('10:00'), end: T('10:10') },
      { phase: 'GREEN', task: 'T-1', start: T('10:10'), end: T('10:30') },
      { phase: 'ci', task: 'T-1', start: T('10:30'), end: null },
      { phase: 'RED', task: 'T-2', start: T('11:00'), end: T('10:00') },
      { phase: 'GREEN', task: 'T-2', start: 'not a date', end: T('11:00') },
    ] },
    b: { slug: 'b', phases: [
      { phase: 'startup', task: '', start: T('09:00'), end: T('09:05') },
      { phase: 'waiting', task: '', kind: 'permission', start: T('09:05'), end: T('09:15') },
    ] },
    old: { slug: 'old' },
    e: { slug: 'e' },
  };
  const analysis = {
    d: { runs: [{ mode: 'new', status: 'done', start: T('10:00'), end: T('10:05') }, { mode: 'recheck', status: 'needs_clarification', start: T('11:00'), end: T('11:02') }], approvedAt: T('12:00') },
    e: { runs: [{ mode: 'new', status: 'failed', start: T('10:00'), end: T('10:05') }, { mode: 'recheck', status: 'done', start: T('11:00'), end: T('11:02') }] },
    a: { runs: [{ mode: 'new', status: 'done', start: T('08:00'), end: T('08:05') }, { mode: 'recheck', status: 'done', start: T('09:00'), end: T('08:00') }] },
  };
  const t = timing({ runs, analysis }, NOW);
  const g = (slug) => t.specs[slug].groups;
  // a: RED T-1 10 min, GREEN T-1 20 min, open ci 10:30 -> now 150 min (running), bad entries left out and listed
  assert.strictEqual(g('a')['RED T-1'], 10 * MIN);
  assert.strictEqual(g('a')['GREEN T-1'], 20 * MIN);
  assert.strictEqual(g('a').ci, 150 * MIN);
  assert.deepStrictEqual(t.specs.a.running, ['ci']);
  assert.strictEqual(t.specs.a.skipped.length, 3); // 2 bad phases + 1 invalid analysis run
  assert.strictEqual(g('a').analysis, 5 * MIN);
  assert.strictEqual(g('a').questions, 295 * MIN);
  assert.deepStrictEqual(g('b'), { startup: 5 * MIN, waiting: 10 * MIN });
  // d: draft with only an analysis file, approved at 12:00
  assert.strictEqual(g('d').analysis, 7 * MIN);
  assert.strictEqual(g('d').questions, 113 * MIN);
  assert.deepStrictEqual(Object.keys(g('d')).sort(), ['analysis', 'questions']);
  assert.ok(!t.specs.d.running.includes('questions'));
  // e: no approvedAt -> questions up to now and running; its run file has no phases
  assert.strictEqual(g('e').analysis, 7 * MIN);
  assert.strictEqual(g('e').questions, 173 * MIN);
  assert.deepStrictEqual(t.specs.e.running, ['questions']);
  // old: neither phases nor analysis: empty breakdown, not in the total
  assert.deepStrictEqual(g('old'), {});
  const sum = (k) => ['a', 'b', 'd', 'e'].reduce((s, x) => s + (g(x)[k] || 0), 0);
  assert.strictEqual(t.total.groups.analysis, sum('analysis'));
  assert.strictEqual(t.total.groups.questions, sum('questions'));
  assert.strictEqual(t.total.groups.ci, 150 * MIN);
  // bottlenecks: sorted by time descending with share, top flagged, waiting kept apart from working
  const b = t.total.bottlenecks;
  for (let i = 1; i < b.length; i++) assert.ok(b[i - 1].ms >= b[i].ms);
  assert.strictEqual(b[0].top, true);
  assert.ok(b.slice(1).every((x) => !x.top));
  for (const x of Object.values(t.specs).flatMap((s) => [s.groups]).concat([t.total.groups])) {
    for (const v of Object.values(x)) assert.ok(Number.isFinite(v) && v >= 0);
  }
  // empty input
  const empty = timing({ runs: {}, analysis: {} }, NOW);
  assert.deepStrictEqual(empty.total.groups, {});
  assert.deepStrictEqual(empty.total.bottlenecks, []);
  // two projects with the same slug stay two specs; totals are summed per group
  const one = timing({ runs: { x: runs.b }, analysis: {} }, NOW);
  const two = timing({ runs: { x: runs.b }, analysis: {} }, NOW);
  const all = timingTotal([{ project: 'p1', timing: one }, { project: 'p2', timing: two }]);
  assert.strictEqual(all.groups.startup, 10 * MIN);
  assert.strictEqual(all.groups.waiting, 20 * MIN);
  assert.strictEqual(all.bottlenecks[0].top, true);
  assert.strictEqual(all.bottlenecks[0].group, 'waiting');
  assert.strictEqual(timingTotal([]).bottlenecks.length, 0);
});

test('AC-4 overviewRows adds draft and spec-pr rows, derives ci and waitingFor, sorts waiting rows first and never repeats a slug', () => {
  const { overviewRows, waitingFor } = consoleMod;
  const status = [
    { slug: 'run', status: 'running', prUrl: '', details: '' },
    { slug: 'blk', status: 'blocked', prUrl: '', details: '', decision: { id: 'Q-3', question: 'which db?' } },
    { slug: 'perm', status: 'stalled', prUrl: '', details: '', waiting: 'permission', waitingDetail: 'Bash(rm)' },
    { slug: 'lim', status: 'stalled', prUrl: '', details: '', waiting: 'limit', waitingDetail: '' },
    { slug: 'ask', status: 'stalled', prUrl: '', details: '', waiting: 'question', waitingDetail: '' },
    { slug: 'green', status: 'done', prUrl: 'https://github.test/o/r/pull/7', prNumber: 7, details: '' },
    { slug: 'red', status: 'done', prUrl: 'https://github.test/o/r/pull/8', prNumber: 8, details: '' },
    { slug: 'pend', status: 'done', prUrl: 'https://github.test/o/r/pull/10', prNumber: 10, details: '' },
  ];
  const pipeline = {
    awaiting: [
      { slug: 'run', title: 'dup', kind: 'draft', openQuestions: 0, prNumber: null, prUrl: '', checks: '' },
      { slug: 'd0', title: 'Draft zero', kind: 'draft', openQuestions: 0, prNumber: null, prUrl: '', checks: '' },
      { slug: 'd2', title: 'Draft two', kind: 'draft', openQuestions: 2, prNumber: null, prUrl: '', checks: '' },
      { slug: 'sp', title: 'Spec PR', kind: 'spec-pr', openQuestions: 0, prNumber: 9, prUrl: 'https://github.test/o/r/pull/9', checks: 'pass' },
    ],
    openPrs: [],
  };
  const rows = overviewRows(status, pipeline, { green: 'pass', red: 'fail', pend: 'pending' });
  const by = Object.fromEntries(rows.map((r) => [r.slug, r]));
  assert.strictEqual(rows.length, new Set(rows.map((r) => r.slug)).size);
  assert.strictEqual(rows.length, 11);
  assert.deepStrictEqual(by.d0 && { status: by.d0.status, title: by.d0.title, prNumber: by.d0.prNumber, openQuestions: by.d0.openQuestions }, { status: 'draft', title: 'Draft zero', prNumber: null, openQuestions: 0 });
  assert.strictEqual(by.sp.status, 'spec-pr');
  assert.strictEqual(by.sp.prNumber, 9);
  assert.deepStrictEqual([by.green.ci, by.red.ci, by.pend.ci, by.sp.ci, by.d0.ci, by.run.ci], ['pass', 'fail', 'pending', 'pass', 'none', 'none']);
  assert.deepStrictEqual(by.blk.waitingFor, { kind: 'decision', reason: 'open decision Q-3: which db?' });
  assert.deepStrictEqual(by.perm.waitingFor, { kind: 'permission', reason: 'needs permission: Bash(rm)' });
  assert.strictEqual(by.ask.waitingFor.kind, 'question');
  assert.deepStrictEqual(by.lim.waitingFor, { kind: 'limit', reason: 'usage limit reached' });
  assert.deepStrictEqual(by.green.waitingFor, { kind: 'merge', reason: 'PR #7 green, merge approval' });
  assert.deepStrictEqual(by.d0.waitingFor, { kind: 'approve-spec', reason: 'draft awaiting approval' });
  assert.deepStrictEqual(by.d2.waitingFor, { kind: 'questions', reason: 'draft: 2 open questions' });
  assert.deepStrictEqual(by.sp.waitingFor, { kind: 'merge-spec', reason: 'spec PR #9 green' });
  for (const s of ['run', 'red', 'pend']) assert.strictEqual(by[s].waitingFor, null);
  // waiting rows sort first
  const firstNull = rows.findIndex((r) => r.waitingFor === null);
  assert.ok(rows.slice(firstNull).every((r) => r.waitingFor === null));
  assert.strictEqual(firstNull, 8);
  assert.deepStrictEqual(waitingFor(by.green), by.green.waitingFor);
  // no pipeline: ci unknown for a PR row, and an unknown checks word is unknown too
  const noPipe = overviewRows(status, null, {});
  assert.strictEqual(noPipe.find((r) => r.slug === 'green').ci, 'unknown');
  assert.strictEqual(noPipe.find((r) => r.slug === 'green').waitingFor, null);
  assert.strictEqual(overviewRows(status, pipeline, { green: '' }).find((r) => r.slug === 'green').ci, 'unknown');
});

test('AC-31 overviewAll tags rows with project, lists waiting rows of available projects in kind, project name, slug order and keeps registry order', () => {
  const { overviewAll } = consoleMod;
  const row = (slug, kind) => ({ slug, status: 'done', ci: 'pass', waitingFor: kind ? { kind, reason: kind } : null });
  const projects = [
    { id: 'p1', name: 'zeta', path: '/z', available: true, reason: '', rows: [row('same', null), row('s1', 'merge'), row('same2', 'decision')], queue: [{ slug: 'q1', title: 'Q', wave: 1, why: '' }], pipelineError: '' },
    { id: 'p2', name: 'alpha', path: '/a', available: true, reason: '', rows: [row('same', 'merge'), row('a-d', 'decision')], queue: [], pipelineError: '' },
    { id: 'p3', name: 'gone', path: '/g', available: false, reason: 'not a repo', rows: [row('x', 'decision')], queue: [{ slug: 'qx', title: '', wave: 1, why: '' }], pipelineError: '' },
  ];
  const before = JSON.stringify(projects);
  const out = overviewAll(projects);
  assert.deepStrictEqual(out.projects.map((p) => p.id), ['p1', 'p2', 'p3']);
  assert.deepStrictEqual(out.waiting.map((r) => [r.kind || r.waitingFor.kind, r.project, r.slug]), [
    ['decision', 'p2', 'a-d'], ['decision', 'p1', 'same2'], ['merge', 'p2', 'same'], ['merge', 'p1', 's1'],
  ]);
  assert.deepStrictEqual(out.waiting.map((r) => r.projectName), ['alpha', 'zeta', 'alpha', 'zeta']);
  const p1 = out.projects[0];
  assert.ok(p1.rows.slice(0, 2).every((r) => r.waitingFor) && p1.rows[2].waitingFor === null);
  assert.ok(p1.rows.every((r) => r.project === 'p1' && r.projectName === 'zeta'));
  assert.strictEqual(out.projects[1].rows.find((r) => r.slug === 'same').project, 'p2');
  assert.strictEqual(p1.rows.find((r) => r.slug === 'same').project, 'p1');
  assert.deepStrictEqual(p1.queue.map((q) => [q.slug, q.project]), [['q1', 'p1']]);
  assert.ok(!out.waiting.some((r) => r.project === 'p3'));
  assert.deepStrictEqual(out.projects[2].rows, []);
  assert.deepStrictEqual(out.projects[2].queue, []);
  assert.strictEqual(JSON.stringify(projects), before);
});

test('AC-39 timing counts analysis phases of a run with a breakdown as analysis: <phase> clipped to the run, the rest as analysis, and a run without breakdown wholly as analysis', () => {
  const { timing, timingTotal } = consoleMod;
  const analysis = { s: { runs: [
    { mode: 'new', status: 'done', start: T('10:00'), end: T('10:10'), breakdown: { phases: [
      { phase: 'Context', start: T('09:59'), end: T('10:00') },
      { phase: 'Draft', start: T('10:01'), end: T('10:07') },
      { phase: 'Synthesize', start: T('10:07'), end: T('10:09') },
    ], agents: [] } },
    { mode: 'recheck', status: 'done', start: T('11:00'), end: T('11:02'), breakdown: null, breakdownReason: 'workflow journal not found' },
  ], approvedAt: T('12:00') } };
  const t = timing({ runs: {}, analysis }, NOW);
  const g = t.specs.s.groups;
  assert.strictEqual(g['analysis: Draft'], 6 * MIN);
  assert.strictEqual(g['analysis: Synthesize'], 2 * MIN);
  assert.ok(!('analysis: Context' in g));
  assert.strictEqual(g.analysis, 4 * MIN);
  // questions come from the whole runs: 10:00 -> 12:00 minus 10 and 2 minutes
  assert.strictEqual(g.questions, 108 * MIN);
  const phaseSum = g['analysis: Draft'] + g['analysis: Synthesize'] + g.analysis;
  assert.ok(phaseSum <= 12 * MIN);
  assert.strictEqual(t.total.groups['analysis: Draft'], 6 * MIN);
  assert.ok(t.total.bottlenecks.some((x) => x.group === 'analysis: Draft'));
  const all = timingTotal([{ project: 'p1', timing: t }, { project: 'p2', timing: t }]);
  assert.strictEqual(all.groups['analysis: Draft'], 12 * MIN);
  assert.strictEqual(all.groups.analysis, 8 * MIN);
  // a phase longer than its run is clipped; a run's groups never exceed its length
  const clipped = timing({ runs: {}, analysis: { c: { runs: [{ mode: 'new', status: 'done', start: T('10:00'), end: T('10:05'), breakdown: { phases: [{ phase: 'Draft', start: T('09:50'), end: T('10:30') }] } }] } } }, NOW);
  assert.strictEqual(clipped.specs.c.groups['analysis: Draft'], 5 * MIN);
  assert.ok(!clipped.specs.c.groups.analysis);
});

// ---- page: render.js (T-11) ----
// Assumed export names of render.js (the spec fixes only tokenFromSearch, connect, githubLine, actionState, eventsUrl):
// renderOverview(data, filter), renderDetail(detail), renderTiming(data), formatDuration(ms), detailUrl(project, slug),
// createApi(fetch, token) -> {get, post, spec}.
const fs = require('node:fs');
const path = require('node:path');
const CONSOLE_DIR = path.join(__dirname, '..', 'console');
const EVIL = '<img src=x onerror=alert(1)>';
const page = () => require('../console/render.js');
const stripTags = (s) => s.replace(/<[^>]*>/g, '');
const rowOf = (html, needle) => (html.split('<tr').find((r) => r.includes(needle)) || '');
const noStyle = (html) => assert.ok(!/ style=|<style/.test(html), 'no inline style');

const overviewData = () => ({
  registryError: '', jobs: [],
  projects: [
    { id: 'p1', name: 'Alpha', available: true, reason: '', pipelineError: '', queue: [], rows: [
      { slug: 'a-spec', title: 'A spec', project: 'p1', projectName: 'Alpha', status: 'done', phase: '', done: 3, total: 4, task: 'T-4', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', ci: 'pass', waitingFor: { kind: 'merge', reason: 'PR #12 green, merge approval' } },
      { slug: 'untitled-spec', title: '', project: 'p1', projectName: 'Alpha', status: 'running', phase: 'GREEN', done: null, total: null, task: '', prNumber: null, prUrl: '', ci: 'none', waitingFor: null },
    ] },
    { id: 'p2', name: 'Beta', available: true, reason: '', pipelineError: '', queue: [], rows: [
      { slug: 'c-spec', title: 'C spec', project: 'p2', projectName: 'Beta', status: 'draft', phase: '', done: null, total: null, task: '', prNumber: null, prUrl: '', ci: 'none', waitingFor: { kind: 'approve-spec', reason: 'draft awaiting approval' } },
    ] },
  ],
  waiting: [
    { slug: 'a-spec', title: 'A spec', project: 'p1', projectName: 'Alpha', status: 'done', waitingFor: { kind: 'merge', reason: 'PR #12 green, merge approval' }, prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', ci: 'pass', done: 3, total: 4, task: 'T-4', phase: '' },
    { slug: 'c-spec', title: 'C spec', project: 'p2', projectName: 'Beta', status: 'draft', waitingFor: { kind: 'approve-spec', reason: 'draft awaiting approval' }, prNumber: null, prUrl: '', ci: 'none', done: null, total: null, task: '', phase: '' },
  ],
});

// The fields of consoleSpec in bin/tdd-flow plus those the page takes from the overview row (waitingFor, ci).
const detailData = (over = {}) => ({
  project: 'p1', projectName: 'Alpha', slug: 'a-spec', title: 'A spec', status: 'done', details: 'run stopped: waiting for merge',
  issueUrl: 'https://github.com/o/r/issues/7', issueNumber: 7, ci: 'pass',
  waitingFor: { kind: 'merge', reason: 'PR #12 green, merge approval' },
  decision: { id: 'Q-1', question: 'Which database?', recommendation: 'sqlite', options: [], tasks: [] },
  openQuestions: [{ id: 'Q-1', kind: 'user', question: 'Which database?', assumption: 'sqlite' }],
  resolvedQuestions: [{ id: 'Q-2', question: 'Is it fast?', answer: 'yes please', date: '14.12.2026', where: 'no change' }],
  tasks: [{ id: 'T-1', title: 'First task', done: true, kind: 'tdd' }, { id: 'T-2', title: 'Second task', done: false, kind: 'tdd' }],
  findings: [{ heading: 'T-1 round 1', text: 'looks fine' }],
  prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', checks: 'pass', attach: 'claude attach abc',
  analysis: { runs: [] },
  ...over,
});

test('AC-18 render functions and API client: overview, detail, timing, escaping and token header', async () => {
  const r = page();
  // overview, all projects
  const html = r.renderOverview(overviewData(), 'all');
  const h2 = (name) => html.search(new RegExp(`<h2[^>]*>\\s*${name}`));
  assert.ok(h2('Waiting for you') >= 0, 'waiting group heading');
  assert.ok(h2('Waiting for you') < h2('Alpha') && h2('Alpha') < h2('Beta'), 'waiting group first, then one group per project');
  const waitingPart = html.slice(h2('Waiting for you'), h2('Alpha'));
  assert.ok(waitingPart.includes('Alpha') && waitingPart.includes('Beta'), 'waiting rows name their project');
  assert.ok(/<label[^>]*for="project-filter"/.test(html) && /<select[^>]*id="project-filter"/.test(html), 'labelled select');
  for (const opt of ['all projects', 'Alpha', 'Beta']) assert.ok(new RegExp(`<option[^>]*>\\s*${opt}\\s*</option>`).test(html), `option ${opt}`);
  const row = stripTags(rowOf(html.slice(h2('Alpha')), 'a-spec'));
  for (const part of ['done', '3/4', 'T-4', '12', 'pass', 'PR #12 green, merge approval']) assert.ok(row.includes(part), `row shows ${part}`);
  assert.ok(/<a[^>]*href="https:\/\/github.com\/o\/r\/pull\/12"/.test(rowOf(html, 'a-spec')), 'PR number is a link');
  const noTasks = stripTags(rowOf(html.slice(h2('Alpha')), 'untitled-spec'));
  assert.ok(noTasks.includes('GREEN') && /(^|\s)-(\s|$)/.test(noTasks), 'phase and "-" without tasks.md');
  assert.ok(stripTags(html).includes('untitled-spec'), 'title-less spec shows its slug');
  // filter
  const only2 = r.renderOverview(overviewData(), 'p2');
  assert.ok(!/<h2[^>]*>\s*Alpha/.test(only2) && !only2.includes('a-spec') && only2.includes('c-spec'), 'filter keeps only that project');
  assert.ok(/<h2[^>]*>\s*Waiting for you/.test(only2) && only2.includes('draft awaiting approval'));
  // unavailable project and empty states
  const d = overviewData(); d.projects[1] = { id: 'p2', name: 'Beta', available: false, reason: 'path missing', rows: [], queue: [], pipelineError: '' };
  assert.ok(stripTags(r.renderOverview(d, 'all')).includes('unavailable: path missing'));
  assert.ok(stripTags(r.renderOverview({ projects: [], waiting: [], jobs: [], registryError: '' }, 'all')).includes('no projects yet: run the autopilot or analyze-requirements in a repo, or tdd-flow console --add &lt;path&gt;'));
  const empty = overviewData(); empty.projects[1].rows = []; empty.waiting = [empty.waiting[0]];
  assert.ok(stripTags(r.renderOverview(empty, 'all')).includes('no specs yet'));
  // detail
  const det = r.renderDetail(detailData());
  const dt = stripTags(det);
  for (const part of ['Alpha', 'Q-1', 'Which database?', 'T-1', 'First task', 'Second task', 'T-1 round 1', 'looks fine', 'run stopped: waiting for merge', 'Analysis']) assert.ok(dt.includes(part), `detail shows ${part}`);
  assert.ok(/<form[^>]*data-action="answer"[^>]*data-project="p1"/.test(det) || /<form[^>]*data-project="p1"[^>]*data-action="answer"/.test(det), 'answer form carries project');
  assert.ok(/<label/.test(det) && /<textarea/.test(det) && /data-id="Q-1"/.test(det));
  const btn = (html, action) => (html.match(new RegExp(`<button[^>]*data-action="${action}"[^>]*>`)) || [''])[0];
  assert.ok(btn(det, 'merge').includes('data-project="p1"') && btn(det, 'merge').includes('data-slug="a-spec"') && btn(det, 'merge').includes('data-kind="feature"'));
  assert.strictEqual(btn(det, 'approve'), '', 'no Approve for a merge row');
  assert.ok(/<button[^>]*data-copy="claude attach abc"/.test(det));
  assert.ok(/<button[^>]*>\s*Back to overview\s*<\/button>/.test(det));
  const approve = r.renderDetail(detailData({ waitingFor: { kind: 'approve-spec', reason: 'draft awaiting approval' }, attach: '', findings: [] }));
  assert.ok(btn(approve, 'approve').includes('data-project="p1"') && btn(approve, 'merge') === '' && !approve.includes('data-copy'));
  assert.ok(stripTags(approve).includes('no findings recorded'));
  assert.ok(btn(r.renderDetail(detailData({ waitingFor: { kind: 'merge-spec', reason: 'x' } })), 'merge').includes('data-kind="spec"'));
  // timing
  const tm = { projects: [{ id: 'p1', name: 'Alpha', timing: { specs: { 'a-spec': { groups: { 'GREEN T-1': 3900000, ci: 180000, waiting: 45000 }, running: [], skipped: [] }, 'b-spec': { groups: {}, running: [], skipped: [] } }, total: { groups: {}, bottlenecks: [] } } }],
    total: { groups: {}, bottlenecks: [{ group: 'GREEN T-1', ms: 3900000, share: 0.5, top: true, waiting: false }, { group: 'ci', ms: 180000, share: 0.3, top: false, waiting: false }, { group: 'waiting', ms: 45000, share: 0.2, top: false, waiting: true }] } };
  tm.projects[0].timing.total = tm.total;
  tm.projects[0].timing.specs['a-spec'].bottlenecks = tm.total.bottlenecks;
  const th = r.renderTiming(tm);
  const tt = stripTags(th);
  for (const part of ['1 h 05 min', '3 min', '45 s', 'Alpha', 'a-spec', 'Total', '50%', '30%', '20%', 'no timing recorded']) assert.ok(tt.includes(part), `timing shows ${part}`);
  for (const v of [50, 30, 20]) assert.ok(th.includes(`<meter min="0" max="100" value="${v}">`), `meter ${v}`);
  assert.ok(/<tr[^>]*class="[^"]*bottleneck[^"]*"[^>]*>(?:(?!<\/tr>)[\s\S])*GREEN T-1/.test(th), 'bottleneck row marked');
  assert.ok(/bottleneck/i.test(tt) && tt.includes('GREEN T-1'));
  assert.ok(stripTags(r.renderTiming({ projects: [], total: { groups: {}, bottlenecks: [] } })).includes('no timing recorded yet'));
  // accessibility
  for (const out of [html, det, th]) {
    for (const m of out.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)) assert.ok(/aria-label="[^"]+"/.test(m[1]) || stripTags(m[2]).trim(), 'button has a name');
    if (out.includes('<table')) assert.ok(out.includes('<th'), 'tables have header cells');
  }
  // escaping + no inline style + no external asset
  const evilOv = overviewData(); evilOv.projects[0].name = EVIL; evilOv.projects[0].rows[0].title = EVIL; evilOv.projects[0].rows[0].projectName = EVIL;
  evilOv.waiting[0].title = EVIL; evilOv.waiting[0].projectName = EVIL;
  const evilDet = r.renderDetail(detailData({ projectName: EVIL, title: EVIL, decision: { id: 'Q-1', question: EVIL, recommendation: EVIL }, openQuestions: [{ id: 'Q-4', kind: 'user', question: EVIL, assumption: EVIL }], resolvedQuestions: [{ id: 'Q-2', question: EVIL, answer: EVIL, date: '' }], findings: [{ heading: EVIL, text: EVIL }] }));
  const evilTm = r.renderTiming({ projects: [{ id: 'p1', name: EVIL, timing: tm.projects[0].timing }], total: tm.total });
  for (const out of [r.renderOverview(evilOv, 'all'), evilDet, evilTm]) { assert.ok(!out.includes('<img'), 'markup escaped'); assert.ok(out.includes('&lt;img')); }
  for (const out of [html, only2, det, approve, th, evilDet]) { noStyle(out); assert.ok(!/(src|href)="https?:\/\/(?!github\.com)/.test(out)); assert.ok(!/<(script|link)[^>]*(src|href)="https?:/.test(out)); }
  for (const f of ['console.js', 'render.js']) assert.ok(!/https?:\/\//.test(fs.readFileSync(path.join(CONSOLE_DIR, f), 'utf8')), `${f} has no external URL`);
  // API client
  const calls = [];
  const fakeFetch = async (url, opts = {}) => { calls.push({ url, opts }); return { ok: true, status: 200, json: async () => ({}) }; };
  const api = r.createApi(fakeFetch, 't0k');
  await api.get('/api/overview');
  await api.post('/api/action/approve', { project: 'p1', slug: 's' });
  await api.spec('a/b', 's c');
  assert.strictEqual(calls.length, 3);
  for (const c of calls) assert.strictEqual(c.opts.headers['X-Console-Token'], 't0k');
  assert.strictEqual(calls[1].opts.method, 'POST');
  assert.deepStrictEqual(JSON.parse(calls[1].opts.body), { project: 'p1', slug: 's' });
  assert.strictEqual(calls[2].url, '/api/p/a%2Fb/spec/s%20c');
  assert.strictEqual(r.detailUrl('a/b', 's c'), '/api/p/a%2Fb/spec/s%20c');
  assert.strictEqual(r.eventsUrl('a b&c'), '/api/events?token=a%20b%26c');
  assert.deepStrictEqual([45000, 180000, 3900000].map(r.formatDuration), ['45 s', '3 min', '1 h 05 min']);
});

test('AC-23 page state: tokenFromSearch, connect, githubLine and actionState', () => {
  const r = page();
  assert.strictEqual(r.tokenFromSearch('?token=abc&x=1'), 'abc');
  assert.strictEqual(r.tokenFromSearch('?x=1'), '');
  assert.strictEqual(r.tokenFromSearch(''), '');
  // fake EventSource: records its URL; fire(type, event) calls the listeners added with addEventListener
  const made = [];
  class FakeES {
    constructor(url) { this.url = url; this.l = {}; made.push(this); }
    addEventListener(type, fn) { (this.l[type] = this.l[type] || []).push(fn); }
    fire(type, ev = {}) { for (const fn of this.l[type] || []) fn(ev); }
  }
  const states = [];
  r.connect(FakeES, 'a b', (s) => states.push(s));
  assert.strictEqual(made.length, 1);
  assert.strictEqual(made[0].url, r.eventsUrl('a b'));
  made[0].fire('overview', { data: JSON.stringify({ projects: [], waiting: [], jobs: [] }) });
  assert.deepStrictEqual(states[states.length - 1].data, { projects: [], waiting: [], jobs: [] });
  made[0].fire('error');
  assert.strictEqual(states[states.length - 1].banner, 'reconnecting…');
  made[0].fire('open');
  assert.strictEqual(states[states.length - 1].banner, '');
  made[0].fire('error');
  made[0].fire('overview', { data: '{"projects":[],"waiting":[],"jobs":[]}' });
  assert.strictEqual(states[states.length - 1].banner, '');
  assert.strictEqual(made.length, 1, 'error never opens a second EventSource');
  // no token
  const none = [];
  r.connect(FakeES, '', (s) => none.push(s));
  assert.strictEqual(made.length, 1, 'no EventSource without a token');
  assert.strictEqual(none[none.length - 1].banner, 'no token: open the printed URL');
  // githubLine
  assert.strictEqual(r.githubLine({ pipelineError: 'gh: not logged in' }), 'GitHub unavailable');
  assert.strictEqual(r.githubLine({ pipelineError: '' }), '');
  // actionState
  assert.deepStrictEqual([['answer', 'answering…'], ['approve', 'approving…'], ['merge', 'merging…']].map(([k, w]) => { const s = r.actionState(k, 'pending', ''); return [s.label, s.disabled, w]; }),
    [['answering…', true, 'answering…'], ['approving…', true, 'approving…'], ['merging…', true, 'merging…']]);
  const idle = r.actionState('merge', 'idle', '');
  assert.strictEqual(idle.disabled, false);
  assert.notStrictEqual(idle.label, 'merging…');
  const err = r.actionState('merge', 'error', 'merge refused');
  assert.strictEqual(err.disabled, false);
  assert.strictEqual(err.error, 'merge refused');
  assert.strictEqual(err.label, idle.label);
  const done = r.actionState('merge', 'done', '');
  assert.strictEqual(done.label, idle.label);
  assert.strictEqual(done.disabled, false);
  assert.ok(!done.error);
  // the token is never stored
  for (const f of ['render.js', 'console.js']) assert.ok(!/localStorage|sessionStorage|document\.cookie/.test(fs.readFileSync(path.join(CONSOLE_DIR, f), 'utf8')), `${f} does not store the token`);
});

test('AC-40 spec detail renders the Analysis section with runs and breakdown', () => {
  const r = page();
  const agents = [
    { label: 'scope', phase: 'Draft', model: 'sonnet', ms: 120000, tokens: 111 },
    { label: 'risk', phase: 'Draft', model: 'opus', ms: 300000, tokens: 222 },
    { label: 'context', phase: 'Context', model: 'haiku', ms: 45000, tokens: 333 },
  ];
  const phases = [
    { phase: 'Context', start: T('10:00'), end: T('10:01'), wallMs: 60000, claudeMs: 60000, agents: 1, tokens: 333 },
    { phase: 'Draft', start: T('10:01'), end: T('10:07'), wallMs: 360000, claudeMs: 600000, agents: 2, tokens: 333 },
    { phase: 'Synthesize', start: T('10:07'), end: T('10:09'), wallMs: 120000, claudeMs: 120000, agents: 1, tokens: 987 },
  ];
  const analysis = { approvedAt: '', runs: [
    { mode: 'new', status: 'done', start: T('10:00'), end: T('11:05'), claudeMs: 2700000, tokens: 987, breakdown: { phases, agents } },
    { mode: 'recheck', status: 'failed', start: T('11:10'), end: T('11:13'), breakdown: null, breakdownReason: 'workflow journal not found' },
  ] };
  const html = r.renderDetail(detailData({ analysis }));
  const at = html.search(/<h[23][^>]*>\s*Analysis\s*<\/h[23]>/);
  assert.ok(at >= 0, 'Analysis heading');
  const sec = html.slice(at);
  const text = stripTags(sec);
  assert.ok(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*new(?:(?!<\/tr>)[\s\S])*done/.test(sec), 'row of the first run');
  assert.ok(/<tr[^>]*>(?:(?!<\/tr>)[\s\S])*recheck(?:(?!<\/tr>)[\s\S])*failed/.test(sec), 'row of the second run');
  for (const part of ['1 h 05 min', '45 min', '987', '3 min', 'workflow journal not found']) assert.ok(text.includes(part), `analysis shows ${part}`);
  assert.strictEqual((sec.match(/<details/g) || []).length, 1, 'one details element, only for the run with a breakdown');
  const details = sec.slice(sec.indexOf('<details'), sec.indexOf('</details>'));
  const order = (names) => names.map((n) => details.indexOf(n));
  const idx = order(['risk', 'scope', 'context']);
  assert.ok(idx.every((i) => i >= 0) && idx[0] < idx[1] && idx[1] < idx[2], 'agents sorted by time descending');
  const pidx = order(['>Draft<', '>Synthesize<']);
  assert.ok(pidx.every((i) => i >= 0) && pidx[0] < pidx[1], 'phases sorted by time descending');
  for (const part of ['sonnet', 'opus', 'haiku']) assert.ok(details.includes(part));
  assert.strictEqual((details.match(/class="[^"]*\blongest\b[^"]*"/g) || []).length, 2, 'one longest row per list');
  assert.strictEqual((stripTags(details).match(/longest/g) || []).length, 2, 'the text longest per list');
  assert.ok(/<tr[^>]*class="[^"]*\blongest\b[^"]*"[^>]*>(?:(?!<\/tr>)[\s\S])*risk/.test(details), 'longest agent is risk');
  noStyle(html);
  // no runs
  assert.ok(stripTags(r.renderDetail(detailData({ analysis: { runs: [] } }))).includes('no analysis recorded'));
  // escaping of label, phase and model
  const evil = { runs: [{ mode: 'new', status: 'done', start: T('10:00'), end: T('10:10'), claudeMs: 1, tokens: 1, breakdown: { phases: [{ phase: EVIL, wallMs: 1, claudeMs: 1, agents: 1, tokens: 1 }], agents: [{ label: EVIL, phase: EVIL, model: EVIL, ms: 1, tokens: 1 }] } }] };
  const evilHtml = r.renderDetail(detailData({ analysis: evil }));
  assert.ok(!evilHtml.includes('<img') && evilHtml.includes('&lt;img'));
  noStyle(evilHtml);
});

// ---- AC-19 merge confirmation dialog (T-12) ----
// Assumed API of render.js: createMergeDialog({document, host, post, describe}) -> {open(button)}; it delegates `click` and `keydown`
// on `host`: a click on [data-action="merge"] opens the dialog (host.innerHTML = renderMergeDialog markup, role="dialog" aria-modal="true",
// buttons [data-merge-confirm] and [data-merge-cancel]), Escape or Cancel closes it and focuses the Merge button again,
// Confirm calls post('/api/action/merge', {project, slug, kind, confirm: true}) and the button shows `merging…`, disabled.
function domStub() {
  const doc = { activeElement: null };
  const mk = (name, attrs = {}) => ({ name, attrs, disabled: false, textContent: attrs.text || '', focus() { doc.activeElement = this; },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }, closest(sel) { return this.sels && this.sels.includes(sel) ? this : null; } });
  const host = {
    listeners: {}, _html: '', els: {},
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    dispatch(t, ev) { for (const fn of this.listeners[t] || []) fn(ev); },
    get innerHTML() { return this._html; },
    set innerHTML(v) {
      this._html = v; this.els = {};
      if (/role="dialog"/.test(v)) {
        const dlg = mk('dialog', { role: 'dialog', 'aria-modal': (v.match(/<[^>]*role="dialog"[^>]*aria-modal="([^"]*)"/) || v.match(/<[^>]*aria-modal="([^"]*)"[^>]*role="dialog"/) || [])[1] });
        dlg.textContent = v.replace(/<[^>]*>/g, ' ');
        const ok = mk('confirm'); ok.sels = ['[data-merge-confirm]'];
        const cancel = mk('cancel'); cancel.sels = ['[data-merge-cancel]'];
        this.els = { dialog: dlg, ok, cancel };
      }
    },
    querySelector(sel) {
      const e = this.els;
      if (/role="dialog"|\[role=dialog\]/.test(sel)) return e.dialog || null;
      if (sel.includes('data-merge-confirm')) return e.ok || null;
      if (sel.includes('data-merge-cancel')) return e.cancel || null;
      return null;
    },
    open() { return !!this.els.dialog; },
  };
  const button = mk('merge', { 'data-action': 'merge', 'data-project': 'p1', 'data-slug': 'a-spec', 'data-kind': 'feature' });
  button.sels = ['[data-action="merge"]'];
  return { doc, host, button };
}

test('AC-19 merge dialog names project, PR and title and takes focus, Escape and Cancel close it without a request, Confirm posts with confirm:true and the button shows merging…', async () => {
  const { doc, host, button } = domStub();
  const posts = [];
  const post = async (url, body) => { posts.push([url, body]); return { ok: true }; };
  const r = page();
  assert.strictEqual(typeof r.createMergeDialog, 'function', 'render.js exports createMergeDialog');
  r.createMergeDialog({ document: doc, host, post, describe: () => ({ projectName: 'Alpha', prNumber: 12, title: 'A spec title' }) });
  const isOpen = () => !!host.querySelector('[role="dialog"]');

  // activate Merge: dialog opens, names things, has focus; no POST yet
  doc.activeElement = button;
  host.dispatch('click', { target: button });
  assert.ok(isOpen(), 'dialog is open');
  const dlg = host.querySelector('[role="dialog"]');
  assert.strictEqual(dlg.getAttribute('aria-modal'), 'true');
  for (const part of ['Alpha', '12', 'A spec title']) assert.ok(dlg.textContent.includes(part), `dialog names ${part}`);
  assert.ok(doc.activeElement && doc.activeElement !== button, 'focus moved into the dialog');
  assert.deepStrictEqual(posts, [], 'no POST before Confirm');

  // Escape closes, no request, focus back on Merge
  host.dispatch('keydown', { key: 'Escape', target: dlg });
  assert.ok(!isOpen(), 'Escape closes the dialog');
  assert.strictEqual(doc.activeElement, button, 'focus returns to Merge');
  assert.deepStrictEqual(posts, []);

  // Cancel closes, no request, focus back on Merge
  host.dispatch('click', { target: button });
  assert.ok(isOpen());
  host.dispatch('click', { target: host.querySelector('[data-merge-cancel]') });
  assert.ok(!isOpen(), 'Cancel closes the dialog');
  assert.strictEqual(doc.activeElement, button);
  assert.deepStrictEqual(posts, []);

  // open again and confirm
  host.dispatch('click', { target: button });
  host.dispatch('click', { target: host.querySelector('[data-merge-confirm]') });
  await new Promise((res) => setImmediate(res));
  assert.deepStrictEqual(posts, [['/api/action/merge', { project: 'p1', slug: 'a-spec', kind: 'feature', confirm: true }]]);
  assert.ok(!isOpen(), 'dialog closed after Confirm');
  assert.strictEqual(button.textContent, 'merging…');
  assert.strictEqual(button.disabled, true, 'button stays disabled until the job ends');
});

// ---- AC-36 page controller (T-21) ----
// Mini DOM for the controller: innerHTML of any element is parsed into elements (tag, attributes, text), so elements are found by
// selector ([data-*], tag, #id), events are dispatched on an element and bubble through the parents to the listeners (delegation),
// and an element removed by a new innerHTML cannot be dispatched to any more. root.innerHTML reads back the string last assigned.
function miniDom() {
  const VOID = new Set(['input', 'br', 'hr', 'img']);
  const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const dom = { active: null, rootSets: 0, root: null };
  const compound = (s) => {
    const c = { tag: null, id: null, classes: [], attrs: [] };
    const re = /^(?:([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w:-]+)(?:=(?:"([^"]*)"|([^\]]*)))?\])/;
    let rest = s;
    while (rest) {
      const m = re.exec(rest);
      if (!m) throw new Error(`stub: unsupported selector ${s}`);
      if (m[1]) c.tag = m[1].toLowerCase(); else if (m[2]) c.id = m[2]; else if (m[3]) c.classes.push(m[3]);
      else c.attrs.push([m[4], m[5] !== undefined ? m[5] : m[6]]);
      rest = rest.slice(m[0].length);
    }
    return c;
  };
  const matchesCompound = (el, c) => (!c.tag || el.tag === c.tag) && (!c.id || el.attrs.id === c.id)
    && c.classes.every((k) => (el.attrs.class || '').split(/\s+/).includes(k))
    && c.attrs.every(([k, v]) => k in el.attrs && (v === undefined || el.attrs[k] === v));
  const parts = (sel) => sel.split(',').map((x) => x.trim().split(/\s+(?![^\[]*\])/).filter((p) => p && p !== '>').map(compound));
  class El {
    constructor(tag, attrs = {}) { this.tag = tag; this.attrs = attrs; this.children = []; this.parent = null; this.listeners = {}; this._text = null; this._html = ''; this.value = ''; }
    get disabled() { return 'disabled' in this.attrs; }
    set disabled(v) { if (v) this.attrs.disabled = ''; else delete this.attrs.disabled; }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    hasAttribute(k) { return k in this.attrs; }
    focus() { dom.active = this; }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    get textContent() { return this._text !== null ? this._text : this.children.map((c) => (c instanceof El ? c.textContent : c.text)).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    get innerHTML() { return this._html; }
    set innerHTML(v) {
      if (this === dom.root) dom.rootSets += 1;
      this._html = String(v); this._text = null; this.children = [];
      const stack = [this];
      const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g;
      let m;
      while ((m = re.exec(this._html))) {
        const top = stack[stack.length - 1];
        if (m[4] !== undefined) { top.children.push({ text: unesc(m[4]) }); continue; }
        const tag = m[2].toLowerCase();
        if (m[1]) {
          const at = stack.map((e) => e.tag).lastIndexOf(tag);
          if (at > 0) {
            const el = stack[at];
            if (tag === 'select') { const sel = el.all('option').find((o) => 'selected' in o.attrs) || el.all('option')[0]; el.value = sel ? sel.attrs.value : ''; }
            stack.length = at;
          }
          continue;
        }
        const attrs = {};
        m[3].replace(/([\w:-]+)(?:="([^"]*)")?/g, (_, k, v) => { attrs[k] = v === undefined ? '' : unesc(v); return ''; });
        const el = new El(tag, attrs); el.parent = top; top.children.push(el);
        if (!VOID.has(tag) && !/\/\s*$/.test(m[3])) stack.push(el);
      }
    }
    all(sel) {
      const alts = parts(sel); const out = [];
      const walk = (el) => { for (const c of el.children) if (c instanceof El) { if (alts.some((chain) => c.chainMatches(chain, this))) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
    chainMatches(chain, scope) {
      if (!matchesCompound(this, chain[chain.length - 1])) return false;
      let el = this.parent; let i = chain.length - 2;
      while (i >= 0 && el && el !== scope.parent) { if (matchesCompound(el, chain[i])) i -= 1; el = el.parent; }
      return i < 0;
    }
    querySelectorAll(sel) { return this.all(sel); }
    querySelector(sel) { return this.all(sel)[0] || null; }
    closest(sel) { const alts = parts(sel); for (let el = this; el; el = el.parent) if (alts.some((chain) => el.chainMatches(chain, { parent: null }))) return el; return null; }
    contains(o) { for (let el = o; el; el = el.parent) if (el === this) return true; return false; }
  }
  const root = new El('main'); dom.root = root;
  dom.El = El;
  dom.connected = (el) => root.contains(el);
  dom.dispatch = (el, type, extra = {}) => {
    if (!dom.connected(el)) throw new Error(`stub: ${type} dispatched to an element that is no longer in the page`);
    const ev = { type, target: el, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
    for (let n = el; n; n = n.parent) { ev.currentTarget = n; for (const fn of n.listeners[type] || []) fn(ev); }
    return ev;
  };
  dom.$ = (sel) => root.querySelector(sel);
  dom.within = (el, sel) => !!(el && el.closest(sel));
  return dom;
}
const tick = async () => { for (let i = 0; i < 5; i += 1) await new Promise((res) => setImmediate(res)); };

test('AC-36 page controller: view state, overview render on events, filter, detail with in-place buttons, answer, approve, merge confirm and job end', async () => {
  const r = page();
  assert.strictEqual(typeof r.startPage, 'function', 'render.js exports startPage');
  const OV = (extra = {}) => ({ ...overviewData(), ...extra });
  const details = {
    'p1/untitled-spec': detailData({ slug: 'untitled-spec', title: '', status: 'running', waitingFor: null, ci: 'none', prNumber: null, prUrl: '', decision: { id: 'Q-3', question: 'Which queue?', recommendation: 'one' }, openQuestions: [] }),
    'p1/a-spec': detailData(),
    'p2/c-spec': detailData({ project: 'p2', projectName: 'Beta', slug: 'c-spec', title: 'C spec', status: 'draft', waitingFor: { kind: 'approve-spec', reason: 'draft awaiting approval' }, ci: 'none', decision: '', openQuestions: [], prNumber: null, prUrl: '' }),
  };
  const session = (postReply = {}) => {
    const dom = miniDom();
    const calls = [];
    const made = [];
    class FakeES {
      constructor(url) { this.url = url; this.l = {}; made.push(this); }
      addEventListener(type, fn) { (this.l[type] = this.l[type] || []).push(fn); }
      fire(type, ev = {}) { for (const fn of this.l[type] || []) fn(ev); }
    }
    const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => (typeof body === 'string' ? JSON.parse(body) : body) });
    const fetchFn = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body === undefined ? undefined : JSON.parse(opts.body) });
      const m = /^\/api\/p\/([^/]+)\/spec\/([^/]+)$/.exec(url);
      if (m && !opts.method) return reply(200, details[`${m[1]}/${m[2]}`]);
      if (postReply[url]) return postReply[url];
      if (url === '/api/action/merge') return reply(202, { job: { id: 'j1', project: 'p1', slug: 'a-spec', kind: 'feature', state: 'running', result: null, error: '' } });
      return reply(200, { ok: true });
    };
    r.startPage({ root: dom.root, fetch: fetchFn, EventSource: FakeES, search: '?token=t' });
    const push = async (data) => { made[0].fire('overview', { data: JSON.stringify(data) }); await tick(); };
    const posts = () => calls.filter((c) => c.method === 'POST');
    return { dom, calls, made, push, posts };
  };
  const click = async (dom, sel) => { const el = dom.$(sel); assert.ok(el, `element ${sel}`); dom.dispatch(el, 'click'); await tick(); return el; };
  const job = (state, error = '') => ({ id: 'j1', project: 'p1', slug: 'a-spec', kind: 'feature', state, result: null, error });

  // ---- full run ----
  const s = session();
  const { dom } = s;
  assert.strictEqual(s.made.length, 1, 'connect opens exactly one EventSource');
  assert.strictEqual(s.made[0].url, r.eventsUrl('t'), 'on the token of the search string');
  const d1 = OV();
  await s.push(d1);
  assert.strictEqual(dom.root.innerHTML, r.renderOverview(d1, undefined), 'overview event renders the overview');

  // filter: GET-only, re-render from the last data, kept on the next event
  const select = dom.$('select');
  assert.ok(select, 'overview has the project filter');
  select.value = 'p2';
  dom.dispatch(select, 'change');
  await tick();
  assert.strictEqual(dom.root.innerHTML, r.renderOverview(d1, 'p2'), 'filter re-renders from the last data');
  assert.ok(dom.root.innerHTML.includes('Beta') && !dom.root.innerHTML.includes('untitled-spec'), 'only the second project');
  const d2 = OV({ registryError: '' });
  await s.push(d2);
  assert.strictEqual(dom.root.innerHTML, r.renderOverview(d2, 'p2'), 'the next event keeps the filter');
  assert.deepStrictEqual(s.calls, [], 'overview and filter send no request');

  // approve-spec row
  await click(dom, '[data-open-slug="c-spec"]');
  assert.deepStrictEqual(s.calls.map((c) => [c.method, c.url]), [['GET', r.detailUrl('p2', 'c-spec')]], 'opening a detail only GETs it');
  assert.ok(dom.root.innerHTML.includes(r.renderDetail(details['p2/c-spec'])), 'detail rendered');
  await click(dom, '[data-action="approve"]');
  assert.deepStrictEqual(s.posts().map((c) => [c.url, c.body]), [['/api/action/approve', { project: 'p2', slug: 'c-spec' }]]);
  await click(dom, '[data-back]');
  assert.strictEqual(dom.root.innerHTML, r.renderOverview(d2, 'p2'), 'Back renders the last data with the kept filter');
  assert.strictEqual(s.posts().length, 1, 'Back sends no POST');

  // decision row: typed answer survives events, submit posts it
  const sel2 = dom.$('select'); sel2.value = 'all'; dom.dispatch(sel2, 'change'); await tick();
  assert.strictEqual(dom.root.innerHTML, r.renderOverview(d2, 'all'));
  await click(dom, '[data-open-slug="untitled-spec"]');
  const area = dom.$('textarea');
  assert.ok(area, 'answer textarea');
  area.value = 'use postgres';
  dom.dispatch(area, 'input');
  area.focus();
  const setsBefore = dom.rootSets;
  await s.push(OV({ jobs: [] }));
  assert.strictEqual(dom.rootSets, setsBefore, 'an overview event does not replace root.innerHTML in the detail');
  assert.strictEqual(dom.$('textarea'), area, 'same textarea element');
  assert.strictEqual(area.value, 'use postgres', 'typed answer stays');
  assert.strictEqual(dom.active, area, 'focus stays');
  assert.ok(dom.root.innerHTML.includes('Back to overview'), 'still in the detail');
  dom.dispatch(dom.$('form'), 'submit');
  await tick();
  assert.deepStrictEqual(s.posts().slice(1).map((c) => [c.url, c.body]), [['/api/action/answer-decision', { project: 'p1', slug: 'untitled-spec', id: 'Q-3', answer: 'use postgres' }]]);
  await click(dom, '[data-back]');

  // merge row: dialog survives an event, confirm posts, job end resets the button
  await click(dom, '[data-open-slug="a-spec"]');
  const mergeBtn = dom.$('[data-action="merge"]');
  await click(dom, '[data-action="merge"]');
  const dialog = dom.$('[role="dialog"]');
  assert.ok(dialog, 'Merge opens the dialog');
  assert.strictEqual(s.posts().length, 2, 'no merge POST before Confirm');
  assert.ok(dom.within(dom.active, '[role="dialog"]'), 'focus is in the dialog');
  const focused = dom.active;
  const setsMid = dom.rootSets;
  await s.push(OV({ jobs: [] }));
  assert.strictEqual(dom.rootSets, setsMid, 'no root re-render');
  assert.strictEqual(dom.$('[role="dialog"]'), dialog, 'the dialog stays open on an overview event');
  assert.strictEqual(dom.active, focused, 'focus inside the dialog stays');
  await click(dom, '[data-merge-confirm]');
  assert.deepStrictEqual(s.posts()[2], { ...s.posts()[2], url: '/api/action/merge', body: { project: 'p1', slug: 'a-spec', kind: 'feature', confirm: true } });
  assert.strictEqual(dom.$('[role="dialog"]'), null, 'Confirm closes the dialog');
  assert.strictEqual(mergeBtn.textContent, 'merging…');
  assert.strictEqual(mergeBtn.disabled, true);
  await s.push(OV({ jobs: [job('running')] }));
  assert.strictEqual(dom.$('[data-action="merge"]'), mergeBtn, 'button updated in place');
  assert.strictEqual(mergeBtn.textContent, 'merging…');
  assert.strictEqual(mergeBtn.disabled, true);
  await s.push(OV({ jobs: [job('done')] }));
  assert.strictEqual(mergeBtn.textContent, r.actionState('merge', 'done', '').label);
  assert.strictEqual(mergeBtn.disabled, false);
  assert.ok(dom.root.innerHTML.includes('Back to overview'), 'the detail stays open');

  // every request carries the token; no job polling; no extra POST
  for (const c of s.calls) assert.strictEqual(c.headers['X-Console-Token'], 't', `${c.method} ${c.url} carries the token`);
  assert.ok(!s.calls.some((c) => /\/api\/job\//.test(c.url)), 'job state comes from the live overview, never from /api/job');
  assert.strictEqual(s.posts().length, 3);

  // ---- merge job ends as error and as timeout ----
  for (const [state, msg] of [['error', 'merge refused: conflicts'], ['timeout', 'merge timed out after 120 s']]) {
    const t = session();
    await t.push(OV());
    await click(t.dom, '[data-open-slug="a-spec"]');
    const btn = t.dom.$('[data-action="merge"]');
    await click(t.dom, '[data-action="merge"]');
    await click(t.dom, '[data-merge-confirm]');
    assert.strictEqual(btn.textContent, 'merging…');
    await t.push(OV({ jobs: [job(state, msg)] }));
    assert.strictEqual(btn.disabled, false, `${state}: enabled again`);
    assert.strictEqual(btn.textContent, r.actionState('merge', 'error', msg).label);
    assert.ok(btn.parent.textContent.includes(msg), `${state}: the error line is next to the button`);
  }

  // ---- an action answer that is not 2xx shows its first error line next to its button ----
  const bad = session({ '/api/action/approve': { ok: false, status: 409, text: async () => 'spec changed: reload\nsecond line\n', json: async () => { throw new Error('not json'); } } });
  await bad.push(OV());
  await click(bad.dom, '[data-open-slug="c-spec"]');
  const ab = bad.dom.$('[data-action="approve"]');
  await click(bad.dom, '[data-action="approve"]');
  assert.ok(ab.parent.textContent.includes('spec changed: reload'), 'first error line next to Approve');
  assert.ok(!ab.parent.textContent.includes('second line'), 'only the first line');
  assert.strictEqual(ab.disabled, false);

  // ---- console.js is a bootstrap, index.html has the mount element ----
  const boot = fs.readFileSync(path.join(CONSOLE_DIR, 'console.js'), 'utf8').replace(/^\s*(['"])use strict\1;?\s*$/m, '').replace(/\/\/.*$/gm, '').trim();
  assert.ok(/^(?:\w+\.)?startPage\(\{\s*root:\s*document\.getElementById\('app'\),\s*fetch,\s*EventSource,\s*search:\s*location\.search\s*\}\);?$/.test(boot), `console.js is one startPage call, got: ${boot}`);
  assert.ok(/id="app"/.test(fs.readFileSync(path.join(CONSOLE_DIR, 'index.html'), 'utf8')), 'index.html has id="app"');
});

test('AC-25 queue list per project in its order with wave and why, buttons on wave-1 specs only (first: down, middle: top up down, last: top up, alone or later waves: none), each named by action, project and slug, and a click posts {project, slug, action} with the token and shows pending until the answer', async () => {
  const r = page();
  const q = (project, slug, wave, why) => ({ slug, title: `Title of ${slug}`, wave, why, project });
  const data = overviewData();
  data.projects[0].queue = [q('p1', 'spec-x', 1, 'ready, no dependency'), q('p1', 'spec-y', 1, 'ready, second'), q('p1', 'spec-z', 1, 'ready, third'), q('p1', 'spec-w', 2, 'depends on spec-x (not started)')];
  data.projects[1].queue = [q('p2', 'solo', 1, 'ready, alone'), q('p2', 'later', 2, 'depends on solo (not started)')];
  const html = r.renderOverview(data, 'all');
  const text = stripTags(html);
  const pos = ['spec-x', 'spec-y', 'spec-z', 'spec-w'].map((s) => text.indexOf(s, text.indexOf('ready, no dependency') - 40));
  assert.ok(pos.every((p) => p >= 0) && pos.every((p, k) => k === 0 || p > pos[k - 1]), 'queue entries in their order');
  for (const why of ['ready, no dependency', 'ready, second', 'ready, third', 'depends on spec-x (not started)', 'ready, alone']) assert.ok(text.includes(why), `why shown: ${why}`);

  const dom = miniDom();
  const calls = [];
  let release;
  const gate = new Promise((res) => { release = res; });
  class FakeES { constructor() { this.l = {}; FakeES.last = this; } addEventListener(t, fn) { (this.l[t] = this.l[t] || []).push(fn); } }
  const fetchFn = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body === undefined ? undefined : JSON.parse(opts.body) });
    if (url === '/api/action/queue') { await gate; return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }; }
    return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
  };
  r.startPage({ root: dom.root, fetch: fetchFn, EventSource: FakeES, search: '?token=t' });
  for (const fn of FakeES.last.l.overview) fn({ data: JSON.stringify(data) });
  await tick();
  const buttons = dom.root.querySelectorAll('button').filter((b) => /\b(top|up|down|bottom)\b/i.test(b.getAttribute('aria-label') || ''));
  const actionOf = (b) => /\b(top|up|down|bottom)\b/i.exec(b.getAttribute('aria-label'))[1].toLowerCase();
  const slugOf = (b) => /spec-[xyzw]|solo|later/.exec(b.getAttribute('aria-label'))[0];
  const by = {};
  for (const b of buttons) (by[slugOf(b)] = by[slugOf(b)] || []).push(actionOf(b));
  for (const k of Object.keys(by)) by[k].sort();
  assert.deepStrictEqual(by, { 'spec-x': ['down'], 'spec-y': ['down', 'top', 'up'], 'spec-z': ['top', 'up'] });
  for (const b of buttons) assert.ok(/Alpha|p1/.test(b.getAttribute('aria-label')), `named by project: ${b.getAttribute('aria-label')}`);

  const down = buttons.find((b) => slugOf(b) === 'spec-y' && actionOf(b) === 'down');
  assert.strictEqual(r.actionState('queue', 'pending', '').disabled, true, 'queue has a pending state');
  dom.dispatch(down, 'click');
  await tick();
  assert.deepStrictEqual(calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body, c.headers['X-Console-Token']]), [['/api/action/queue', { project: 'p1', slug: 'spec-y', action: 'down' }, 't']]);
  assert.strictEqual(down.disabled, true, 'pending until the answer');
  release();
  await tick();
  assert.strictEqual(down.disabled, false, 'enabled again after the answer');
});

test('page tabs: a click shows a tab without a root re-render, an event keeps it, Timing loads /api/timing, and the detail takes what it waits for from its overview row', async () => {
  const r = page();
  const dom = miniDom();
  const calls = [];
  class FakeES { constructor() { this.l = {}; FakeES.last = this; } addEventListener(t, fn) { (this.l[t] = this.l[t] || []).push(fn); } }
  // As bin/tdd-flow answers it: without waitingFor and ci, and with the details of a spec that never ran.
  const { waitingFor, ci, ...fromCli } = detailData({ project: 'p2', projectName: 'Beta', slug: 'c-spec', title: 'C spec', status: 'stalled', details: 'no session found', decision: '', prNumber: null, prUrl: '',
    openQuestions: [{ id: 'Q-5', kind: 'user', question: 'Use `sqlite`?', assumption: 'yes' }] });
  const answers = { '/api/timing': { projects: [{ id: 'p1', name: 'Alpha', timing: { specs: { 'a-spec': { groups: { ci: 180000 } } }, total: { groups: { ci: 180000 } } } }], total: { groups: { ci: 180000 } } }, '/api/p/p2/spec/c-spec': fromCli };
  const fetchFn = async (url) => { calls.push(url); return { ok: url in answers, status: url in answers ? 200 : 404, json: async () => answers[url], text: async () => 'no spec "gone"\n' }; };
  r.startPage({ root: dom.root, fetch: fetchFn, EventSource: FakeES, search: '?token=t' });
  const push = async (data) => { for (const fn of FakeES.last.l.overview) fn({ data: JSON.stringify(data) }); await tick(); };
  const click = async (sel) => { const el = dom.$(sel); assert.ok(el, `element ${sel}`); dom.dispatch(el, 'click'); await tick(); };
  const selected = () => dom.root.querySelectorAll('[role="tab"]').filter((b) => b.getAttribute('aria-selected') === 'true').map((b) => b.getAttribute('data-tab'));
  await push(overviewData());
  assert.deepStrictEqual(selected(), ['waiting'], 'something waits: its tab is first');
  const sets = dom.rootSets;
  await click('[data-tab="queue"]');
  assert.deepStrictEqual([selected(), dom.rootSets], [['queue'], sets]);
  await push(overviewData());
  assert.deepStrictEqual(selected(), ['queue'], 'the tab stays on an event');
  assert.deepStrictEqual(calls, []);
  await click('[data-tab="timing"]');
  assert.deepStrictEqual(calls, ['/api/timing']);
  assert.ok(dom.$('[data-panel="timing"]').textContent.includes('3 min'));
  // detail of a draft: questions readable, not answerable here, Approve from the row, no run line
  await click('[data-open-slug="c-spec"]');
  const text = dom.root.textContent;
  for (const part of ['Use sqlite?', 'If unanswered: yes', '/tdd-flow:resolve-questions c-spec', 'draft awaiting approval']) assert.ok(text.includes(part), `detail shows ${part}`);
  assert.ok(dom.$('[data-action="approve"]') && !dom.$('form') && !text.includes('no session found'));
  // an approved spec loses its button on the next event, the panels stay
  const before = dom.rootSets;
  const next = overviewData();
  Object.assign(next.projects[1].rows[0], { status: 'approved', waitingFor: null });
  await push(next);
  assert.deepStrictEqual([dom.$('[data-action="approve"]'), dom.rootSets], [null, before]);
  // a detail that cannot be read says so
  await click('[data-back]');
  await click('[data-open-slug="a-spec"]');
  assert.ok(dom.root.textContent.includes('no spec "gone"') && dom.$('[data-back]'));
});

test('issue links: every list row and the detail link the issue, a spec without one shows a dash', () => {
  const r = page();
  const data = overviewData();
  const issue = { issueUrl: 'https://github.com/o/r/issues/7', issueNumber: 7 };
  Object.assign(data.waiting[0], issue);
  Object.assign(data.projects[0].rows[0], issue);
  data.projects[0].queue = [{ slug: 'q-one', title: 'One', wave: 1, why: '', ...issue }, { slug: 'q-two', title: 'Two', wave: 1, why: '', issueUrl: '', issueNumber: null }];
  const link = /<a[^>]*href="https:\/\/github\.com\/o\/r\/issues\/7"[^>]*>#7/g;
  assert.strictEqual((r.renderOverview(data, 'all').match(link) || []).length, 3);
  assert.ok(/<td class="c-issue">-<\/td>/.test(rowOf(r.renderOverview(data, 'all'), 'q-two')));
  assert.strictEqual((r.renderDetail(detailData()).match(link) || []).length, 1);
  assert.ok(!/javascript:/.test(r.renderDetail(detailData({ issueUrl: 'javascript:alert(1)' }))), 'only https links');
});

test('AC-7 tab Issues sits between Specs and Queue, loads /api/issues only when opened, shows both groups with counts, links, reasons and empty texts, follows the filter and reloads on an event, escaped', async () => {
  const r = page();
  const dom = miniDom();
  const calls = [];
  class FakeES { constructor() { this.l = {}; FakeES.last = this; } addEventListener(t, fn) { (this.l[t] = this.l[t] || []).push(fn); } }
  const issues = { projects: [
    { id: 'p1', name: 'Alpha', labels: ['later'], issues: [
      { number: 5, title: `Now ${EVIL}`, url: 'https://github.com/o/r/issues/5', labels: [EVIL, 'bug'], group: 'now', waitsOn: [] },
      { number: 6, title: 'Waits', url: 'https://github.com/o/r/issues/6', labels: [], group: 'later', waitsOn: [{ ref: '#5', url: 'https://github.com/o/r/issues/5' }, { ref: 'some-spec', url: '' }] },
    ] },
    { id: 'p2', name: 'Beta', reason: 'origin is not on GitHub' },
  ] };
  const fetchFn = async (url) => { calls.push(url); return { ok: true, status: 200, json: async () => issues, text: async () => '' }; };
  r.startPage({ root: dom.root, fetch: fetchFn, EventSource: FakeES, search: '?token=t' });
  const push = async (data) => { for (const fn of FakeES.last.l.overview) fn({ data: JSON.stringify(data) }); await tick(); };
  await push(overviewData());
  const tabs = dom.root.querySelectorAll('[role="tab"]').map((b) => b.getAttribute('data-tab'));
  const at = tabs.indexOf('issues');
  assert.ok(at > 0 && tabs[at - 1] === 'specs' && tabs[at + 1] === 'queue', `Issues between Specs and Queue: ${tabs}`);
  assert.ok(!calls.includes('/api/issues'), 'not requested before the tab opens');
  dom.dispatch(dom.$('[data-tab="issues"]'), 'click');
  await tick();
  assert.deepStrictEqual(calls.filter((c) => c === '/api/issues').length, 1);
  const panel = dom.$('[data-panel="issues"]');
  const text = panel.textContent;
  for (const part of ['Can be analyzed now', 'Later', 'Now <img src=x onerror=alert(1)>', 'Waits', 'bug', 'origin is not on GitHub', 'Beta', 'some-spec']) assert.ok(text.includes(part), `shows ${part}`);
  assert.ok(/Can be analyzed now[^]*\b1\b[^]*Later[^]*\b1\b/.test(text), 'counts');
  const hrefs = panel.querySelectorAll('a').map((a) => [a.getAttribute('href'), a.textContent]);
  assert.ok(hrefs.some(([h, t]) => h === 'https://github.com/o/r/issues/6' && t.includes('6')), 'number links to GitHub');
  assert.strictEqual(hrefs.filter(([h, t]) => h === 'https://github.com/o/r/issues/5' && t.includes('5')).length, 2, 'row number and dependency link');
  assert.ok(!hrefs.some(([, t]) => t.includes('some-spec')), 'dependency without url is plain text');
  assert.ok(!panel.innerHTML.includes(EVIL) && !dom.root.innerHTML.includes(EVIL), 'titles and labels escaped');
  assert.ok(!dom.root.querySelector('img'), 'no injected element');
  // filter applies
  const select = dom.$('select');
  select.value = 'p2';
  dom.dispatch(select, 'change');
  await tick();
  const filtered = dom.$('[data-panel="issues"]').textContent;
  assert.ok(filtered.includes('origin is not on GitHub') && !filtered.includes('Waits'), 'only the filtered project');
  // empty group text: the readable project with no issues of one group
  select.value = 'all';
  dom.dispatch(select, 'change');
  await tick();
  // a live event reads the issues again while the tab is open
  await push(overviewData());
  assert.strictEqual(calls.filter((c) => c === '/api/issues').length, 2, 'event reloads issues');
  issues.projects[0].issues = [issues.projects[0].issues[1]];
  await push(overviewData());
  assert.ok(/no issues|nothing/i.test(dom.$('[data-panel="issues"]').textContent), 'an empty group has its text');
});

test('AC-7 / EC-10 two overlapping issue reads: an older answer arriving late does not overwrite the newer one', async () => {
  const r = page();
  const dom = miniDom();
  class FakeES { constructor() { this.l = {}; FakeES.last = this; } addEventListener(t, fn) { (this.l[t] = this.l[t] || []).push(fn); } }
  const answer = (title) => ({ projects: [{ id: 'p1', name: 'Alpha', labels: [], issues: [{ number: 5, title, url: 'https://github.com/o/r/issues/5', labels: [], group: 'now', waitsOn: [] }] }] });
  const gates = [];
  const fetchFn = (url) => {
    if (url !== '/api/issues') return Promise.resolve({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
    return new Promise((resolve) => gates.push((data) => resolve({ ok: true, status: 200, json: async () => data, text: async () => '' })));
  };
  r.startPage({ root: dom.root, fetch: fetchFn, EventSource: FakeES, search: '?token=t' });
  const push = async (data) => { for (const fn of FakeES.last.l.overview) fn({ data: JSON.stringify(data) }); await tick(); };
  await push(overviewData());
  dom.dispatch(dom.$('[data-tab="issues"]'), 'click');
  await tick();
  await push(overviewData());
  assert.strictEqual(gates.length, 2, 'two issue reads are in flight');
  gates[1](answer('Newer answer'));
  await tick();
  gates[0](answer('Older answer'));
  await tick();
  const text = dom.$('[data-panel="issues"]').textContent;
  assert.ok(text.includes('Newer answer'), 'newer data is shown');
  assert.ok(!text.includes('Older answer'), 'older data did not overwrite it');
});

// ---- Issues tab: row actions and the label dialog (AC-8, AC-9) ----
// Assumed page contract: a row (<li>) per issue holds icon buttons found by accessible name (aria-label): /later/ (aria-pressed), /copy/, /edit labels/;
// the dialog is [role="dialog"] with a <label> per repository label wrapping a checkbox, a text field labelled "New label", buttons "Save" and "Cancel".
// A change posts {project, number, add, remove} to /api/action/issue-labels.
function issuesFixture({ labels, issues, failWith }) {
  const r = page();
  const dom = miniDom();
  const posts = [];
  const gets = { issues: 0 };
  const state = { failWith };
  const data = { projects: [{ id: 'p1', name: 'Alpha', labels, issues }] };
  class FakeES { constructor() { this.l = {}; FakeES.last = this; } addEventListener(t, fn) { (this.l[t] = this.l[t] || []).push(fn); } }
  const fetchFn = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push({ url, body: JSON.parse(opts.body) });
      if (state.failWith) return { ok: false, status: 409, json: async () => ({}), text: async () => `${state.failWith}\n` };
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    }
    if (url === '/api/issues') gets.issues += 1;
    return { ok: true, status: 200, json: async () => (url === '/api/issues' ? JSON.parse(JSON.stringify(data)) : {}), text: async () => '' };
  };
  r.startPage({ root: dom.root, fetch: fetchFn, EventSource: FakeES, search: '?token=t' });
  const push = async () => { for (const fn of FakeES.last.l.overview) fn({ data: JSON.stringify(overviewData()) }); await tick(); };
  const open = async () => { await push(); dom.dispatch(dom.$('[data-tab="issues"]'), 'click'); await tick(); };
  const row = (n) => dom.root.querySelectorAll('li').find((li) => li.textContent.includes(`#${n}`));
  const button = (n, re) => row(n).querySelectorAll('button').find((b) => re.test(b.getAttribute('aria-label') || ''));
  return { dom, posts, gets, state, data, push, open, row, button };
}
const LATER_BTN = /^(?!.*edit).*later/i;

test('AC-8 row actions: later posts add or remove in the stored spelling and reads again, pressed state follows, a refusal shows in its row, copy writes the analyze command, a double click posts once', async () => {
  const f = issuesFixture({ labels: ['Later', 'bug'], issues: [
    { number: 5, title: 'Plain', url: 'https://github.com/o/r/issues/5', labels: ['bug'], group: 'now', waitsOn: [] },
    { number: 6, title: 'Parked', url: 'https://github.com/o/r/issues/6', labels: ['Later'], group: 'later', waitsOn: [] },
  ] });
  await f.open();
  assert.strictEqual(f.button(5, LATER_BTN).getAttribute('aria-pressed'), 'false');
  assert.strictEqual(f.button(6, LATER_BTN).getAttribute('aria-pressed'), 'true');
  assert.ok(f.button(5, LATER_BTN).getAttribute('title'), 'tooltip');
  // add, double click: one post
  const before = f.gets.issues;
  const b5 = f.button(5, LATER_BTN);
  f.dom.dispatch(b5, 'click');
  f.dom.dispatch(b5, 'click');
  await tick();
  assert.strictEqual(f.posts.length, 1, 'a double click posts once');
  assert.strictEqual(f.posts[0].url, '/api/action/issue-labels');
  assert.deepStrictEqual([f.posts[0].body.project, f.posts[0].body.number, f.posts[0].body.add, f.posts[0].body.remove || []], ['p1', 5, ['later'], []]);
  assert.ok(f.gets.issues > before, 'issues are read again after success');
  // remove uses the stored spelling
  f.dom.dispatch(f.button(6, LATER_BTN), 'click');
  await tick();
  assert.strictEqual(f.posts.length, 2);
  assert.deepStrictEqual([f.posts[1].body.number, f.posts[1].body.add || [], f.posts[1].body.remove], [6, [], ['Later']]);
  // pressed state follows the data read again
  f.data.projects[0].issues[0].labels = ['bug', 'later'];
  f.state.failWith = 'gh said no';
  f.dom.dispatch(f.button(6, LATER_BTN), 'click');
  await tick();
  assert.ok(f.row(6).textContent.includes('gh said no'), 'a refusal shows in its row');
  assert.ok(!f.row(5).textContent.includes('gh said no'), 'not in another row');
  // copy
  const written = [];
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (t) => { written.push(t); } } }, configurable: true, writable: true });
  try {
    const copyBtn = f.button(5, /copy/i);
    f.dom.dispatch(copyBtn, 'click');
    await tick();
    assert.deepStrictEqual(written, ['/tdd-flow:analyze-requirements 5']);
    const shown = (f.button(5, /cop/i) || copyBtn);
    assert.ok(/copied/i.test(`${shown.textContent} ${shown.getAttribute('aria-label')} ${shown.getAttribute('title')}`), 'copy is confirmed on the button');
  } finally {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved); else delete globalThis.navigator;
  }
});

test('AC-9 label dialog: ticks of every repository label, one request with only the differences and the new name, error keeps it open with its input, unchanged save, Escape and Cancel send nothing, focus returns, a live event keeps the ticks', async () => {
  const f = issuesFixture({ labels: ['Later', 'bug', 'wip'], issues: [
    { number: 5, title: 'Plain', url: 'https://github.com/o/r/issues/5', labels: ['bug'], group: 'now', waitsOn: [] },
  ] });
  await f.open();
  const dlg = () => f.dom.$('[role="dialog"]');
  const box = (name) => dlg().querySelectorAll('label').find((l) => l.textContent.trim() === name).querySelector('input');
  const checked = (el) => el.checked === true || el.hasAttribute('checked');
  const tick1 = (name) => { const el = box(name); const on = !checked(el); el.checked = on; if (on) el.setAttribute('checked', ''); else el.removeAttribute('checked'); f.dom.dispatch(el, 'change'); };
  const nameField = () => dlg().querySelectorAll('input').find((i) => /new label/i.test(i.getAttribute('aria-label') || '') || /new label/i.test((i.parent && i.parent.textContent) || ''));
  const press = (text) => f.dom.dispatch(dlg().querySelectorAll('button').find((b) => b.textContent.trim() === text), 'click');
  const opener = () => f.button(5, /edit labels/i);
  const openDialog = async () => { opener().focus(); f.dom.dispatch(opener(), 'click'); await tick(); };

  await openDialog();
  assert.deepStrictEqual(['Later', 'bug', 'wip'].map((n) => checked(box(n))), [false, true, false], 'every label, the issue own ticked');
  press('Save');
  await tick();
  assert.strictEqual(f.posts.length, 0, 'nothing changed: no request');
  // change ticks, type a new name, a live event arrives
  tick1('wip'); tick1('bug');
  const field = nameField();
  field.value = 'Brand New';
  f.dom.dispatch(field, 'input');
  await f.push();
  assert.ok(dlg(), 'dialog survives a live event');
  assert.deepStrictEqual(['bug', 'wip'].map((n) => checked(box(n))), [false, true], 'ticks survive a live event');
  assert.strictEqual(nameField().value, 'Brand New', 'typed name survives');
  // error keeps it open
  f.state.failWith = 'edit failed';
  press('Save');
  await tick();
  assert.strictEqual(f.posts.length, 1);
  assert.ok(dlg() && dlg().textContent.includes('edit failed'), 'error shown in the open dialog');
  assert.deepStrictEqual(['bug', 'wip'].map((n) => checked(box(n))), [false, true], 'ticks kept after an error');
  assert.strictEqual(nameField().value, 'Brand New', 'name kept after an error');
  // success: only differences, closes, reads again, focus back
  f.state.failWith = '';
  const before = f.gets.issues;
  press('Save');
  await tick();
  const body = f.posts[1].body;
  assert.deepStrictEqual([body.project, body.number, [...body.add].sort(), body.remove], ['p1', 5, ['Brand New', 'wip'], ['bug']]);
  assert.ok(!dlg(), 'dialog closed on success');
  assert.ok(f.gets.issues > before, 'issues read again');
  assert.strictEqual(f.dom.active, opener(), 'focus on the opening button');
  // Escape and Cancel: nothing sent, focus back
  await openDialog();
  tick1('wip');
  f.dom.dispatch(dlg(), 'keydown', { key: 'Escape' });
  await tick();
  assert.ok(!dlg(), 'Escape closes');
  assert.strictEqual(f.dom.active, opener(), 'focus back after Escape');
  await openDialog();
  tick1('wip');
  press('Cancel');
  await tick();
  assert.ok(!dlg(), 'Cancel closes');
  assert.strictEqual(f.dom.active, opener(), 'focus back after Cancel');
  assert.strictEqual(f.posts.length, 2, 'Escape and Cancel sent nothing');
});
