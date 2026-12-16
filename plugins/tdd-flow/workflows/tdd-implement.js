export const meta = {
  name: 'tdd-implement',
  description: 'Implement an approved tdd-flow spec task by task: failing tests first (test-writer), then code (implementer), per-task review and commits',
  whenToUse: 'After the spec is approved. args: feature slug (optional), or {feature, fromTask, maxTasks, findings, refactors, batchSize}',
  phases: [
    { title: 'Plan', detail: 'load spec and tasks, baseline test run' },
    { title: 'Implement', detail: 'per task: RED test-writer writes all failing tests -> GREEN implementer makes them pass and refactors' },
    { title: 'Review', detail: 'review, fix loop, commit per task' },
  ],
}

// ---------- input ----------
const opt = typeof args === 'string' ? { feature: args } : (args || {})
const A = (type) => 'tdd-flow:' + type
const str = { type: 'string' }
const strs = { type: 'array', items: { type: 'string' } }
const MAX_REVIEW_ROUNDS = 2
// Model policy. Override per run with args {models: {worker, strong, light}}.
const M = Object.assign({ worker: 'sonnet', strong: 'opus', light: 'haiku' }, opt.models || {})
// Agent limits. Override per run with args {maxAgents, maxParallel} (positive integers).
const posInt = (v, d) => (Number.isInteger(v) && v > 0 ? v : d)
const MAX_AGENTS = posInt(opt.maxAgents, 40)
const MAX_PARALLEL = posInt(opt.maxParallel, 2)
// Behaviours per RED/GREEN pair. Bounds agent context and retry cost; batchSize 1 gives one cycle per behaviour.
const BATCH = posInt(opt.batchSize, 5)
const LIMIT = `tdd-flow: agent limit (${MAX_AGENTS}) reached`
let spawned = 0, active = 0, limitHit = false
const waiting = []
// Every agent call goes through run(): at most MAX_PARALLEL at once, started in request order,
// and at most MAX_AGENTS per run. The last slot is reserved for final bookkeeping (final = true).
async function run(prompt, o, final = false) {
  if (spawned >= MAX_AGENTS - (final ? 0 : 1)) { limitHit = true; throw new Error(LIMIT) }
  spawned++
  if (active < MAX_PARALLEL) active++
  else await new Promise(r => waiting.push(r))
  try { return await agent(prompt, o) } finally { if (waiting.length) waiting.shift()(); else active-- }
}

const PLAN = {
  type: 'object',
  required: ['slug', 'approved', 'testAll', 'testSingle', 'baselinePass', 'tasks'],
  properties: {
    slug: str, status: str, approved: { type: 'boolean' },
    testAll: str, testSingle: str, lint: str, typeCheck: str, devServer: str, devUrl: str,
    baselinePass: { type: 'boolean' }, baselineSummary: str, noTestSuite: { type: 'boolean' },
    taskCount: { type: 'integer' }, openIds: strs,
    tasks: { type: 'array', items: { type: 'object', required: ['id', 'title', 'done', 'behaviours'], properties: {
      id: str, title: str, done: { type: 'boolean' }, kind: { type: 'string', enum: ['tdd', 'setup', 'refactor', 'ui'] },
      behaviours: { type: 'array', items: { type: 'object', required: ['ref', 'text'], properties: { ref: str, text: str } } },
      verify: { type: 'array', items: { type: 'object', required: ['ref', 'command'], properties: { ref: str, command: str, manual: { type: 'boolean' } } } },
      // ui tasks: criteria only a browser shows, each with its "Check (browser)" line.
      browserChecks: { type: 'array', items: { type: 'object', required: ['ref', 'text', 'check'], properties: { ref: str, text: str, check: str } } },
    } } },
  },
}
// The UI step of a ui task: build what only a browser shows, then look at it. `skipped` = no browser or server here.
const UI = {
  type: 'object',
  required: ['suitePass', 'filesChanged', 'summary', 'checkResults'],
  properties: {
    suitePass: { type: 'boolean' }, filesChanged: strs, summary: str, failures: str, concerns: str,
    checkResults: { type: 'array', items: { type: 'object', required: ['ref', 'result'], properties: {
      ref: str, result: { type: 'string', enum: ['pass', 'fail', 'skipped'] }, note: str, screenshots: strs,
    } } },
  },
}
const SETUP = {
  type: 'object',
  required: ['suitePass', 'filesChanged', 'summary', 'verifyResults'],
  properties: {
    suitePass: { type: 'boolean' }, filesChanged: strs, summary: str, failures: str, concerns: str, testAll: str, testSingle: str,
    verifyResults: { type: 'array', items: { type: 'object', required: ['command', 'result'], properties: {
      command: str, result: { type: 'string', enum: ['pass', 'fail', 'skipped'] }, note: str,
    } } },
  },
}
const REDS = {
  type: 'object',
  required: ['tests'],
  properties: { tests: { type: 'array', items: { type: 'object', required: ['ref', 'result', 'testFile', 'testName', 'reason'], properties: {
    ref: str, result: { type: 'string', enum: ['FAIL', 'PASS', 'ERROR'] }, testFile: str, testName: str, command: str, reason: str,
    verdict: { type: 'string', enum: ['fixed', 'unchanged'] },
  } } } },
}
const ARBITER = {
  type: 'object',
  required: ['verdicts'],
  properties: { verdicts: { type: 'array', items: { type: 'object', required: ['ref', 'testWrong', 'reason'], properties: {
    ref: str, testWrong: { type: 'boolean' }, reason: str, fix: str,
  } } } },
}
const GREEN = {
  type: 'object',
  required: ['tests', 'suitePass', 'filesChanged', 'summary'],
  properties: {
    tests: { type: 'array', items: { type: 'object', required: ['ref', 'pass'], properties: { ref: str, pass: { type: 'boolean' } } } },
    suitePass: { type: 'boolean' }, filesChanged: strs, summary: str, failures: str, concerns: str,
    testDefects: { type: 'array', items: { type: 'object', required: ['ref', 'reason'], properties: { ref: str, reason: str } } },
    fixturesUpdated: strs,
    obsoleteTests: { type: 'array', items: { type: 'object', required: ['testFile', 'testName', 'ref', 'reason'], properties: { testFile: str, testName: str, ref: str, reason: str } } },
  },
}
const CODE = {
  type: 'object',
  required: ['singlePass', 'suitePass', 'filesChanged', 'summary'],
  properties: { singlePass: { type: 'boolean' }, suitePass: { type: 'boolean' }, filesChanged: strs, summary: str, failures: str, concerns: str },
}
const REVIEW = {
  type: 'object',
  required: ['verdict', 'testsPass', 'findings', 'uncoveredAcs'],
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'CHANGES_REQUESTED'] }, testsPass: { type: 'boolean' }, lintPass: { type: 'boolean' },
    findings: { type: 'array', items: { type: 'object', required: ['severity', 'where', 'issue', 'evidence', 'behavioural'], properties: {
      severity: { type: 'string', enum: ['blocker', 'major', 'minor'] }, where: str, issue: str, evidence: str, fix: str, behavioural: { type: 'boolean' },
      // ui tasks: the finding is about what the browser shows (layout, a state, a token), so no test can pin it.
      visual: { type: 'boolean' },
    } } },
    uncoveredAcs: strs,
  },
}
// Refactor tasks: CHARACTERIZE pins today's behaviour (tests that pass on the old code), REFACTOR changes the code.
const CHAR = {
  type: 'object',
  required: ['applicable', 'tests'],
  properties: {
    applicable: { type: 'boolean' }, reason: str,
    tests: { type: 'array', items: { type: 'object', required: ['testFile', 'testName', 'exercises', 'result', 'new'], properties: {
      testFile: str, testName: str, exercises: str, result: { type: 'string', enum: ['PASS', 'FAIL', 'ERROR'] }, new: { type: 'boolean' },
    } } },
  },
}
const REFAC = {
  type: 'object',
  required: ['applicable', 'suitePass', 'filesChanged', 'summary'],
  properties: {
    applicable: { type: 'boolean' }, reason: str, suitePass: { type: 'boolean' }, filesChanged: strs, summary: str, failures: str,
    testsRemoved: { type: 'array', items: { type: 'object', required: ['file', 'test', 'reason'], properties: { file: str, test: str, reason: str } } },
  },
}
const BRANCH = { type: 'object', required: ['branch'], properties: { branch: str, phaseReset: str } }
const COMMIT = { type: 'object', required: ['committed'], properties: { committed: { type: 'boolean' }, nothingToCommit: { type: 'boolean' }, ticked: { type: 'boolean' }, specStatus: str, specStatusSkipped: str, sha: str, reason: str, unexpected: strs, extraStaged: strs, unstaged: strs, already: { type: 'boolean' } } }
const SUITE = { type: 'object', required: ['ran', 'pass'], properties: { ran: { type: 'boolean' }, pass: { type: 'boolean' }, command: str, cached: { type: 'boolean' }, summary: str, areas: strs, cachedAreas: strs } }
const BLOCK = { type: 'object', required: ['logged'], properties: { logged: { type: 'boolean' }, unticked: { type: 'boolean' }, alreadyCommitted: { type: 'boolean' } } }
// A CLI call that runs the test suite returns `"again": true` every ~8.5 minutes while the suite still runs (a slow
// suite is watched for hangs, not cut by a wall clock); the runner repeats it. 9 calls reach the CLI's 60-minute
// hard cap, after which the run is killed and reported. stallMs exceeds one call, as for ci-watch in deploy.js.
const TEST_RUN = { repeat: 9, stallMs: 2400000 }

