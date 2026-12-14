// Tests of the tdd-flow status pane (hooks/register.tsx), run by `claude plugin test plugins/tdd-flow`:
// `$.process.run` answers a canned `tdd-flow status`, the clock is mocked.
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderInput } from 'claude-code'

import type { PipelineSnapshot, StatusRow } from '../types'

const PLUGIN = 'tdd-flow'
const ROOT = '/repo'
const SESSION = { cwd: ROOT, surface: 'terminal', isInteractive: true } as const

const RUNNING: StatusRow = {
  slug: '82-ux-fixes-68f-focus', status: 'running', done: 5, total: 10, current: 'T-6 Settings: inline category…', prUrl: 'https://github.com/o/r/pull/90',
  details: '', attach: 'claude attach 75e0d7f4', task: 'T-6', phase: 'GREEN', issueUrl: 'https://github.com/o/r/issues/82',
  title: 'UX fixes', session: 'form-error-focus', sessionState: 'working', at: '2026-11-11T10:00:00.000Z',
  position: 6, issueNumber: 82, prNumber: 90,
}
const DECISION: StatusRow = {
  ...RUNNING, slug: '23-csv', status: 'blocked', done: 2, total: 4, current: 'T-3 Export', prUrl: '', attach: 'claude attach d6784d48',
  phase: '', issueUrl: '', details: 'needs a decision', sessionState: 'done', position: 3, issueNumber: null, prNumber: null,
  decision: { id: 'Q-2', question: 'Keep the old export?', recommendation: 'Keep it', options: ['Keep it', 'Drop it'], tasks: ['T-3', 'T-4'] },
}

