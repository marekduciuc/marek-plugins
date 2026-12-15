'use strict';
// Console helpers: project id, timing aggregation and overview rows (pure functions).
const crypto = require('crypto');

// Stable short id of a project, shared by the CLI and the console.
const projectId = (p) => crypto.createHash('sha256').update(p).digest('hex').slice(0, 12);



const WAITING_GROUPS = new Set(['waiting', 'questions']);

const parseTime = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

const addTo = (groups, key, ms) => {
  groups[key] = (groups[key] || 0) + ms;
};

// Sums the work phases of a run file; the open entry counts up to now and is marked running.
const addPhaseGroups = (run, now, spec) => {
  for (const entry of Array.isArray(run && run.phases) ? run.phases : []) {
    const start = parseTime(entry.start);
    const end = entry.end == null ? now : parseTime(entry.end);
    if (start === null || end === null || end < start) {
      spec.skipped.push(`phase ${entry.phase} ${entry.task || ''}`.trim());
      continue;
    }
    const key = entry.phase === 'RED' || entry.phase === 'GREEN' ? `${entry.phase} ${entry.task}` : entry.phase;
    addTo(spec.groups, key, end - start);
    if (entry.end == null) spec.running.push(key);
  }
};

const validRuns = (analysisFile, spec) => {
  const valid = [];
  for (const run of Array.isArray(analysisFile && analysisFile.runs) ? analysisFile.runs : []) {
    const start = parseTime(run.start);
    const end = parseTime(run.end);
    if (start === null || end === null || end < start) spec.skipped.push(`analysis run ${run.start}`);
    else valid.push({ start, end, phases: run.breakdown && Array.isArray(run.breakdown.phases) ? run.breakdown.phases : [] });
  }
  return valid;
};

const addAnalysisGroups = (analysisFile, now, hasPhases, spec) => {
  const runs = validRuns(analysisFile, spec);
  if (!runs.length) return;
  let analysisMs = 0;
  for (const run of runs) {
    let phaseMs = 0;
    for (const phase of run.phases) {
      const start = Math.max(parseTime(phase.start) ?? run.start, run.start);
      const end = Math.min(parseTime(phase.end) ?? run.start, run.end);
      if (end > start) {
        addTo(spec.groups, `analysis: ${phase.phase}`, end - start);
        phaseMs += end - start;
      }
    }
    analysisMs += Math.max(0, run.end - run.start - phaseMs);
  }
  if (analysisMs > 0) spec.groups.analysis = analysisMs;
  const approvedAt = parseTime(analysisFile.approvedAt);
  const first = Math.min(...runs.map((r) => r.start));
  const last = approvedAt === null ? now : approvedAt;
  const worked = runs.filter((r) => r.start < last).reduce((sum, r) => sum + Math.min(r.end, last) - r.start, 0);
  const questionsMs = Math.max(0, last - first - worked);
  if (questionsMs > 0) spec.groups.questions = questionsMs;
  if (approvedAt === null && !hasPhases && questionsMs > 0) spec.running.push('questions');
};

const bottlenecks = (groups) => {
  const entries = Object.entries(groups).sort((a, b) => b[1] - a[1]);
  const sum = entries.reduce((s, [, ms]) => s + ms, 0);
  return entries.map(([group, ms], i) => ({ group, ms, share: sum ? ms / sum : 0, top: i === 0, waiting: WAITING_GROUPS.has(group) }));
};

const sumGroups = (list) => {
  const groups = {};
  for (const g of list) for (const [key, ms] of Object.entries(g)) addTo(groups, key, ms);
  return { groups, bottlenecks: bottlenecks(groups) };
};