// Deterministic steps run in the plugin's CLI (bin/tdd-flow) through the script-runner agent (haiku, Bash only)
// instead of a reasoning agent. Returns {ok, result} or {ok: false, error, fallback}. Identical in every workflow
// (scripts cannot import; tests/cli.test.cjs checks the copies match).
// The relay agent retypes the JSON and can drop array items: the CLI prints `shape` (sizes of the result's arrays),
// cli() recomputes it over the schema's paths, plus an optional o.check(result) -> problem, and on a mismatch has the
// worker model relay the saved output again (`tdd-flow replay`, the command does not run twice). A relay that still
// fails returns `relayFailed: true`: the command may have run, so the caller must not treat it as a CLI error.
// `shapeHash` is a token of `shape` the agent cannot recompute: a relay that cut an array and `shape` with it fails.
// The first call of a run carries `_run`: the CLI refuses it (`repeatBlocked`) while the same args failed before on an
// unchanged tree and plugin, and cli() throws that refusal. recordFailure(e) records a thrown error for that check.
const cliSchema = (schema) => ({ type: 'object', required: ['ok', 'shape', 'shapeHash'], properties: {
  ok: { type: 'boolean' }, shape: str, shapeHash: str, error: str, fallback: { type: 'boolean' }, again: { type: 'boolean' }, repeatBlocked: { type: 'boolean' }, result: schema } })
function hashOf(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return (h >>> 0).toString(36)
}
function shapeOf(v, p = '', out = []) {
  if (Array.isArray(v)) {
    if (v.length) out.push(`${p}=${v.length}`)
    v.forEach((x, i) => shapeOf(x, p ? `${p}.${i}` : `${i}`, out))
  } else if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) shapeOf(v[k], p ? `${p}.${k}` : k, out)
  }
  return out
}
const inSchema = (schema, p) => !!p.split('.').reduce((s, seg) => s && (/^\d+$/.test(seg) ? s.items : s.properties && s.properties[seg]), schema)
function relayProblem(r, schema, check) {
  if (typeof r.shape !== 'string') return 'no shape in the relayed output'
  if (r.shapeHash !== hashOf(r.shape)) return 'the relayed shape is not the one the CLI printed (shapeHash differs)'
  if (r.ok && (!r.result || typeof r.result !== 'object')) return 'no result in the relayed output'
  const pick = (entries) => entries.filter(e => inSchema(schema, e.slice(0, e.lastIndexOf('='))))
  const want = pick(r.shape.split(' ').filter(Boolean)), got = pick(shapeOf(r.result || {}))
  const missing = want.filter(e => !got.includes(e)), extra = got.filter(e => !want.includes(e))
  if (missing.length || extra.length) return `array sizes differ (CLI: ${missing.join(' ') || '-'}; relayed: ${extra.join(' ') || '-'})`
  return r.ok && r.result && check ? check(r.result) : ''
}
// Two runs in one checkout must not share saved outputs (five analyses at once all wrote context-1 and replayed each
// other's): the id carries a token of this run's args. A script cannot use Math.random() or the clock (a resumed run
// has to repeat its prompts), so the token is a hash; two runs with the same args still share, and do the same work.
const relayRun = (() => {
  const s = JSON.stringify(typeof args === 'undefined' ? null : args) || ''
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0).toString(36)
})()
let relays = 0
const runArgs = () => (typeof args === 'undefined' ? null : args)
async function recordFailure(e) {
  if (e && e.repeatBlocked) return
  try {
    await cli('run-failed', { workflow: typeof meta === 'undefined' ? 'workflow' : meta.name, args: runArgs(), error: String((e && e.message) || e) },
      { type: 'object', properties: { recorded: str } }, { label: 'record failure', final: true })
  } catch { /* the error itself is what the caller sees */ }
}
async function cli(cmd, input, schema, o = {}) {
  const id = `${cmd}-${relayRun}-${++relays}`, label = o.label || cmd
  const relay = (command, stdin, model, lbl) => run(
    `Run with the Bash tool (timeout 600000):\n\ntdd-flow ${command} <<'TDD_FLOW_JSON'\n${JSON.stringify(stdin)}\nTDD_FLOW_JSON\n\n` +
    (o.repeat && command === cmd ? `While the printed JSON has "again": true, run the identical command again (at most ${o.repeat} runs).\n` : '') +
    'Return the printed JSON object as your structured output, every field and array item exactly as printed.',
    { agentType: A('script-runner'), model, effort: 'low', schema: cliSchema(schema), label: lbl, phase: o.phase, ...(o.stallMs ? { stallMs: o.stallMs } : {}) },
    o.final)
  const first = relays === 1 && cmd !== 'run-failed'
  const runInfo = first ? { _run: { workflow: typeof meta === 'undefined' ? 'workflow' : meta.name, args: runArgs() } } : {}
  let r = await relay(cmd, { ...input, _relay: id, ...runInfo }, o.model || M.light, label)
  if (!r) return { ok: false, relayFailed: true, error: 'script-runner agent failed' }
  if (r.repeatBlocked) { const e = new Error(r.error || 'tdd-flow: this run failed before unchanged'); e.repeatBlocked = true; throw e }
  let problem = relayProblem(r, schema, o.check)
  if (problem) {
    log(`${label}: ${problem} - relaying the saved output again on ${M.worker}`)
    r = await relay('replay', { id }, M.worker, `${label} (relay retry)`)
    problem = r ? relayProblem(r, schema, o.check) : 'script-runner agent failed'
    if (problem) return { ok: false, relayFailed: true, error: `the output of tdd-flow ${cmd} was not relayed completely: ${problem}` }
  }
  return r
}