const PANE: Omit<RenderInput<'Pane'>, 'surface'> = {
  component: 'Pane',
  requestId: 'tdd-status',
  viewport: { columns: 180, rows: 48, isFullscreen: true },
  props: { title: 'tdd-flow', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
}

/** The engine beneath the plugin: a repo with .tdd-flow/, a canned `tdd-flow status`, and a record of what was asked. */
function world(on: On, opts: { rows?: StatusRow[]; isSkillListed?: boolean; fail?: string; isClosedStored?: boolean } = {}) {
  let releaseRestart = (): void => undefined
  let releaseQueue = (): void => undefined
  const w = {
    /** What `tdd-flow restart` prints; it answers only after `release()` while `isRestartHeld`. */
    restartOut: { ok: true, shape: '', result: { slug: '', session: 'new-7', name: 'x', attach: 'claude attach new-7', notes: [] } } as object,
    isRestartHeld: false,
    /** What `tdd-flow pipeline` returns (its `result`), or an error line. */
    pipeline: { queue: [], skipped: [], awaiting: [], openPrs: [], autopilotRunning: false } as Omit<PipelineSnapshot, 'error'>,
    pipelineError: '',
    /** What `tdd-flow approve` / `merge-spec` / `merge-pr` print, one entry per call (the last one repeats). */
    actionOuts: {} as Record<string, object[]>,
    /** What `tdd-flow open-session` prints. */
    openOut: { ok: true, shape: '', result: { attach: 'claude attach 75e0d7f4', app: 'iTerm', action: 'opened' } } as object,
    release: () => releaseRestart(),
    /** While `isQueueHeld`, `tdd-flow queue-order` answers only after `releaseQueueOrder()`. */
    isQueueHeld: false,
    releaseQueueOrder: () => releaseQueue(),
    rows: opts.rows ?? [RUNNING],
    runs: [] as { argv: readonly string[]; cwd?: string; stdin?: string }[],
    commands: [] as string[],
    opened: [] as string[],
    ran: [] as { command: string; args?: string }[],
    submitted: [] as { text: string; asUser?: true }[],
    statuses: [] as (string | undefined)[],
    toasts: [] as string[],
    logs: [] as string[],
    copied: [] as string[],
    statusWrites: 0,
    // What the ui.close hook stored when the person closed the pane (it outlives a reload), until the next write.
    isClosedStored: opts.isClosedStored === true,
  }
  on('state.get', ($, e, next) => (e.plugin === PLUGIN && e.key === 'isClosed' && w.isClosedStored ? { value: { value: true, version: 1 } } : next(e)))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.repo', () => ({ value: { root: ROOT, remote: null, internal: false, name: null } }))
  on('fs.exists', ($, e) => ({ value: e.path === `${ROOT}/.tdd-flow` }))
  on('process.run', async ($, e) => {
    w.runs.push({ argv: e.argv, cwd: e.init?.cwd, stdin: e.init?.stdin })
    if (e.argv[1] === 'open-session') {
      return { value: { exitCode: 0, stdout: `${JSON.stringify(w.openOut)}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const command = e.argv[1] ?? ''
    if (command === 'pipeline') {
      const out = w.pipelineError ? { ok: false, shape: '', error: w.pipelineError } : { ok: true, shape: '', result: w.pipeline }
      return { value: { exitCode: 0, stdout: `${JSON.stringify(out)}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (command === 'queue-order' && w.isQueueHeld) await new Promise<void>(resolve => { releaseQueue = resolve })
    if (['approve', 'merge-spec', 'merge-pr', 'queue-order'].includes(command)) {
      const outs = w.actionOuts[command] ?? [{ ok: true, shape: '', result: {} }]
      const out = outs.length > 1 ? outs.shift() : outs[0]
      return { value: { exitCode: 0, stdout: `${JSON.stringify(out)}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[1] === 'restart') {
      if (w.isRestartHeld) await new Promise<void>(resolve => { releaseRestart = resolve })
      return { value: { exitCode: 0, stdout: `${JSON.stringify(w.restartOut)}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const out = opts.fail ? { ok: false, shape: '', error: opts.fail } : { ok: true, shape: '', result: { rows: w.rows, paneSeen: false } }
    return { value: { exitCode: opts.fail ? 1 : 0, stdout: `${JSON.stringify(out)}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', ($, e) => {
    w.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('command.list', () => ({
    value: opts.isSkillListed === false ? [] : [
      { name: 'tdd-flow:answer-decision', description: 'Answer a decision', source: 'plugin' as const },
      { name: 'tdd-flow:autopilot', description: 'Run the approved specs', source: 'plugin' as const },
    ],
  }))
  on('command.run', ($, e) => {
    w.ran.push({ command: e.command, args: e.args })
    return {}
  })
  on('prompt.submit', ($, e) => {
    w.submitted.push({ text: e.text, ...(e.origin.kind === 'plugin' && e.origin.asUser ? { asUser: true as const } : {}) })
    return { text: e.text }
  })
  on('ui.open', ($, e) => {
    w.opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: [...new Set(w.opened)].map(id => ({ id, title: 'tdd-flow', isShown: true, isFocused: false, isPlaced: true })) }))
  on('ui.status', ($, e) => {
    w.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.copy', ($, e) => {
    w.copied.push(e.text)
    return { value: { isCopied: true } }
  })
  on('ui.close', ($, e) => {
    w.opened = w.opened.filter(id => id !== e.id)
    return { value: undefined }
  })
  on('ui.log', ($, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('state.set', ($, e, next) => {
    if (e.plugin === PLUGIN && e.key === 'status') w.statusWrites += 1
    if (e.plugin === PLUGIN && e.key === 'isClosed') w.isClosedStored = false
    return next(e)
  })
  return w
}

test('a non-interactive session registers nothing and starts no timer', async ($, on) => {
  const w = world(on)
  const clock = mock.clock(on)
  await $.session.start({ ...SESSION, isInteractive: false, surface: null })
  await clock.advance(60_000)
  expect(w.runs).toEqual([])
  expect(w.commands).toEqual([])
})

test('every 10 s the timer runs tdd-flow status at the repo root; unchanged status does not rewrite state', async ($, on) => {
  const w = world(on)
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  expect(w.commands).toEqual(['tdd-status'])
  await clock.advance(10_000)
  expect(w.runs.length).toBe(2) // the first read right after the start, then the 10 s tick
  expect(w.runs[0]?.argv[0]?.endsWith('/bin/tdd-flow')).toBe(true)
  expect(w.runs[0]?.argv[1]).toBe('status')
  expect(w.runs[0]?.cwd).toBe(ROOT)
  expect(w.runs[0]?.stdin).toBe('{}') // no heartbeat while the pane is not open
  await clock.advance(20_000)
  expect(w.runs.length).toBe(4)
  expect(w.statusWrites).toBe(1)
  expect(w.statuses.at(-1)).toBe('tdd-flow: 1 running, 0 waiting')
})

test('rows render with status, tasks, phase, issue and PR links and the attach command, on terminal and desktop', async ($, on) => {
  const w = world(on, { rows: [RUNNING, { ...RUNNING, slug: '40-stuck', status: 'stalled', details: 'session is idle without a report\nmore', conflicts: ['41-other', 'origin/main'] }] })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...PANE })
    // Sorted: stalled before running.
    const words = (await ui.findAll({ type: 'Text', text: /^(running|stalled)$/ })).map(t => t.text)
    expect(words).toEqual(['stalled', 'running'])
    expect((await ui.find({ type: 'Text', text: /5\/10 done · T-6 Settings/ }))?.text).toBe('  5/10 done · T-6 Settings: inline category…')
    expect((await ui.find({ type: 'Text', text: /GREEN/ }))?.text).toMatch(/^  GREEN · issue #82 · PR #90 · claude attach 75e0d7f4$/)
    const links = (await ui.findAll({ type: 'Link' })).map(l => [l.props.href, l.text])
    expect(links.slice(0, 2)).toEqual([['https://github.com/o/r/issues/82', 'issue #82'], ['https://github.com/o/r/pull/90', 'PR #90']])
    expect((await ui.find({ type: 'Text', text: /session is idle without a report$/ }))?.text).toBe('  session is idle without a report')
    expect((await ui.findAll({ type: 'Text', text: /conflicts with/ })).map(t => t.text)).toEqual(['  conflicts with 41-other, origin/main'])
    await ui.press({ key: 'copy:82-ux-fixes-68f-focus' })
    await ui.unmount()
  }
  expect(w.copied).toEqual(['claude attach 75e0d7f4', 'claude attach 75e0d7f4'])
})

test('the open button runs tdd-flow open-session with the attach command; only a failure is logged', async ($, on) => {
  const w = world(on, { rows: [RUNNING, { ...DECISION, attach: '' }] })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key).filter(k => k?.startsWith('open:'))
  expect(keys).toEqual(['open:82-ux-fixes-68f-focus']) // a row without an attach command has none
  await ui.press({ key: 'open:82-ux-fixes-68f-focus' })
  const call = w.runs.find(r => r.argv[1] === 'open-session')
  expect(call?.argv[0]?.endsWith('/bin/tdd-flow')).toBe(true)
  expect(call?.stdin).toBe('{"attach":"claude attach 75e0d7f4"}')
  expect(w.logs).toEqual([])
  w.openOut = { ok: false, shape: '', error: 'not allowed to control iTerm: allow it in System Settings > Privacy & Security > Automation\nmore' }
  await ui.press({ key: 'open:82-ux-fixes-68f-focus' })
  expect(w.logs).toEqual(['tdd-flow: open claude attach 75e0d7f4: not allowed to control iTerm: allow it in System Settings > Privacy & Security > Automation'])
  await ui.unmount()
})

test('a decision shows its question and answers through the skill: option, recommendation and free answer', async ($, on) => {
  const w = world(on, { rows: [RUNNING, DECISION] })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: PLUGIN, surface, ...PANE })
    expect((await ui.find({ type: 'Text', text: /^Q-2:/ }))?.text).toBe('Q-2: Keep the old export?')
    expect((await ui.find({ type: 'Text', text: /^Blocks/ }))?.text).toBe('Blocks T-3, T-4')
    expect((await ui.find({ type: 'Text', text: /^decision$/ }))?.text).toBe('decision')
    await ui.unmount()
  }
  const terminal = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  await terminal.press({ key: 'option:23-csv:1' })
  expect(w.ran).toEqual([{ command: 'tdd-flow:answer-decision', args: '23-csv Q-2 Drop it' }])
  expect((await terminal.find({ type: 'Text', text: /answer sent/ }))?.text).toBe('answer sent')
  expect(await terminal.find({ type: 'Button', key: 'option:23-csv:0' })).toBeUndefined()
  await terminal.unmount()

  // The spec runs again: the row shows the next status, and the decision can be answered when it comes back.
  w.rows = [RUNNING, { ...DECISION, status: 'running', decision: undefined }]
  await clock.advance(10_000)
  w.rows = [RUNNING, DECISION]
  await clock.advance(10_000)
  const desktop = await $.ui.mount({ plugin: PLUGIN, surface: 'desktop', ...PANE })
  await desktop.press({ key: 'recommendation:23-csv' })
  await desktop.unmount()
  w.rows = [RUNNING, { ...DECISION, status: 'running', decision: undefined }]
  await clock.advance(10_000)
  w.rows = [RUNNING, DECISION]
  await clock.advance(10_000)
  const again = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  await again.input({ key: 'answer:23-csv', text: '  Keep it,\n but rename it ' })
  await again.unmount()
  expect(w.ran.slice(1)).toEqual([
    { command: 'tdd-flow:answer-decision', args: '23-csv Q-2 Keep it' },
    { command: 'tdd-flow:answer-decision', args: '23-csv Q-2 Keep it, but rename it' },
  ])
  expect(w.statuses.at(-1)).toBe('tdd-flow: 1 running, 1 waiting')
})

test('without the skill in the command list the answer goes in as the person\'s prompt asking for the skill', async ($, on) => {
  const w = world(on, { rows: [DECISION], isSkillListed: false })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  await ui.press({ key: 'option:23-csv:0' })
  await ui.unmount()
  expect(w.logs).toEqual([])
  expect(w.ran).toEqual([])
  expect(w.submitted).toEqual([{ text: 'Run the tdd-flow:answer-decision skill with these arguments: 23-csv Q-2 Keep it', asUser: true }])
})

test('the pane opens by itself only where it docks, and the heartbeat goes only while it is open', async ($, on) => {
  const w = world(on)
  const clock = mock.clock(on)
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }))
  await $.session.start(SESSION)
  const hint = { component: 'PromptHint', surface: 'terminal', requestId: 'hint', props: { isDraft: false, isWorking: false, hint: '' } } as const
  await $.ui.render({ ...hint, viewport: { columns: 180, rows: 48, isFullscreen: false } })
  await clock.advance(10_000)
  expect(w.opened).toEqual([])
  await $.ui.render({ ...hint, viewport: { columns: 100, rows: 48, isFullscreen: true } })
  await clock.advance(10_000)
  expect(w.opened).toEqual([])
  await $.ui.render({ ...hint, viewport: { columns: 180, rows: 48, isFullscreen: true } })
  await clock.advance(10_000)
  expect(w.opened).toEqual(['tdd-status'])
  await clock.advance(10_000)
  expect(w.runs.at(-1)?.stdin).toBe('{"pane":true}') // the heartbeat goes only while the pane is open
  expect(w.statuses.at(-1)).toBe(undefined) // no status line while the pane shows the specs
})

test('a pane the person closed stays closed, with the status line, until /tdd-status', async ($, on) => {
  const w = world(on, { isClosedStored: true })
  const clock = mock.clock(on)
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }))
  await $.session.start(SESSION)
  await $.ui.render({ component: 'PromptHint', surface: 'terminal', requestId: 'hint', props: { isDraft: false, isWorking: false, hint: '' }, viewport: { columns: 180, rows: 48, isFullscreen: true } })
  await clock.advance(20_000)
  expect(w.opened).toEqual([])
  expect(w.runs.at(-1)?.stdin).toBe('{}')
  expect(w.statuses.at(-1)).toBe('tdd-flow: 1 running, 0 waiting')
  expect(w.runs.some(r => r.argv[1] === 'pipeline')).toBe(false) // the pipeline is read only while the pane is open
  const answer = await $.command.run({ command: 'tdd-status', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(answer.text).toBe('tdd-flow status pane opened.')
  expect(w.opened).toEqual(['tdd-status'])
  expect(w.runs.filter(r => r.argv[1] === 'status').at(-1)?.stdin).toBe('{"pane":true}')
  expect(w.runs.at(-1)?.argv[1]).toBe('pipeline')
})

test('a failed status call is one dim line in the pane, not a toast per tick', async ($, on) => {
  const w = world(on, { fail: 'not inside a git repository' })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(30_000)
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  expect((await ui.find({ type: 'Text', text: /^tdd-flow status:/ }))?.text).toBe('tdd-flow status: not inside a git repository')
  expect(w.toasts).toEqual([])
  expect(w.statusWrites).toBe(1)
  await ui.unmount()
})

test('a workflow started in this session is listed until its task notification arrives', async ($, on) => {
  world(on, { rows: [] })
  const clock = mock.clock(on, { now: 1_000_000 })
  on('tool.call', () => ({ result: { status: 'async_launched' as const, taskId: 'wf-7', workflowName: 'tdd-implement' } }))
  await $.session.start(SESSION)
  await $.tool.call({ tool: 'Workflow', name: 'tdd-implement', args: { feature: '23-csv', maxTasks: 1 } })
  await clock.advance(180_000)
  let ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  expect((await ui.find({ type: 'Text', text: /tdd-implement/ }))?.text).toBe('  tdd-implement · 23-csv · 3 min')
  await ui.unmount()
  await $.prompt.submit({ text: '<task-notification><task-id>wf-7</task-id><status>completed</status></task-notification>', origin: { kind: 'task-notification' }, wait: false })
  ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  expect(await ui.find({ type: 'Text', text: /This session/ })).toBeUndefined()
  await ui.unmount()
})

// ---------- row labels and the restart button (0.27.0) ----------
const RENUMBERED: StatusRow = {
  ...RUNNING, slug: 'zjednoduseni-aplikace-jedina-obrazovka-r', title: 'Simplify the app to one screen', done: 1, total: 16,
  current: 'T-11 Shared header', task: 'T-11', position: 2, issueUrl: 'https://github.com/o/r/issues/25', issueNumber: 25,
  prUrl: 'https://github.com/o/r/pull/24', prNumber: 24,
}

test('a row is labelled by the spec title, shows the open task position of a renumbered list and names its links', async ($, on) => {
  const odd: StatusRow = { ...RUNNING, slug: '7-odd', title: '', done: 0, total: 2, current: 'T-1 First', position: 1,
    issueUrl: 'https://dev.azure.com/o/p/_workitems/edit/31', issueNumber: null, prUrl: 'https://example.test/pr/7', prNumber: null }
  world(on, { rows: [RENUMBERED, odd] })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  // The title is the label; the slug follows dim only where it fits.
  expect((await ui.find({ type: 'Text', text: /^● Simplify/ }))?.text).toBe('● Simplify the app to one screen')
  expect(await ui.find({ type: 'Text', text: /^● zjednoduseni/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^● 7-odd/ }))?.text).toBe('● 7-odd') // no title: the slug
  expect((await ui.find({ type: 'Text', text: /1\/16 done/ }))?.text).toBe('  1/16 done · T-11 (task 2) Shared header')
  expect((await ui.find({ type: 'Text', text: /0\/2 done/ }))?.text).toBe('  0/2 done · T-1 First') // numbered from 1: no position
  const links = (await ui.findAll({ type: 'Link' })).map(l => [l.props.href, l.text])
  expect(links).toEqual([
    ['https://github.com/o/r/issues/25', 'issue #25'], ['https://github.com/o/r/pull/24', 'PR #24'],
    ['https://dev.azure.com/o/p/_workitems/edit/31', 'issue 31'], ['https://example.test/pr/7', 'PR 7'],
  ])
  await ui.unmount()
  const wide = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE, props: { ...PANE.props, bodyColumns: 120 } })
  expect((await wide.find({ type: 'Text', text: /^● Simplify/ }))?.text).toBe('● Simplify the app to one screen zjednoduseni-aplikace-jedina-obrazovka-r')
  await wide.unmount()
})

test('the restart button is on blocked rows without a decision and stalled rows only, and runs tdd-flow restart', async ($, on) => {
  const blocked: StatusRow = { ...RUNNING, slug: '41-blocked', status: 'blocked', details: 'tests fail', sessionState: 'done' }
  const stalled: StatusRow = { ...RUNNING, slug: '42-stalled', status: 'stalled', details: 'session is idle without a report' }
  const done: StatusRow = { ...RUNNING, slug: '43-done', status: 'done' }
  // A session that waits for a permission is not restarted (its work would be thrown away): the reason shows, no button.
  const asking: StatusRow = { ...RUNNING, slug: '44-asking', status: 'stalled', details: 'needs permission: Bash(npm ci)', waiting: 'permission' }
  const w = world(on, { rows: [RUNNING, DECISION, blocked, stalled, done, asking] })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  let ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key).filter(k => k?.startsWith('restart:'))
  expect(keys).toEqual(['restart:41-blocked', 'restart:42-stalled'])
  expect((await ui.find({ type: 'Text', text: /needs permission/ }))?.text).toBe('  needs permission: Bash(npm ci)')

  // In flight: "restarting…" instead of the button, so it cannot be pressed twice.
  // A press resolves once the work it started settles, so it is awaited only after the restart is released.
  w.isRestartHeld = true
  const pressing = ui.press({ key: 'restart:42-stalled' })
  for (let i = 0; i < 1000 && !w.runs.some(r => r.argv[1] === 'restart'); i++) await Promise.resolve()
  const call = w.runs.find(r => r.argv[1] === 'restart')
  expect(call?.argv[0]?.endsWith('/bin/tdd-flow')).toBe(true)
  expect([call?.cwd, call?.stdin]).toEqual([ROOT, '{"slug":"42-stalled"}'])
  expect((await ui.find({ type: 'Text', text: /restarting/ }))?.text).toBe('  restarting…')
  expect(await ui.find({ type: 'Button', key: 'restart:42-stalled' })).toBeUndefined()
  w.release()
  await pressing
  expect((await ui.find({ type: 'Text', text: /restarting/ }))?.text).toBe('  restarting…')
  // A status still showing the spec stalled (read before the restart landed) keeps "restarting…"; one showing it run clears it.
  await clock.advance(10_000)
  expect((await ui.find({ type: 'Text', text: /restarting/ }))?.text).toBe('  restarting…')
  w.rows = [RUNNING, DECISION, blocked, { ...stalled, status: 'running' }, done]
  await clock.advance(10_000)
  expect(await ui.find({ type: 'Text', text: /restarting/ })).toBeUndefined()
  await ui.unmount()

  // A restart whose answer never comes (the pane reloaded meanwhile) gives the button back after the CLI timeout.
  w.rows = [RUNNING, DECISION, blocked, stalled, done]
  await clock.advance(10_000)
  w.isRestartHeld = true
  ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  const stuck = ui.press({ key: 'restart:42-stalled' })
  for (let i = 0; i < 1000 && w.runs.filter(r => r.argv[1] === 'restart').length < 2; i++) await Promise.resolve()
  await clock.advance(60_000)
  expect((await ui.find({ type: 'Text', text: /restarting/ }))?.text).toBe('  restarting…')
  await clock.advance(10_000)
  expect(await ui.find({ type: 'Text', text: /restarting/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'restart:42-stalled' })).toBeDefined()
  w.restartOut = { ok: false, shape: '', error: '42-stalled is running: only a blocked or stalled spec is restarted' }
  w.release()
  await stuck
  await ui.unmount()

  // A refused restart shows the CLI's error line in the row, and the button stays.
  w.isRestartHeld = false
  w.restartOut = { ok: false, shape: '', error: '41-blocked has session s-9 working\nmore' }
  ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  await ui.press({ key: 'restart:41-blocked' })
  await clock.advance(1)
  expect((await ui.find({ type: 'Text', text: /tdd-flow restart:/ }))?.text).toBe('  tdd-flow restart: 41-blocked has session s-9 working')
  expect(await ui.find({ type: 'Button', key: 'restart:41-blocked' })).toBeDefined()
  await ui.unmount()
  expect(w.runs.filter(r => r.argv[1] === 'restart').map(r => r.stdin)).toEqual(['{"slug":"42-stalled"}', '{"slug":"42-stalled"}', '{"slug":"41-blocked"}'])
  expect(w.ran).toEqual([]) // no skill, no model
  expect(w.submitted).toEqual([])
})

const STARTING: StatusRow = { ...RUNNING, slug: '43-new', status: 'starting', sessionState: '' }

test('a starting row sorts between stalled and running and has no restart button', async ($, on) => {
  const stalled: StatusRow = { ...RUNNING, slug: '42-stalled', status: 'stalled', details: 'session is idle without a report' }
  world(on, { rows: [RUNNING, STARTING, stalled] })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  const words = (await ui.findAll({ type: 'Text', text: /^(running|stalled|starting)$/ })).map(t => t.text)
  expect(words).toEqual(['stalled', 'starting', 'running'])
  expect(await ui.find({ type: 'Button', key: 'restart:43-new' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'restart:42-stalled' })).toBeDefined()
  await ui.unmount()
})

test('a starting spec opens the pane by itself where it docks', async ($, on) => {
  const w = world(on, { rows: [STARTING] })
  const clock = mock.clock(on)
  on('ui.render', () => ({ type: 'Text', props: {}, children: [''] }))
  await $.session.start(SESSION)
  await $.ui.render({ component: 'PromptHint', surface: 'terminal', requestId: 'hint', props: { isDraft: false, isWorking: false, hint: '' }, viewport: { columns: 180, rows: 48, isFullscreen: true } })
  await clock.advance(10_000)
  expect(w.opened).toEqual(['tdd-status'])
})

test('"answer sent" clears once the answered spec is starting', async ($, on) => {
  const w = world(on, { rows: [RUNNING, DECISION] })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  await ui.press({ key: 'option:23-csv:1' })
  expect((await ui.find({ type: 'Text', text: /answer sent/ }))?.text).toBe('answer sent')
  await ui.unmount()
  w.rows = [RUNNING, { ...DECISION, status: 'starting', decision: undefined }]
  await clock.advance(10_000)
  w.rows = [RUNNING, DECISION]
  await clock.advance(10_000)
  const again = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
  expect(await again.find({ type: 'Text', text: /answer sent/ })).toBeUndefined()
  expect(await again.find({ type: 'Button', key: 'option:23-csv:0' })).toBeDefined()
  await again.unmount()
})

test('the status line counts starting specs as running', async ($, on) => {
  const w = world(on, { rows: [RUNNING, { ...RUNNING, slug: '43-new', status: 'starting' }] })
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  expect(w.statuses.at(-1)).toBe('tdd-flow: 2 running, 0 waiting')
})

// ---------- queue and specs awaiting the person (0.47.0) ----------

const PIPELINE: Omit<PipelineSnapshot, 'error'> = {
  queue: [
    { slug: '89-tags', title: 'Tags', wave: 1, why: '' },
    { slug: '84-export', title: 'CSV export', wave: 2, why: 'depends on 82-ux-fixes-68f-focus (running)' },
    { slug: '86-audit', title: 'Audit log', wave: 3, why: 'depends on 84-export (not started)' },
  ],
  skipped: [{ slug: '87-reports', why: 'no Depends on field' }],
  awaiting: [
    { slug: '90-invoices', title: 'Invoices', kind: 'draft', tasks: 12, dependsOn: ['84-export'], openQuestions: 0, prNumber: null, prUrl: '', checks: '' },
    { slug: '92-sso', title: 'SSO', kind: 'draft', tasks: 3, dependsOn: [], openQuestions: 2, prNumber: null, prUrl: '', checks: '' },
    { slug: '93-tags-v2', title: 'Tags v2', kind: 'spec-pr', tasks: 4, dependsOn: [], openQuestions: 0, prNumber: 95, prUrl: 'https://github.com/o/r/pull/95', checks: 'pass' },
    { slug: '94-red', title: 'Red', kind: 'spec-pr', tasks: 1, dependsOn: [], openQuestions: 0, prNumber: 96, prUrl: 'https://github.com/o/r/pull/96', checks: 'fail' },
  ],
  openPrs: [{ slug: '83-search', prNumber: 91, prUrl: 'https://github.com/o/r/pull/91' }],
  autopilotRunning: false,
}
const DONE: StatusRow = { ...RUNNING, slug: '83-search', status: 'done', done: 8, total: 8, current: '', prUrl: 'https://github.com/o/r/pull/91', prNumber: 91, attach: '', title: 'Search', phase: '' }

/** Opens the pane through /tdd-status (which reads the status and the pipeline) and mounts it on the terminal. */
async function openPane($: Engine) {
  await $.command.run({ command: 'tdd-status', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 180 } })
  return $.ui.mount({ plugin: PLUGIN, surface: 'terminal', ...PANE })
}

/** Lets a press's async work run until `isDone`. */
async function settle(isDone: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !isDone(); i++) await Promise.resolve()
}

test('the lower part shows the queue by wave and the specs awaiting the person, side by side', async ($, on) => {
  const w = world(on, { rows: [RUNNING, DONE] })
  w.pipeline = PIPELINE
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await openPane($)
  expect((await ui.find({ type: 'Text', text: /^Queue$/ }))?.text).toBe('Queue')
  expect((await ui.find({ type: 'Text', text: /^Awaiting you$/ }))?.text).toBe('Awaiting you')
  const queue = (await ui.findAll({ type: 'Text', text: /○ / })).map(t => t.text)
  expect(queue).toEqual(['1 ○ 89-tags Tags', '2 ○ 84-export CSV export', '3 ○ 86-audit Audit log'])
  expect((await ui.find({ type: 'Text', text: /depends on 82-ux/ }))?.text).toBe('    depends on 82-ux-fixes-68f-focus (running)')
  expect((await ui.find({ type: 'Text', text: /87-reports/ }))?.text).toBe('  87-reports no Depends on field')
  expect((await ui.find({ type: 'Text', text: /draft · 12 tasks/ }))?.text).toBe('  draft · 12 tasks · after 84-export')
  expect((await ui.find({ type: 'Text', text: /open questions/ }))?.text).toBe('  2 open questions: resolve them first')
  const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key)
  // approve only for the draft without questions, merge only for the green spec PR, merge PR on the done row.
  expect(keys.filter(k => /^(approve|merge-spec|merge-pr|autopilot):/.test(k ?? ''))).toEqual(['merge-pr:83-search', 'autopilot:', 'approve:90-invoices', 'merge-spec:93-tags-v2'])
  expect((await ui.findAll({ type: 'Link' })).map(l => l.text)).toContain('spec PR #95 · CI pass')
  await ui.unmount()
})

test('the pipeline is read on /tdd-status and every 60 s while the pane is open, and a failed read is one dim line', async ($, on) => {
  const w = world(on)
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(60_000)
  expect(w.runs.filter(r => r.argv[1] === 'pipeline').length).toBe(0)
  const ui = await openPane($)
  expect(w.runs.filter(r => r.argv[1] === 'pipeline').length).toBe(1)
  await clock.advance(60_000)
  expect(w.runs.filter(r => r.argv[1] === 'pipeline').length).toBe(2)
  w.pipelineError = 'gh pr list failed: gh: not logged in'
  await clock.advance(60_000)
  expect((await ui.find({ type: 'Text', text: /^tdd-flow pipeline:/ }))?.text).toBe('tdd-flow pipeline: gh pr list failed: gh: not logged in')
  expect((await ui.find({ type: 'Text', text: /^nothing queued$/ }))?.text).toBe('nothing queued')
  await ui.unmount()
})

test('approve and merge run their CLI command; the row says approving… and a refusal shows the error line', async ($, on) => {
  const w = world(on)
  w.pipeline = PIPELINE
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await openPane($)
  w.actionOuts.approve = [{ ok: false, shape: '', error: 'spec/90-invoices already exists on origin: open or merge its PR\nmore' }]
  await ui.press({ key: 'approve:90-invoices' })
  await settle(() => w.runs.some(r => r.argv[1] === 'approve'))
  expect(w.runs.find(r => r.argv[1] === 'approve')?.stdin).toBe('{"slug":"90-invoices"}')
  expect((await ui.find({ type: 'Text', text: /already exists/ }))?.text).toBe('  tdd-flow approve: spec/90-invoices already exists on origin: open or merge its PR')
  expect(await ui.find({ type: 'Button', key: 'approve:90-invoices' })).toBeDefined()
  // A successful approval says approving… until the pipeline shows the spec PR.
  w.actionOuts.approve = [{ ok: true, shape: '', result: { slug: '90-invoices', branch: 'spec/90-invoices', prUrl: 'https://github.com/o/r/pull/97' } }]
  await ui.press({ key: 'approve:90-invoices' })
  expect((await ui.find({ type: 'Text', text: /approving/ }))?.text).toBe('  approving…')
  w.pipeline = { ...PIPELINE, awaiting: PIPELINE.awaiting.map(a => (a.slug === '90-invoices' ? { ...a, kind: 'spec-pr' as const, prNumber: 97, prUrl: 'https://github.com/o/r/pull/97', checks: 'pending' } : a)) }
  await clock.advance(60_000)
  expect(await ui.find({ type: 'Text', text: /approving/ })).toBeUndefined()
  expect((await ui.findAll({ type: 'Link' })).map(l => l.text)).toContain('spec PR #97 · CI pending')
  expect(await ui.find({ type: 'Button', key: 'merge-spec:90-invoices' })).toBeUndefined() // CI still runs
  await ui.press({ key: 'merge-spec:93-tags-v2' })
  await settle(() => w.runs.some(r => r.argv[1] === 'merge-spec'))
  expect(w.runs.find(r => r.argv[1] === 'merge-spec')?.stdin).toBe('{"slug":"93-tags-v2"}')
  await ui.unmount()
})

test('merge PR asks merge-pr again while it says again, as the person\'s approval, and logs nothing on success', async ($, on) => {
  const w = world(on, { rows: [DONE] })
  w.pipeline = PIPELINE
  w.actionOuts['merge-pr'] = [
    { ok: true, again: true, shape: '', result: { slug: '83-search', merged: false, step: 'checks', reason: 'CI pending: test' } },
    { ok: true, shape: '', result: { slug: '83-search', merged: true } },
  ]
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await openPane($)
  await ui.press({ key: 'merge-pr:83-search' })
  await settle(() => w.runs.filter(r => r.argv[1] === 'merge-pr').length >= 2)
  const calls = w.runs.filter(r => r.argv[1] === 'merge-pr')
  expect(calls.length).toBe(2)
  expect(JSON.parse(calls[0]?.stdin ?? '{}')).toEqual({ slug: '83-search', approvedByPerson: true, callSeconds: 120 })
  expect(w.logs).toEqual([])
  // "merging…" stays until the pipeline no longer lists the PR as open.
  expect((await ui.find({ type: 'Text', text: /merging/ }))?.text).toBe('  merging…')
  w.pipeline = { ...PIPELINE, openPrs: [] }
  await clock.advance(60_000)
  expect(await ui.find({ type: 'Text', text: /merging/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'merge-pr:83-search' })).toBeUndefined()
  // A merge-pr that stops (red CI) shows its step and reason, and the button comes back.
  w.actionOuts['merge-pr'] = [{ ok: true, shape: '', result: { slug: '83-search', merged: false, step: 'checks', reason: 'failed checks: test' } }]
  w.pipeline = PIPELINE
  await clock.advance(60_000)
  await ui.press({ key: 'merge-pr:83-search' })
  await settle(() => w.runs.filter(r => r.argv[1] === 'merge-pr').length >= 3)
  expect((await ui.find({ type: 'Text', text: /failed checks/ }))?.text).toBe('  tdd-flow merge-pr: checks - failed checks: test')
  expect(await ui.find({ type: 'Button', key: 'merge-pr:83-search' })).toBeDefined()
  await ui.unmount()
})

test('start autopilot runs the autopilot skill with --merge, and is not offered while one runs', async ($, on) => {
  const w = world(on, { rows: [] })
  w.pipeline = PIPELINE
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await openPane($)
  await ui.press({ key: 'autopilot:' })
  await settle(() => w.ran.length > 0)
  expect(w.ran).toEqual([{ command: 'tdd-flow:autopilot', args: '--merge' }])
  expect((await ui.find({ type: 'Text', text: /starting autopilot/ }))?.text).toBe('starting autopilot…')
  w.pipeline = { ...PIPELINE, autopilotRunning: true }
  await clock.advance(60_000)
  expect(await ui.find({ type: 'Button', key: 'autopilot:' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^autopilot running$/ }))?.text).toBe('autopilot running')
  // Nothing in wave 1 can start: no button either.
  w.pipeline = { ...PIPELINE, queue: PIPELINE.queue.filter(q => q.why !== '') }
  await clock.advance(60_000)
  expect(await ui.find({ type: 'Button', key: 'autopilot:' })).toBeUndefined()
  await ui.unmount()
})

// ---------- queue reorder buttons (AC-7, AC-8) ----------

const Q = (slug: string, wave: number, why = '') => ({ slug, title: slug.toUpperCase(), wave, why })

test('AC-7: queued specs of wave 1 get top / up / down buttons by position; specs waiting on a dependency get none', async ($, on) => {
  const w = world(on, { rows: [] })
  w.pipeline = { ...PIPELINE, queue: [Q('a', 1), Q('b', 1), Q('c', 2, 'depends on a (queued)'), Q('d', 2, 'depends on a (queued)')] }
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await openPane($)
  expect((await ui.findAll({ type: 'Text', text: /○ / })).map(t => t.text)).toEqual(['1 ○ a A', '  ○ b B', '2 ○ c C', '  ○ d D'])
  const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key ?? '').filter(k => k.startsWith('queue-'))
  expect(keys).toEqual(['queue-down:a', 'queue-top:b', 'queue-up:b'])
  // A spec alone in wave 1 has no reorder button.
  w.pipeline = { ...PIPELINE, queue: [Q('a', 1), Q('c', 2, 'depends on a (queued)')] }
  await clock.advance(60_000)
  expect((await ui.findAll({ type: 'Button' })).map(b => b.key ?? '').filter(k => k.startsWith('queue-'))).toEqual([])
  await ui.unmount()
})

test('AC-8: a reorder button runs queue-order once, shows moving…, shows a refusal, and can be pressed again after success', async ($, on) => {
  const w = world(on, { rows: [] })
  w.pipeline = { ...PIPELINE, queue: [Q('a', 1), Q('b', 1), Q('c', 1)] }
  const clock = mock.clock(on)
  await $.session.start(SESSION)
  await clock.advance(1)
  const ui = await openPane($)
  const calls = () => w.runs.filter(r => r.argv[1] === 'queue-order')
  // Refusal: the CLI's error line is shown and the button stays.
  w.actionOuts['queue-order'] = [{ ok: false, shape: '', error: 'b is not in wave 1\nmore' }]
  await ui.press({ key: 'queue-top:b' })
  await settle(() => calls().length > 0)
  expect(JSON.parse(calls()[0]?.stdin ?? '{}')).toEqual({ action: 'top', slug: 'b' })
  expect((await ui.find({ type: 'Text', text: /is not in wave 1/ }))?.text).toBe('  tdd-flow queue-order: b is not in wave 1')
  expect(await ui.find({ type: 'Button', key: 'queue-top:b' })).toBeDefined()
  // In flight: moving… instead of the button, a second press starts no second call.
  w.actionOuts['queue-order'] = [{ ok: true, shape: '', result: {} }]
  w.isQueueHeld = true
  const pressing = ui.press({ key: 'queue-down:b' })
  await settle(() => calls().length > 1)
  expect(calls().length).toBe(2)
  expect(JSON.parse(calls()[1]?.stdin ?? '{}')).toEqual({ action: 'down', slug: 'b' })
  expect((await ui.find({ type: 'Text', text: /moving…/ }))?.text).toBe('  moving…')
  expect(await ui.find({ type: 'Button', key: 'queue-down:b' })).toBeUndefined()
  w.isQueueHeld = false
  w.releaseQueueOrder()
  await pressing
  expect(calls().length).toBe(2)
  // After success the press is not kept: the pipeline read that follows shows the new order and the button is back.
  w.pipeline = { ...PIPELINE, queue: [Q('a', 1), Q('c', 1), Q('b', 1)] }
  await clock.advance(60_000)
  expect(await ui.find({ type: 'Text', text: /moving…/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'queue-up:b' })).toBeDefined()
  await ui.press({ key: 'queue-up:b' })
  await settle(() => calls().length > 2)
  expect(calls().length).toBe(3)
  expect(JSON.parse(calls()[2]?.stdin ?? '{}')).toEqual({ action: 'up', slug: 'b' })
  await ui.unmount()
})
