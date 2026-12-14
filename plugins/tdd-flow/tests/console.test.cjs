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

const detailData = (over = {}) => ({
  project: 'p1', projectName: 'Alpha', slug: 'a-spec', title: 'A spec', status: 'done', reason: 'run stopped: waiting for merge',
  waitingFor: { kind: 'merge', reason: 'PR #12 green, merge approval' },
  openQuestions: [{ id: 'Q-1', kind: 'decision', text: 'Which database?', assumption: 'sqlite' }],
  resolvedQuestions: [{ id: 'Q-2', answer: 'yes please', date: '14.12.2026' }],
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
  const evilDet = r.renderDetail(detailData({ projectName: EVIL, title: EVIL, openQuestions: [{ id: 'Q-1', kind: 'decision', text: EVIL, assumption: EVIL }], resolvedQuestions: [{ id: 'Q-2', answer: EVIL, date: '' }], findings: [{ heading: EVIL, text: EVIL }] }));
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