// Everything below runs inside this try: a run that throws is recorded, so the same run is not started again unchanged.
try {

// ---------- Plan ----------
phase('Plan')
// The CLI parses spec.md/tasks.md and runs the baseline. For a spec it cannot parse it reports fallback, and the
// planning agent does the same work.
// The relay must hand over every task: a dropped task would look done (and could mark the spec implemented).
// cli() checks the array sizes; this also checks the task count and which tasks are open.
const planProblem = (p) => {
  if (!Number.isInteger(p.taskCount) || !Array.isArray(p.openIds)) return 'no taskCount/openIds in the plan'
  if (p.tasks.length !== p.taskCount) return `${p.tasks.length} of ${p.taskCount} tasks relayed`
  const open = p.tasks.filter(t => !t.done).map(t => t.id).join(',')
  return open === p.openIds.join(',') ? '' : `open tasks relayed as [${open}], the CLI found [${p.openIds.join(',')}]`
}
const refactors = opt.refactors || []
if (refactors.length && opt.findings && opt.findings.length) throw new Error('tdd-flow: pass either findings or refactors, not both.')
const planned = await cli('plan', { feature: opt.feature || null, maxTasks: opt.maxTasks || null, fromTask: opt.fromTask || null, refactors: refactors.length || null }, PLAN, { label: 'plan', check: planProblem, ...TEST_RUN })
if (!planned.ok && !planned.fallback) throw new Error(`tdd-flow: planning failed. ${planned.error}`)
if (!planned.ok) log(`plan: ${planned.error} - using the planning agent`)
const plan = planned.ok ? planned.result : await run(
  'Prepare a tdd-flow implementation run.\n' +
  `1. Feature slug: ${opt.feature ? '"' + opt.feature + '"' : 'read "feature" from .tdd-flow/state.json'}. Read .tdd-flow/features/<slug>/spec.md and tasks.md, and .tdd-flow/stack.md (if stack.md is missing, detect the test commands yourself and write it).\n` +
  '2. status = the word after "Status:" in spec.md. approved = true if it is "approved" or "implemented" (an implemented spec gets fix and refactor rounds), else false.\n' +
  '3. Run the full test suite once as a baseline; report pass/fail and a short summary. If the repo has no test framework or no tests yet (stack.md says "none", or no test command exists), do not run anything: set noTestSuite = true, baselinePass = true and testAll/testSingle = "none".\n' +
  '4. For every task in tasks.md return id, title, done (checkbox ticked) and its behaviours: one entry per acceptance criterion or edge case mapped to the task, in implementation order (simplest happy path first). ref = AC/EC id, text = the full Given/When/Then or edge-case text.\n' +
  '   kind = "setup" if the task line ends with "[setup]" (or its Kind in the spec task table is setup), "refactor" for "[refactor]" (or Kind refactor), "ui" for "[ui]" (or Kind ui), otherwise "tdd". For a ui task, a criterion with a "Check (browser):" line is not a behaviour: return it in browserChecks with ref, text (its Given/When/Then) and check (the text of that line). ' +
  'For setup tasks also return verify: one entry per "Verify:" line of the task\'s criteria in spec.md, with ref = AC id and command = the exact command; for a "Verify (manual):" line set manual = true and command = the check text.\n' +
  'Do not modify source or test files. Do not run git commands that change anything.',
  { schema: PLAN, model: M.worker, label: 'plan (agent)', effort: 'low' })
if (!plan) throw new Error('tdd-flow: planning failed.')
// As the CLI plan does: an implemented spec still takes findings and refactors, whatever the planning agent answered.
if (!plan.approved && plan.status !== 'implemented' && !opt.force) throw new Error(`tdd-flow: spec for ${plan.slug} is not approved. Review it and set "Status: approved" in spec.md (or pass {force: true}).`)
// Test commands can be "none"/"unknown" in a repo being bootstrapped; a setup task may add them later.
const none = (v) => !v || /^(none|unknown|n\/a)\b/i.test(String(v).trim())
let hasTests = !plan.noTestSuite && !none(plan.testAll)
const tests = { all: plan.testAll, single: plan.testSingle }
if (!plan.baselinePass && hasTests && !opt.allowRedBaseline) throw new Error(`tdd-flow: baseline test suite is failing - fix it first or pass {allowRedBaseline: true}. ${plan.baselineSummary || ''}`)
const branched = await cli('branch', { slug: plan.slug }, BRANCH, { label: 'branch' })
if (!branched.ok) throw new Error(`tdd-flow: creating the feature branch failed. ${branched.error}`)
const br = branched.result
if (br.phaseReset) log(`state.json said phase ${br.phaseReset} from an earlier run that stopped mid-cycle - reset to IDLE`)

const dir = `.tdd-flow/features/${plan.slug}`
const ctxFor = () => `Feature: ${plan.slug}. Spec: ${dir}/spec.md. ` +
  (hasTests ? `Test all: \`${tests.all}\`. Single test: \`${tests.single}\`. Run tests as \`tdd-flow test -- '<command>'\` (prints only the exit code and the failure tail). Run "the suite" as plain \`tdd-flow test\`, with no command: it runs only the test areas this branch changes (\`test area\` lines in stack.md, else the full suite), and its PASS is reused by the review and the commit; typing the command out runs it again.` : 'No test suite yet.') +
  (plan.lint ? ` Lint: \`${plan.lint}\`.` : '') +
  (plan.typeCheck ? ` Type check: \`${plan.typeCheck}\`.` : '')
let ctx = ctxFor()

const allOpen = plan.tasks.filter(t => !t.done)
let tasks = allOpen.slice()
if (opt.fromTask) { const i = tasks.findIndex(t => t.id === opt.fromTask); if (i > 0) tasks = tasks.slice(i) }
// Synthetic tasks are not in tasks.md and are never ticked: FIX (review findings) and R-n (refactor proposals).
if (opt.findings && opt.findings.length) {
  tasks.unshift({ id: 'FIX', title: 'Address review findings', done: false, synthetic: true,
    behaviours: opt.findings.map((f, i) => ({ ref: `F-${i + 1}`, text: typeof f === 'string' ? f : JSON.stringify(f) })) })
}
// A refactors run does only the proposals (e.g. the PR simplification of implement-spec), not open spec tasks.
if (refactors.length) {
  tasks = refactors.map((r, i) => {
    const text = typeof r === 'string' ? r : JSON.stringify(r)
    return { id: `R-${i + 1}`, title: text.split(/\. Proposal:| - /)[0].slice(0, 70), done: false, synthetic: true, kind: 'refactor',
      behaviours: [{ ref: `R-${i + 1}`, text }] }
  })
}
if (opt.maxTasks && tasks.length > opt.maxTasks) { log(`Limiting this run to ${opt.maxTasks} of ${tasks.length} open tasks`); tasks = tasks.slice(0, opt.maxTasks) }
// A task this run implements must come with its criteria; with none, the cycle would do nothing and tick it.
const empty = tasks.filter(t => !t.synthetic && !(t.behaviours && t.behaviours.length) && !(t.kind === 'ui' && t.browserChecks && t.browserChecks.length))
if (empty.length) throw new Error(`tdd-flow: the plan has no criteria for ${empty.map(t => t.id).join(', ')}. Rerun; if it repeats, check the AC/EC ids of these tasks in tasks.md and spec.md.`)
if (!tasks.length) {
  // Every task is ticked but the spec was never marked (e.g. finished before the status existed): mark it now.
  let specStatus = plan.status || null
  if (plan.status === 'approved' && !allOpen.length) {
    const marked = await cli('commit', { message: `chore(${plan.slug}): mark spec implemented`, files: [`${dir}/spec.md`],
      specStatus: { file: `${dir}/spec.md`, value: 'implemented' } }, COMMIT, { label: 'mark implemented', phase: 'Review' })
    if (marked.ok && marked.result.specStatus === 'implemented') specStatus = 'implemented'
    else log(`spec status not set to implemented - ${marked.ok ? marked.result.specStatusSkipped || marked.result.reason || 'nothing committed' : marked.error}`)
  }
  return { status: 'nothing_to_do', slug: plan.slug, branch: br.branch, specStatus, next: 'All tasks are ticked. Run /tdd-flow:document.' }
}
log(`${tasks.length} task(s) to implement on ${br.branch}`)

// ---------- helpers ----------
// commitMessage: with untick, the CLI keeps the tick when HEAD already is that commit (its result was lost in the relay).
async function blocked(task, step, details, untick = false, next = '', commitMessage = '') {
  const rec = await cli('block', { dir, task: task.id, step, details, untick, commitMessage }, BLOCK, { label: 'record-block', phase: 'Review', final: true })
  if (!rec.ok) log(`record-block failed: ${rec.error}`)
  return { status: 'blocked', slug: plan.slug, task: task.id, step, details,
    escalationsToStrongModel: escalations, unverified: [...unverified.values()],
    next: next || 'The step failed on both models. Show the user the details. After the issue is resolved, rerun /tdd-flow:tdd-implement (it resumes from tasks.md).' }
}

// Escalation ladder: worker model, worker model with feedback, then strong model with feedback.
// Only steps that fail twice reach the strong model. `attempts` holds every result, because an attempt that
// did not succeed may still have changed files that belong to the task.
let escalations = 0
// `stop(r)`: a result that ends the ladder early without success (a further attempt would not help).
async function escalate(name, run, ok, feedback, stop = null) {
  const ladder = [
    { model: M.worker, suffix: '' },
    { model: M.worker, suffix: ' retry' },
    { model: M.strong, suffix: ' ESCALATED' },
  ]
  let last = null
  const attempts = []
  for (let i = 0; i < ladder.length; i++) {
    const step = ladder[i]
    if (i === 2) { escalations++; log(`${name}: failed twice on ${M.worker} - escalating to ${M.strong}`) }
    const extra = i === 0 ? '' : (last ? '\n\nA previous attempt did not succeed:\n' + feedback(last) : '\n\nA previous attempt crashed; start fresh.')
    const r = await run(step.model, extra, name + step.suffix)
    if (r) attempts.push(r)
    if (r && ok(r)) return { ok: true, result: r, attempts, escalated: i === 2 }
    if (r && stop && stop(r)) return { ok: false, result: r, attempts, stopped: true }
    if (r) last = r
  }
  return { ok: false, result: last, attempts }
}
const changedFiles = (attempts) => attempts.flatMap(a => a.filesChanged || [])
// Agents may label a behaviour differently ("AC-8b" for "AC-8b (schema part)"): refs match by their id.
const refKey = (ref) => String(ref || '').trim().split(/[\s(:]/)[0]
const sameRef = (a, b) => refKey(a) === refKey(b)

// RED then GREEN for a list of behaviours, in batches of BATCH. A separate test-writer writes every failing test of
// the batch before the implementer changes production code. `structural` review findings go into the last GREEN call.
// Returns {ok:true, files, greenRan, structuralDone, testFixes} | {ok:false, step, details}
async function tddStep(task, items, structural = []) {
  const files = [], testFixes = []
  let greenRan = false, structuralDone = false
  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH)
    const refs = batch.map(b => b.ref)
    const reportFor = (r, ref) => r.tests.find(t => sameRef(t.ref, ref))
    const isLastBatch = i + BATCH >= items.length
    const tag = `${task.id} ${refs.length > 1 ? refs[0] + '..' + refs[refs.length - 1] : refs[0]}`

    // RED succeeds only if every requested ref is reported and none errored.
    const redProblems = (r) => [
      ...refs.filter(ref => !reportFor(r, ref)).map(ref => `${ref}: no test reported`),
      ...refs.map(ref => reportFor(r, ref)).filter(t => t && t.result === 'ERROR').map(t => `${t.ref}: ${t.reason}`),
    ]
    const red = await escalate(`${tag} RED`,
      (model, extra, label) => run(
        `RED step. ${ctx}\nTask ${task.id}: ${task.title}\nBehaviours, in order:\n${batch.map(b => `- ${b.ref}: ${b.text}`).join('\n')}\n` +
        'Write ONE failing test per behaviour, run each, and confirm each fails for the expected reason. Report one entry per behaviour with its ref.' + extra,
        { agentType: A('test-writer'), model, schema: REDS, label, phase: 'Implement' }),
      r => !redProblems(r).length,
      r => `These behaviours are not done:\n${redProblems(r).join('\n')}\nThe tests for the other behaviours are already on disk and correct: do not rewrite or duplicate them. ` +
        'Fix or write only the tests listed here so each fails on the behaviour itself, then report every behaviour of the batch again.')
    red.attempts.forEach(a => a.tests.forEach(t => t.testFile && files.push(t.testFile)))
    if (!red.ok) return { ok: false, step: `RED ${refs.join(', ')}`, details: red.result ? redProblems(red.result).join('\n') : 'agent failed' }
    // Each report carries the plan's ref from here on, whatever exact label the test-writer used.
    const reported = refs.map(ref => ({ ...reportFor(red.result, ref), ref }))
    reported.filter(t => t.result === 'PASS').forEach(t => log(`${task.id} ${t.ref}: test passed immediately - behaviour already exists`))
    if (!reported.some(t => t.result === 'FAIL')) continue

    // GREEN succeeds only if every listed test is reported passing and the full suite is green.
    const withStructural = isLastBatch && structural.length > 0
    let failing = reported.filter(t => t.result === 'FAIL')
    const greenProblems = (r) => [
      ...failing.filter(t => !r.tests.some(x => sameRef(x.ref, t.ref) && x.pass)).map(t => `${t.ref}: ${t.testFile} :: ${t.testName} is not passing`),
      ...(r.suitePass ? [] : ['the full suite is failing']),
    ]
    // The implementer reports a test it believes is wrong instead of editing it or bending production code to it.
    const defectsIn = (r) => (r.testDefects || []).filter(d => failing.some(t => sameRef(t.ref, d.ref)))
    // An obsolete test: an existing test outside the batch that a criterion of the spec made wrong. It is handed over
    // only with a criterion id (AC-n / EC-n); one round per batch, so after it every report is only reported.
    const hasCriterion = (ref) => /^(AC|EC)-\d+/.test(refKey(ref))
    const obsoleteIn = (r) => (r.obsoleteTests || []).filter(o => hasCriterion(o.ref))
    let roundSpent = false
    const unhandledIn = (r) => [
      ...(r.obsoleteTests || []).filter(o => roundSpent || !hasCriterion(o.ref))
        .map(o => `${o.ref}: obsolete test ${o.testFile} :: ${o.testName} - ${o.reason}`),
      ...(r.testDefects || []).filter(d => !failing.some(t => sameRef(t.ref, d.ref)))
        .map(d => `${d.ref}: reported as a wrong test outside the batch - ${d.reason}`),
    ]
    const greenRun = (verdicts, stop) => escalate(`${tag} GREEN${verdicts ? ' (after test fix)' : ''}`,
      (model, extra, label) => run(
        `GREEN step. ${ctx}\nTask ${task.id}: ${task.title}\nFailing tests, in order:\n` +
        failing.map(t => `- ${t.ref}: ${t.testFile} :: ${t.testName}\n  Failure: ${t.reason}\n  Behaviour: ${batch.find(b => sameRef(b.ref, t.ref)).text}`).join('\n') + '\n' +
        'Make them pass one at a time, in this order, with minimal code, running each single test as you go. Then refactor the code changed in this step and run the suite (\`tdd-flow test\`).\n' +
        (withStructural ? `Also address these non-behavioural review findings without changing behaviour:\n${JSON.stringify(structural, null, 1)}\n` : '') +
        (verdicts ? `The test-writer has reviewed the tests you reported as wrong; the tests on disk are now authoritative:\n${verdicts}\n`
          : 'If an existing test outside this batch fails because a criterion of the spec changed what it asserts, do not edit it: report it in obsoleteTests with testFile, testName, the criterion id (AC-n or EC-n) and the reason; the test-writer judges it.\n' +
            'If a test itself is wrong (it contradicts the behaviour, a test helper is broken, it reads the wrong field), do not edit it and do not bend production code to it: report it in testDefects with its ref and the reason (file:line, what is wrong, what the behaviour says), and stop.\n') +
        'If this change touches the schema or a migration, update the fixtures, seed data and schema assertions of other tests it breaks in this same step (never what they assert about behaviour) and list each in fixturesUpdated.\n' +
        `Append one entry per behaviour (RED + GREEN lines) and one REFACTOR line for ${task.id} to ${dir}/tdd-log.md. Report each test by ref.` + extra,
        { agentType: A('implementer'), model, schema: GREEN, label, phase: 'Implement' }),
      r => !greenProblems(r).length,
      r => `Not done yet:\n${greenProblems(r).join('\n')}\n${unhandledIn(r).map(l => l + '\n').join('')}${r.failures || r.summary}\nThe work already done is on disk: inspect the current code first. Fix production code, never the tests (except fixtures a schema or migration change breaks, listed in fixturesUpdated).`,
      stop)
    const logFixtures = (g) => {
      const fixtures = g.attempts.flatMap(a => a.fixturesUpdated || [])
      if (fixtures.length) log(`${tag}: fixtures updated for a schema change - ${fixtures.join('; ')}`)
      g.attempts.forEach(a => unhandledIn(a).forEach(l => log(`${tag}: implementer report not handed over - ${l}`)))
    }
    let green = await greenRun('', r => defectsIn(r).length > 0 || obsoleteIn(r).length > 0)
    files.push(...changedFiles(green.attempts))
    logFixtures(green)
    if (green.stopped) {
      // One test-fix round per batch: the test-writer fixes the named tests or confirms them. A test it leaves
      // unchanged goes to an arbiter (strong model, read-only); a test the arbiter finds wrong is fixed on the strong
      // model. GREEN then runs again with every verdict.
      // Handed over: wrong tests of the batch and obsolete tests (outside the batch) in one TEST FIX step.
      const defects = [
        ...defectsIn(green.result).map(d => ({ ...d, test: failing.find(t => sameRef(t.ref, d.ref)) })),
        ...obsoleteIn(green.result).map(o => ({ ref: o.ref, reason: o.reason, obsolete: true, test: { ref: o.ref, testFile: o.testFile, testName: o.testName } })),
      ]
      roundSpent = true
      log(`${tag}: implementer reports ${defects.length} wrong or obsolete test(s) - ${defects.map(d => d.test.ref).join(', ')} back to the test-writer`)
      const behaviourOf = (ref) => { const b = batch.find(x => sameRef(x.ref, ref)); return b ? b.text : `see ${refKey(ref)} in spec.md` }
      // The report of a handed-over test: same ref, the same test file first (an obsolete test may share a ref with the batch).
      const reportOf = (r, d) => r && (r.tests.find(t => sameRef(t.ref, d.test.ref) && t.testFile === d.test.testFile) || r.tests.find(t => sameRef(t.ref, d.test.ref)))
      const fixProblems = (items, mustFix) => (r) => [
        ...items.filter(d => !reportOf(r, d)).map(d => `${d.test.ref}: no test reported`),
        ...items.map(d => reportOf(r, d)).filter(t => t && t.result === 'ERROR').map(t => `${t.ref}: ${t.reason}`),
        ...(mustFix ? items.map(d => reportOf(r, d)).filter(t => t && t.verdict !== 'fixed').map(t => `${t.ref}: the test was not fixed`) : []),
      ]
      const fixPrompt = (items, intro, rules) => `TEST FIX step. ${ctx}\nTask ${task.id}: ${task.title}\n${intro} Production code for them is already (partly) written; do not touch it.\n` +
        items.map(d => `- ${d.test.ref}: ${d.test.testFile} :: ${d.test.testName}\n  ${d.note}\n  Behaviour: ${behaviourOf(d.test.ref)}`).join('\n') + '\n' + rules +
        ' Never weaken what the test asserts about the behaviour. Run each test and report it (PASS or FAIL; ERROR only if it cannot run), with verdict "fixed" or "unchanged" and the reason. ' +
        `Append a "TEST FIX" entry per test to ${dir}/tdd-log.md: the reported defect, your verdict and the change.`
      const obsoleteRules = defects.some(d => d.obsolete)
        ? '\nA test marked obsolete is an existing test outside the batch that the implementer says a criterion of the spec made wrong: read the criterion in `spec.md`; change only the assertions it contradicts; remove a test only when the criterion removes the behaviour it covers; otherwise keep it (verdict "unchanged").'
        : ''
      const firstProblems = fixProblems(defects, false)
      const fix = await escalate(`${tag} TEST FIX`,
        (model, extra, label) => run(
          fixPrompt(defects.map(d => ({ ...d, note: `${d.obsolete ? 'Reported as obsolete' : 'Reported defect'}: ${d.reason}` })), 'The implementer reports these tests as wrong or obsolete.',
            'For each test, check the report against the behaviour and the code base. If the test (or a test helper it uses) is wrong, fix only that test code; if it is right, leave it unchanged.' + obsoleteRules) + extra,
          { agentType: A('test-writer'), model, schema: REDS, label, phase: 'Implement' }),
        r => !firstProblems(r).length,
        r => `Not done:\n${firstProblems(r).join('\n')}`)
      fix.attempts.forEach(a => a.tests.forEach(t => t.testFile && files.push(t.testFile)))
      const fixRefs = defects.map(d => d.test.ref)
      if (!fix.ok) return { ok: false, step: `TEST FIX ${fixRefs.join(', ')}`, details: fix.result ? firstProblems(fix.result).join('\n') : 'agent failed' }
      const reports = new Map(defects.map(d => [d, reportOf(fix.result, d)]))
      const verdicts = new Map(defects.map(d => [d, `${reports.get(d).verdict || 'reviewed'}: ${reports.get(d).reason}`]))

      // Disputed: the implementer says the test is wrong, the test-writer says it is right.
      const disputed = defects.filter(d => reports.get(d).verdict === 'unchanged')
      if (disputed.length) {
        log(`${tag}: test-writer kept ${disputed.map(d => d.test.ref).join(', ')} - asking an arbiter on ${M.strong}`)
        const arb = await run(
          `Arbitrate disputed tests. ${ctx}\nTask ${task.id}: ${task.title}\nThe implementer says these tests are wrong; the test-writer says they are right. ` +
          'The behaviour text (and the spec) is the authority, not the partly written production code. Read the test, its helpers and the code base conventions (response formats, fixtures); run the test if it helps. Do not edit files.\n' +
          disputed.map(d => `- ${d.test.ref}: ${reports.get(d).testFile || d.test.testFile} :: ${reports.get(d).testName || d.test.testName}\n  Implementer: ${d.reason}\n  Test-writer: ${reports.get(d).reason}\n  Behaviour: ${behaviourOf(d.test.ref)}`).join('\n') + '\n' +
          'For each ref: testWrong = true only if the test contradicts the behaviour or is broken (helper, fixture, wrong field). Give the reason; if testWrong, `fix` says exactly what to change in the test, without weakening what it asserts about the behaviour.',
          { agentType: A('code-reviewer'), model: M.strong, schema: ARBITER, label: `${tag} test arbiter`, phase: 'Implement' })
        const ruling = (d) => arb && arb.verdicts.find(v => sameRef(v.ref, d.test.ref))
        // A ref the arbiter left out keeps the test-writer's verdict.
        disputed.filter(d => ruling(d) && !ruling(d).testWrong)
          .forEach(d => verdicts.set(d, `confirmed by an independent review: ${ruling(d).reason}. Make production code satisfy this test.`))
        const wrong = disputed.filter(d => ruling(d) && ruling(d).testWrong)
        if (wrong.length) {
          const wrongRefs = wrong.map(d => d.test.ref), mustFix = fixProblems(wrong, true)
          const refix = await run(
            fixPrompt(wrong.map(d => ({ ...d, test: { ...d.test, ...reports.get(d), ref: d.test.ref }, note: `An independent review found this test wrong: ${ruling(d).reason}\n  Change: ${ruling(d).fix || 'see the reason'}` })),
              'An independent review found these tests wrong.', 'Fix each test (or the test helper it uses) as described.'),
            { agentType: A('test-writer'), model: M.strong, schema: REDS, label: `${tag} TEST FIX (arbiter)`, phase: 'Implement' })
          if (refix) refix.tests.forEach(t => t.testFile && files.push(t.testFile))
          if (!refix || mustFix(refix).length) return { ok: false, step: `TEST FIX ${wrongRefs.join(', ')}`,
            details: `An independent review found the test(s) wrong, but they were not fixed:\n${refix ? mustFix(refix).join('\n') : 'agent failed'}\n` + wrong.map(d => `${d.test.ref}: ${ruling(d).reason}`).join('\n') }
          wrong.forEach(d => { reports.set(d, reportOf(refix, d)); verdicts.set(d, `fixed after an independent review: ${reportOf(refix, d).reason}`) })
        }
      }
      // The rewritten tests replace the old entries (names may have changed); a fixed test may already pass.
      failing = failing.map(t => { const d = defects.find(x => !x.obsolete && x.test === t); const n = d && reports.get(d); return n ? { ...t, ...n, ref: t.ref } : t })
      defects.filter(d => reports.get(d).verdict !== 'unchanged')
        .forEach(d => { const n = reports.get(d); testFixes.push(`${d.test.ref}: ${d.test.testFile} :: ${d.test.testName} (reported: ${d.reason}) - now ${n.testFile} :: ${n.testName}: ${n.reason}`) })
      green = await greenRun(defects.map(d => `- ${d.test.ref}: ${verdicts.get(d)}`).join('\n'))
      files.push(...changedFiles(green.attempts))
      logFixtures(green)
    }
    if (!green.ok) return { ok: false, step: `GREEN ${refs.join(', ')}`, details: green.result ? [...greenProblems(green.result), ...defectsIn(green.result).map(d => `${d.ref}: reported as a wrong test - ${d.reason}`), ...unhandledIn(green.result)].join('\n') + '\n' + (green.result.failures || green.result.summary) : 'agent failed' }
    greenRan = true
    if (withStructural) structuralDone = true
  }
  return { ok: true, files, greenRan, structuralDone, testFixes }
}