// Milliseconds per phase group for every spec and in total; `now` is epoch ms.
const timing = ({ runs, analysis }, now) => {
  const specs = {};
  for (const slug of new Set([...Object.keys(runs || {}), ...Object.keys(analysis || {})])) {
    const spec = { groups: {}, running: [], skipped: [] };
    const run = (runs || {})[slug];
    addPhaseGroups(run, now, spec);
    addAnalysisGroups((analysis || {})[slug], now, Array.isArray(run && run.phases), spec);
    specs[slug] = spec;
  }
  return { specs, total: sumGroups(Object.values(specs).map((s) => s.groups)) };
};

// Sums the totals of several projects: [{project, timing}].
const timingTotal = (perProject) => sumGroups(perProject.map((p) => p.timing.total.groups));

const KIND_ORDER = ['decision', 'permission', 'question', 'limit', 'merge', 'approve-spec', 'questions', 'merge-spec'];
const kindRank = (row) => (row.waitingFor ? KIND_ORDER.indexOf(row.waitingFor.kind) : KIND_ORDER.length);
const CI_WORDS = new Set(['pass', 'fail', 'pending', 'none']);

const waitingFor = (row) => {
  if (row.decision) return { kind: 'decision', reason: `open decision ${row.decision.id}: ${row.decision.question}` };
  if (row.waiting === 'permission') return { kind: 'permission', reason: `needs permission: ${row.waitingDetail}` };
  if (row.waiting === 'question') return { kind: 'question', reason: row.waitingDetail ? `question: ${row.waitingDetail}` : 'waiting for your answer' };
  if (row.waiting === 'limit') return { kind: 'limit', reason: 'usage limit reached' };
  if (row.status === 'done' && row.prUrl && row.ci === 'pass') return { kind: 'merge', reason: `PR #${row.prNumber} green, merge approval` };
  if (row.status === 'draft') {
    return row.openQuestions === 0
      ? { kind: 'approve-spec', reason: 'draft awaiting approval' }
      : { kind: 'questions', reason: `draft: ${row.openQuestions} open questions` };
  }
  if (row.status === 'spec-pr' && row.ci === 'pass') return { kind: 'merge-spec', reason: `spec PR #${row.prNumber} green` };
  return null;
};

const ciWord = (word) => (CI_WORDS.has(word) ? word : 'unknown');

// Status rows plus draft and spec-pr rows of the pipeline, with ci and waitingFor; waiting rows first.
const overviewRows = (statusRows, pipeline, checks) => {
  const known = new Set(statusRows.map((r) => r.slug));
  const awaiting = ((pipeline && pipeline.awaiting) || []).filter((a) => !known.has(a.slug));
  const rows = [
    ...statusRows.map((r) => ({ ...r, ci: !r.prUrl ? 'none' : pipeline ? ciWord((checks || {})[r.slug]) : 'unknown' })),
    ...awaiting.map((a) => ({
      slug: a.slug, title: a.title, status: a.kind, prNumber: a.prNumber, prUrl: a.prUrl, openQuestions: a.openQuestions,
      issueUrl: a.issueUrl || '', issueNumber: a.issueNumber || null,
      ci: !a.prUrl ? 'none' : ciWord(a.checks),
    })),
  ].map((r) => ({ ...r, waitingFor: waitingFor(r) }));
  return rows.sort((a, b) => kindRank(a) - kindRank(b));
};

// Rows of all projects combined; unavailable projects contribute nothing.
const overviewAll = (projects) => {
  const tagged = projects.map((p) => {
    const rows = p.available
      ? p.rows.map((r) => ({ ...r, project: p.id, projectName: p.name })).sort((a, b) => kindRank(a) - kindRank(b))
      : [];
    const queue = p.available ? p.queue.map((q) => ({ ...q, project: p.id })) : [];
    return { ...p, rows, queue };
  });
  const waiting = tagged.flatMap((p) => p.rows.filter((r) => r.waitingFor))
    .sort((a, b) => kindRank(a) - kindRank(b) || a.projectName.localeCompare(b.projectName) || a.slug.localeCompare(b.slug));
  return { waiting, projects: tagged };
};

module.exports = { projectId, timing, timingTotal, overviewRows, waitingFor, overviewAll };
