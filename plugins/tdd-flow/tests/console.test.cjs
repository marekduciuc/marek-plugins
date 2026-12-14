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