// Setup task (config/infrastructure, no red-green cycle): write the files, run the spec's verify commands.
// Success is computed here: every automatic verify command reported and none failed. "skipped" (tool missing) is
// allowed and collected in `unverified`. Returns {ok:true, files} | {ok:false, step, details}
const unverified = new Map()
// Commands compare without backticks, extra whitespace or a trailing note in parentheses ("... (passes after T-2)").
const norm = (c) => String(c || '').replace(/`/g, '').replace(/\s+/g, ' ').trim().replace(/\s+\([^()]*\)$/, '')
async function setupStep(task, findings = null) {
  const checks = (task.verify || []).filter(v => !v.manual)
  const manual = (task.verify || []).filter(v => v.manual)
  const failing = (r) => [
    ...checks.filter(c => !r.verifyResults.some(v => norm(v.command) === norm(c.command))).map(c => `${c.command} (not run)`),
    ...r.verifyResults.filter(v => v.result === 'fail').map(v => `${v.command}${v.note ? ' - ' + v.note : ''}`),
  ]
  const name = `${task.id} SETUP${findings ? ' fix' : ''}`
  const r = await escalate(name,
    (model, extra, label) => run(
      `SETUP step. ${ctx}\nTask ${task.id} (setup task - no red-green cycle): ${task.title}\n` +
      `Criteria:\n${task.behaviours.map(b => `- ${b.ref}: ${b.text}`).join('\n')}\n` +
      `Verify commands - run each one and report every one in verifyResults with the exact command text:\n${checks.map(c => `- ${c.ref}: ${c.command}`).join('\n') || '- none'}\n` +
      (manual.length ? `Manual checks (do not run; make the files satisfy them):\n${manual.map(c => `- ${c.ref}: ${c.command}`).join('\n')}\n` : '') +
      (findings ? `Address these review findings:\n${JSON.stringify(findings, null, 1)}\n` : '') +
      (hasTests ? 'Run the suite (`tdd-flow test`); it must stay green. ' : 'There is no test suite yet: report suitePass = true unless this task installs a test framework - then run the new suite. ') +
      `If this task installs or changes the test framework, update the test commands in .tdd-flow/stack.md and return testAll and testSingle. Append a SETUP entry for ${task.id} to ${dir}/tdd-log.md.` + extra,
      { agentType: A('implementer'), model, schema: SETUP, label, phase: findings ? 'Review' : 'Implement' }),
    r => r.suitePass && !failing(r).length,
    r => `Not done yet:\n${failing(r).join('\n') || ''}\n${r.failures || r.summary}\nInspect the files, fix them (never weaken a verify command) and rerun every verify command.`)
  if (!r.ok) return { ok: false, step: name, details: r.result ? [...failing(r.result), r.result.failures || r.result.summary].join('\n') : 'agent failed' }
  const res = r.result
  if (!none(res.testAll)) {
    tests.all = res.testAll
    if (!none(res.testSingle)) tests.single = res.testSingle
    if (!hasTests) log(`${task.id}: test suite available now - \`${tests.all}\``)
    hasTests = true
    ctx = ctxFor()
  }
  for (const v of res.verifyResults) {
    const key = `${task.id}: ${norm(v.command)}`
    if (v.result === 'skipped') unverified.set(key, `${key}${v.note ? ' - ' + v.note : ''}`)
    else unverified.delete(key)
  }
  manual.forEach(c => unverified.set(`${task.id}: manual ${c.ref}`, `${task.id}: manual check ${c.ref} - ${c.command}`))
  return { ok: true, files: changedFiles(r.attempts) }
}

// UI step of a ui task, after its tests are green: the implementer builds what only a browser shows, then opens it
// and checks every "Check (browser)" criterion. Modelled on setupStep: success is computed here (suite green, every
// check reported, none failed), and a check that cannot run here ("skipped": no dev server, no browser) is collected
// in `unverified`, never counted as passed. Returns {ok:true, files, results} | {ok:false, step, details}
async function uiStep(task, findings = null) {
  const checks = task.browserChecks || []
  const failing = (r) => [
    ...checks.filter(c => !r.checkResults.some(v => sameRef(v.ref, c.ref))).map(c => `${c.ref} (not checked)`),
    ...r.checkResults.filter(v => v.result === 'fail').map(v => `${v.ref}${v.note ? ' - ' + v.note : ''}`),
  ]
  const name = `${task.id} UI${findings ? ' fix' : ''}`
  const r = await escalate(name,
    (model, extra, label) => run(
      `UI step. ${ctx}\nTask ${task.id} (ui task): ${task.title}\n` +
      `The tests of this task are green. Now the part no test can observe. Read the "## UI" section of ${dir}/spec.md first.\n` +
      `Browser checks - build what each one asks for, then check each in a browser and report every one in checkResults with its ref:\n${checks.map(c => `- ${c.ref}: ${c.text}\n  Check: ${c.check}`).join('\n') || '- none'}\n` +
      (plan.devServer ? `Dev server: \`${plan.devServer}\`${plan.devUrl ? ` (usually ${plan.devUrl})` : ''}. ` : 'stack.md names no dev server command: find it in the project (package scripts, README). ') +
      'Other worktrees may run the same server: start yours on a free port, use the URL your own server prints (never assume the usual URL is yours), and stop it when you are done. Start it as a plain background Bash command (port as a `VAR=value` prefix or a flag), never behind nohup, env, timeout, bash -c or xargs (one plain form is a background task you can stop; the git guard sends bash -c back and asks about xargs). Stop it by stopping that background task; only when that fails, kill by port with `kill $(lsof -ti tcp:<port> -sTCP:LISTEN)` (without -sTCP:LISTEN lsof also returns clients such as a browser); never with `pkill -f`.\n' +
      (findings && findings.length ? `Address these review findings first, then check everything again:\n${JSON.stringify(findings, null, 1)}\n` : findings ? 'The code changed after your last check (review fixes): check everything again.\n' : '') +
      `Save screenshots under \`$(git rev-parse --git-path tdd-flow-ui)/${task.id}/\` (outside the working tree, never committed) and list them per check. ` +
      `Run the suite (\`tdd-flow test\`); it must stay green. Append a UI entry for ${task.id} to ${dir}/tdd-log.md.` + extra,
      { agentType: A('implementer'), model, schema: UI, label, phase: findings ? 'Review' : 'Implement' }),
    r => r.suitePass && !failing(r).length,
    r => `Not done yet:\n${failing(r).join('\n') || ''}\n${r.failures || r.summary}\nFix the code (never the check), then check every browser check again.`)
  if (!r.ok) return { ok: false, step: name, details: r.result ? [...failing(r.result), r.result.failures || r.result.summary].join('\n') : 'agent failed' }
  for (const v of r.result.checkResults) {
    const key = `${task.id}: browser check ${refKey(v.ref)}`
    if (v.result === 'skipped') unverified.set(key, `${key}${v.note ? ' - ' + v.note : ''}`)
    else unverified.delete(key)
  }
  return { ok: true, files: changedFiles(r.attempts), results: r.result.checkResults }
}

// Refactor task (behaviour-preserving change, e.g. a simplify proposal). CHARACTERIZE: the test-writer names or writes
// tests that pin today's behaviour; they are committed on their own after the CLI ran the suite on the old code,
// so any later edit of them shows in the review diff. REFACTOR: the implementer applies the proposal, without
// touching those tests, until suite, lint and type check pass.
// Returns {ok:true, files, info} | {ok:false, notApplicable:true, reason} | {ok:false, step, details}
async function refactorStep(task) {
  const proposal = task.behaviours.map(b => b.text).join('\n')
  const charProblems = (r) => r.tests.length ? r.tests.filter(t => t.result !== 'PASS').map(t => `${t.testFile} :: ${t.testName}: ${t.result}`) : ['no test reported']
  const ch = await escalate(`${task.id} CHARACTERIZE`,
    (model, extra, label) => run(
      `CHARACTERIZE step. ${ctx}\nTask ${task.id} (refactor - behaviour must not change): ${task.title}\nProposal:\n${proposal}\n` +
      'Pin the current behaviour this change must keep, before any production code changes. For a removal (dead code, an unused option or layer), pin the behaviour of its callers and entry points, not of the removed code. ' +
      'Report existing tests that already pin it (new = false) and write characterization tests where nothing does (new = true). Every reported test must PASS on the current code; give the function or path each one exercises. ' +
      `If the proposal no longer applies to the current code (already done, code gone) or cannot be done without changing behaviour, set applicable = false with the reason and write nothing. Append a CHARACTERIZE entry for ${task.id} to ${dir}/tdd-log.md.` + extra,
      { agentType: A('test-writer'), model, schema: CHAR, label, phase: 'Implement' }),
    r => r.applicable !== false && !charProblems(r).length,
    r => `Not done yet:\n${charProblems(r).join('\n')}\nA characterization test must pass on today's code: fix the test, never production code.`,
    r => r.applicable === false)
  if (ch.result && ch.result.applicable === false) return { ok: false, notApplicable: true, reason: ch.result.reason || 'proposal does not apply' }
  if (!ch.ok) return { ok: false, step: `${task.id} CHARACTERIZE`, details: ch.result ? charProblems(ch.result).join('\n') : 'agent failed' }
  const pinned = ch.result.tests
  const newFiles = [...new Set(pinned.filter(t => t.new).map(t => t.testFile))]
  // CHARACTERIZE left the phase at RED; the CLI resets it here, so tdd-guard lets REFACTOR edit production code.
  const saved = await cli('commit', { message: `test(${plan.slug}): ${task.id} characterize ${task.title}`, files: [...newFiles, `${dir}/tdd-log.md`], runTests: true,
    state: { feature: plan.slug, phase: 'IDLE', task: task.id } },
    COMMIT, { label: `${task.id} characterize commit`, phase: 'Implement', ...TEST_RUN })
  const sc = saved.ok ? saved.result : null
  if (!sc || (!sc.committed && !sc.nothingToCommit)) return { ok: false, step: `${task.id} CHARACTERIZE COMMIT`, details: sc ? sc.reason || 'commit failed' : saved.error }
  const info = { proposal, pinned, newFiles, removed: [] }
  const r = await refactorChange(task, info)
  return r.ok ? { ...r, info } : r
}
const pinnedList = (info) => info.pinned.map(t => `- ${t.testFile} :: ${t.testName} (${t.exercises})`).join('\n')
async function refactorChange(task, info, findings = null) {
  const touched = (r) => (r.filesChanged || []).filter(f => info.newFiles.includes(f))
  const name = `${task.id} REFACTOR${findings ? ' fix' : ''}`
  const r = await escalate(name,
    (model, extra, label) => run(
      `REFACTOR step. ${ctx}\nTask ${task.id} (refactor - behaviour must not change): ${task.title}\nProposal:\n${info.proposal}\n` +
      `These tests pin the current behaviour and are committed. Never edit them:\n${pinnedList(info)}\n` +
      (findings ? `Address these review findings (a behaviour change must be undone, not tested away):\n${JSON.stringify(findings, null, 1)}\n` : 'Apply the proposal and nothing else. ') +
      'You may delete or adapt a test only if it exercises nothing but code this change removes; list each one in testsRemoved with the reason. ' +
      'Run the suite (`tdd-flow test`), lint and the type check or build (the typecheck script or `tsc --noEmit` for TypeScript, the compile step of a compiled language); suitePass = all of them pass. ' +
      'List every changed, created and deleted file in filesChanged, both paths of a rename. If the change cannot be made without changing behaviour, or no longer applies, set applicable = false with the reason and restore the files you changed.' + extra,
      { agentType: A('implementer'), model, schema: REFAC, label, phase: findings ? 'Review' : 'Implement' }),
    r => r.applicable !== false && r.suitePass && !touched(r).length,
    r => touched(r).length
      ? `You edited the characterization tests ${touched(r).join(', ')}: restore them (\`git checkout HEAD -- <file>\`) and change production code instead.`
      : `Suite, lint or type check still fail:\n${r.failures || r.summary}`,
    r => r.applicable === false)
  if (r.result && r.result.applicable === false) return { ok: false, notApplicable: true, reason: r.result.reason || 'proposal does not apply' }
  if (!r.ok) return { ok: false, step: name, details: r.result ? (r.result.failures || r.result.summary) : 'agent failed' }
  r.attempts.forEach(a => (a.testsRemoved || []).forEach(t => info.removed.push(t)))
  return { ok: true, files: changedFiles(r.attempts) }
}

// The CLI checks the suite before each review, except on a red baseline (allowRedBaseline): it would fail every round.
const checksSuite = () => hasTests && plan.baselinePass

// ---------- Implement + Review, task by task (sequential: one working tree) ----------
const done = []
const skippedTasks = []
let current = null
let specStatus = plan.status || null
try {
  for (const task of tasks) {
    const isSetup = task.kind === 'setup'
    const isRefactor = task.kind === 'refactor'
    const isUi = task.kind === 'ui'
    // The planning-agent fallback may leave the list out.
    if (isUi) task.browserChecks = task.browserChecks || []
    current = task // before the first agent call of the task: the agent-limit handler names it
    if (!isSetup && !hasTests) {
      return await blocked(task, 'NO TEST SUITE', `${task.id} is a ${task.kind || 'tdd'} task, but the repo has no test command yet.`, false,
        `Add a [setup] task before ${task.id} that installs the test framework and updates .tdd-flow/stack.md (or set the framework up by hand), then rerun /tdd-flow:tdd-implement.`)
    }
    // Start a task only if its minimum cost fits: tdd = RED + GREEN per batch, review, commit;
    // setup = setup step, review, commit; refactor = characterize + its commit, refactor, review, commit;
    // ui = as tdd for its behaviours (none: no RED/GREEN) plus the UI step.
    const est = (isSetup ? 3 : isRefactor ? 5 : Math.ceil(task.behaviours.length / BATCH) * 2 + 2 + (isUi && task.browserChecks.length ? 1 : 0)) + (checksSuite() ? 1 : 0)
    if (spawned + est + 1 > MAX_AGENTS) {
      return { status: 'agent_limit', slug: plan.slug, branch: br.branch, tasksCompleted: done, escalationsToStrongModel: escalations,
        next: done.length
          ? `Agent limit (${MAX_AGENTS}) reached after ${done.length} task(s). Rerun /tdd-flow:tdd-implement to continue with ${task.id}.`
          : `Task ${task.id} needs at least ${est} agents, but only ${MAX_AGENTS - spawned - 1} are left. Rerun with a higher {maxAgents}.` }
    }
    log(`${task.id}: ${task.title} (${isSetup ? 'setup task' : isRefactor ? 'refactor task' : task.behaviours.length + ' behaviour(s)' + (isUi ? `, ${task.browserChecks.length} browser check(s)` : '')})`)
    const taskFiles = new Set()
    const testFixes = []
    let refInfo = null, skipReason = '', uiResults = []
    if (isRefactor) {
      const r = await refactorStep(task)
      if (r.notApplicable) {
        skipReason = r.reason
        log(`${task.id}: skipped - ${r.reason}`)
        skippedTasks.push({ task: task.id, title: task.title, reason: r.reason })
        if (task.synthetic) continue
      } else if (!r.ok) return await blocked(task, r.step, r.details)
      else { r.files.forEach(f => taskFiles.add(f)); refInfo = r.info }
    } else if (isSetup) {
      const s = await setupStep(task)
      if (!s.ok) return await blocked(task, s.step, s.details)
      s.files.forEach(f => taskFiles.add(f))
    } else {
      const t = await tddStep(task, task.behaviours)
      if (!t.ok) return await blocked(task, t.step, t.details)
      t.files.forEach(f => taskFiles.add(f))
      testFixes.push(...t.testFixes)
      // A ui task without browser checks is a tdd task whose review uses the UI lens: nothing to look at here.
      if (isUi && task.browserChecks.length) {
        const u = await uiStep(task)
        if (!u.ok) return await blocked(task, u.step, u.details)
        u.files.forEach(f => taskFiles.add(f))
        uiResults = u.results
      }
    }

    // Built for every review round, so a round after a UI fix sees that fix's results and screenshots.
    // The reviewer looks at the screenshots itself: the implementer built the UI and must not be the only one to grade it.
    const uiScope = () => `Task kind: ui. The UI lens applies. Criteria checked in a browser, not by tests (never report them as uncovered ACs because they have no test): ${task.browserChecks.map(c => c.ref).join(', ') || 'none'}.\n` +
      `Browser check results from the implementer:\n${uiResults.map(v => `- ${v.ref}: ${v.result}${v.note ? ' - ' + v.note : ''}${(v.screenshots || []).length ? ' [' + v.screenshots.join(', ') + ']' : ''}`).join('\n') || '- none'}\n` +
      'Open the screenshot files (Read) and judge them against the "## UI" section of the spec and each check; a check reported as pass that the screenshot contradicts is a blocker. A skipped check is not a finding. ' +
      'Mark a finding visual=true when it is about what the browser shows (layout, a missing state, a wrong token) and no test can pin it. '
    const scope = isRefactor
      ? `Task kind: refactor (behaviour-preserving). Proposal: ${refInfo ? refInfo.proposal : ''}\n` +
        `Tests that pinned the behaviour, committed before the change (they must be unchanged in the diff):\n${refInfo ? pinnedList(refInfo) : ''}\n` +
        (refInfo && refInfo.removed.length ? `Tests removed or adapted because they only exercised removed code - check each one:\n${refInfo.removed.map(t => `- ${t.file} :: ${t.test}: ${t.reason}`).join('\n')}\n` : '') +
        `Check that behaviour is unchanged (callers, edge cases, error paths), the pinned tests were not edited, the proposal is done and nothing beyond it was added. Report "proposal not done" as uncoveredAcs = ["${task.behaviours[0].ref}"]. ` +
        'Mark a finding behavioural = true only if the change altered behaviour.'
      : isSetup
      ? `Task kind: setup (config/infrastructure, no red-green cycle). Criteria in scope: ${task.behaviours.map(b => b.ref).join(', ')}. ` +
        `Verify commands: ${(task.verify || []).filter(v => !v.manual).map(v => `${v.ref}: \`${v.command}\``).join('; ') || 'none'}. ` +
        'The evidence is the verify commands, not tests: re-run them. A criterion whose command fails or is missing is an uncovered AC; a command that cannot run here (tool or daemon missing) is not. ' +
        'Logic that a test could check does not belong in a setup task: report it as a blocker with behavioural=true.' +
        (hasTests ? '' : ' There is no test suite yet: report testsPass = true.')
      : `ACs in scope: ${task.behaviours.map(b => b.ref).join(', ') || 'none'}.`
    let review = null
    for (let round = 1; !skipReason && round <= MAX_REVIEW_ROUNDS + 1; round++) {
      // The CLI runs the suite itself (only the test areas the branch changes, if stack.md lists them), so a wrong suitePass from the implementer cannot reach the commit.
      // When the implementer really ran it, this and the reviewer's own run are cache hits. It also sets the phase
      // REVIEW in state.json (the status pane shows it); the commit sets IDLE again.
      const checked = checksSuite() ? await cli('suite', { phase: 'REVIEW' }, SUITE, { label: `${task.id} suite ${round}`, phase: 'Review', ...TEST_RUN }) : null
      if (checked && !checked.ok) log(`${task.id}: the CLI suite check did not run (${checked.error}) - relying on the reviewer`)
      const suite = checked && checked.ok && checked.result.ran ? checked.result : null
      review = await run(
        `Review task ${task.id} (${task.title}). ${ctx}\nScope: uncommitted changes (\`git diff HEAD\` plus untracked files). ${isUi ? uiScope() : ''}${scope}\n` +
        (suite ? `The CLI ran ${suite.areas && suite.areas.length ? `the suite of the changed test areas ${suite.areas.filter((a) => !(suite.cachedAreas || []).includes(a)).join(', ') || 'none'}${suite.cachedAreas && suite.cachedAreas.length ? ` (${suite.cachedAreas.join(', ')} answered by an earlier pass on the same inputs)` : ''}` : 'the full suite'} on these files: ${suite.pass ? 'PASS' : 'FAIL'} (\`${suite.command}\`).${suite.pass ? '' : '\n' + suite.summary}\n` : '') +
        (testFixes.length ? `These handed-over tests were changed or removed by the test-writer after the implementer reported them as wrong or obsolete, so they were never seen failing in that form. For each, confirm that the criterion contradicts the old assertion, and that nothing else in the test was weakened or removed. A change the criterion does not justify is a blocker with behavioural=true:\n${testFixes.map(f => '- ' + f).join('\n')}\n` : '') +
        `Write your review to ${dir}/review.md (append a "## ${task.id} round ${round}" section). Mark each finding behavioural=true if fixing it changes observable behaviour (needs a test), false for structure/naming/style. ` +
        'Put the proof of each finding in `evidence`: the quoted line(s) or the command output. A blocker or major finding you cannot prove is minor.',
        { agentType: A('code-reviewer'), model: M.worker, schema: REVIEW, label: `${task.id} review ${round}`, phase: 'Review' })
      if (!review) return await blocked(task, 'REVIEW', 'reviewer agent failed')
      if (suite && !suite.pass) review.testsPass = false
      const must = review.findings.filter(f => f.severity !== 'minor')
      if (review.verdict === 'APPROVE' && review.testsPass && !review.uncoveredAcs.length) break
      if (round > MAX_REVIEW_ROUNDS) return await blocked(task, 'REVIEW', `Not approved after ${MAX_REVIEW_ROUNDS} fix rounds:\n${JSON.stringify(review, null, 1)}`)

      log(`${task.id}: review round ${round} requested changes (${must.length} finding(s), ${review.uncoveredAcs.length} uncovered AC(s))`)
      if (isRefactor) {
        // No RED for a refactor: every finding goes back to the change itself; the pinned tests stay as committed.
        const f = await refactorChange(task, refInfo, [
          ...review.uncoveredAcs.map(() => 'The proposal is not done yet: finish it.'),
          ...must,
          ...(review.testsPass ? [] : ['The reviewer reported failing tests, lint or type check - fix production code, never weaken tests.']),
        ])
        if (!f.ok) return await blocked(task, 'REVIEW FIX', f.notApplicable ? `cannot fix without changing behaviour: ${f.reason}` : f.details)
        f.files.forEach(x => taskFiles.add(x))
        continue
      }
      if (isSetup) {
        // Setup tasks have no red-green cycle: every finding goes back to a SETUP fix step.
        const s = await setupStep(task, [
          ...review.uncoveredAcs.map(ac => `${ac} is not verified: make its verify command pass.`),
          ...must,
          ...(review.testsPass ? [] : ['The reviewer reported failing tests or lint - fix the files, never weaken tests.']),
        ])
        if (!s.ok) return await blocked(task, 'REVIEW FIX', s.details)
        s.files.forEach(f => taskFiles.add(f))
        continue
      }
      // ui task: what only a browser shows cannot become a failing test. Those findings, and browser-check criteria
      // the reviewer calls uncovered, go to a UI fix after the test-first fixes; it checks every browser check again.
      const isBrowserRef = (ac) => isUi && task.browserChecks.some(c => sameRef(c.ref, ac))
      const visual = isUi ? [...must.filter(f => f.visual), ...review.uncoveredAcs.filter(isBrowserRef).map(ac => `${ac} is not done or its browser check does not hold.`)] : []
      const fixes = [
        ...review.uncoveredAcs.filter(ac => !isBrowserRef(ac)).map((ac, i) => ({ ref: `${ac}-gap`, text: `${ac} is not adequately covered by a test. Re-read ${ac} in the spec and specify it.` })),
        ...must.filter(f => f.behavioural && !(isUi && f.visual)).map((f, i) => ({ ref: `R${round}-${i + 1}`, text: `Review finding at ${f.where}: ${f.issue}. Expected: ${f.fix || 'correct behaviour per spec'}` })),
      ]
      const structural = must.filter(f => !f.behavioural && !(isUi && f.visual))
      const t = await tddStep(task, fixes, structural)
      if (!t.ok) return await blocked(task, t.step, t.details)
      t.files.forEach(f => taskFiles.add(f))
      testFixes.push(...t.testFixes)
      // Structural findings not handled by a GREEN call, or failing tests that no GREEN call fixed, go to a REFACTOR fix.
      if ((structural.length && !t.structuralDone) || (!review.testsPass && !t.greenRan)) {
        const fx = await escalate(`${task.id} fix ${round}`,
          (model, extra, label) => run(
            `REFACTOR step. ${ctx}\nAddress these non-behavioural review findings without changing behaviour, and make sure the full suite and lint pass:\n${JSON.stringify(structural, null, 1)}` +
            (review.testsPass ? '' : '\nThe reviewer also reported failing tests or lint - fix production code, never weaken tests.') + extra,
            { agentType: A('implementer'), model, schema: CODE, label, phase: 'Review' }),
          r => r.suitePass,
          r => `The suite still fails:\n${r.failures || r.summary}`)
        changedFiles(fx.attempts).forEach(f => taskFiles.add(f))
        if (!fx.ok) return await blocked(task, 'REVIEW FIX', fx.result ? (fx.result.failures || fx.result.summary) : 'agent failed')
      }
      if (isUi && (task.browserChecks.length || visual.length)) {
        const u = await uiStep(task, visual)
        if (!u.ok) return await blocked(task, 'REVIEW FIX', u.details)
        u.files.forEach(f => taskFiles.add(f))
        uiResults = u.results
      }
    }

    // Closing the task (tick + state) is bookkeeping done by the commit agent before staging, so it lands in the same commit.
    const next = task.synthetic ? allOpen[0] : allOpen[allOpen.findIndex(t => t.id === task.id) + 1]
    const needsTick = !task.synthetic
    // The commit that closes the last open task of the spec (not only of this run) also sets "Status: implemented".
    const finishesSpec = needsTick && allOpen.every(t => t.id === task.id || done.some(d => d.task === t.id))
    const state = { feature: plan.slug, phase: 'IDLE', task: next ? next.id : 'DONE' }
    const commitFiles = [...new Set([...taskFiles, `${dir}/tasks.md`, `${dir}/tdd-log.md`, `${dir}/review.md`, '.tdd-flow/state.json',
      ...(isSetup ? ['.tdd-flow/stack.md'] : []), ...(finishesSpec ? [`${dir}/spec.md`] : [])])]
    const type = task.id === 'FIX' ? 'fix' : isSetup || skipReason ? 'chore' : isRefactor ? 'refactor' : 'feat'
    // The CLI ticks the task line (T-1 never matches T-10), writes state.json, stages only these files, refuses
    // secrets and files over 5 MB, and commits. It never pushes.
    const message = skipReason ? `chore(${plan.slug}): ${task.id} skipped - ${skipReason.split('\n')[0].slice(0, 100)}` : `${type}(${plan.slug}): ${task.id} ${task.title}`
    const commitInput = {
      // stageChanged: every changed tracked file and new files next to the task's files go in, so a file an agent
      // forgot to list cannot be left behind. Not for a skipped task: its commit only ticks the line.
      message, files: commitFiles, state, includeDeletions: isRefactor && !skipReason, stageChanged: !skipReason,
      tick: needsTick ? { file: `${dir}/tasks.md`, task: task.id } : null,
      specStatus: finishesSpec ? { file: `${dir}/spec.md`, value: 'implemented' } : null,
    }
    let committed = await cli('commit', commitInput, COMMIT, { label: `${task.id} commit`, phase: 'Review' })
    // A lost relay says nothing about the commit: run it once more. A rerun after a commit that went through
    // stages nothing and reports that commit (`already`), so it never commits twice.
    if (committed.relayFailed) {
      log(`${task.id} commit: ${committed.error} - running the commit once more`)
      committed = await cli('commit', commitInput, COMMIT, { label: `${task.id} commit (retry)`, phase: 'Review' })
    }
    const commit = committed.ok ? committed.result : null
    if (!commit || (!commit.committed && !commit.nothingToCommit)) {
      return await blocked(task, 'COMMIT', commit ? commit.reason || 'commit failed' : committed.error, needsTick, '', message)
    }
    if (needsTick && !commit.ticked) {
      return await blocked(task, 'TICK', `${task.id} was committed (${commit.sha || 'no sha'}), but its checkbox in ${dir}/tasks.md was not ticked.`, false,
        `Tick ${task.id} in ${dir}/tasks.md by hand, then rerun /tdd-flow:tdd-implement to continue with the next task.`)
    }
    if (commit.extraStaged && commit.extraStaged.length) log(`${task.id}: also committed (not listed by the agents): ${commit.extraStaged.join(', ')}`)
    if (commit.unstaged && commit.unstaged.length) log(`${task.id}: new files outside the task's directories, not committed: ${commit.unstaged.join(', ')}`)
    if (finishesSpec && commit.specStatus !== 'implemented') log(`${task.id}: spec status not set to implemented - ${commit.specStatusSkipped || commit.reason || 'no "Status:" line in spec.md'}`)
    if (finishesSpec && commit.specStatus === 'implemented') specStatus = 'implemented'
    done.push({ task: task.id, title: task.title, commit: commit.sha || '', ...(skipReason ? { skipped: skipReason } : {}),
      ...(commit.unstaged && commit.unstaged.length ? { unstaged: commit.unstaged } : {}) })
  }
} catch (e) {
  if (!limitHit) throw e
  const r = await blocked(current, 'AGENT LIMIT', `Agent limit (${MAX_AGENTS}) reached during ${current.id}. Its uncommitted changes are still in the working tree.`)
  return { ...r, status: 'agent_limit', tasksCompleted: done,
    next: current.kind === 'refactor'
      ? `Stopped at the agent limit (${MAX_AGENTS}) in the middle of refactor ${current.id}. Set its uncommitted changes aside first (\`tdd-flow set-aside\`), so the rerun starts from the committed code.`
      : `Stopped at the agent limit (${MAX_AGENTS}) in the middle of ${current.id}. Its uncommitted changes are still in the working tree: rerun /tdd-flow:tdd-implement to redo the task on top of them, or stash them first.` }
}

return {
  status: 'implemented',
  slug: plan.slug,
  branch: br.branch,
  specStatus,
  tasksCompleted: done,
  skipped: skippedTasks,
  escalationsToStrongModel: escalations,
  unverified: [...unverified.values()],
  logs: [`${dir}/tdd-log.md`, `${dir}/review.md`],
  next: 'Run /tdd-flow:document, then /tdd-flow:deploy.',
}
} catch (e) {
  await recordFailure(e)
  throw e
}
