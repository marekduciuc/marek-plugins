// tdd-flow status pane: every spec of the repo beside the chat (`tdd-flow status`, every 10 s), the workflows this
// session started, decisions, restart, open-session and merge PR on the spec rows; below them the queue and the specs
// awaiting the person (`tdd-flow pipeline`, every 60 s while the pane is open) with approve, merge and start autopilot.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderViewport, ThemeKey } from 'claude-code'

import type { ActionKind, ActionState, AwaitingSpec, PipelineSnapshot, QueueEntry, StatusRow, StatusSnapshot } from '../types'

const PANE = 'tdd-status'
const TITLE = 'tdd-flow'
const POLL_MS = 10_000
/** `tdd-flow pipeline` calls gh: once a minute, and only while the pane is open. */
const PIPELINE_POLL_MS = 60_000
const CLI_TIMEOUT_MS = 30_000
/** How long each button's command may take (`approve` pushes and opens a PR; `restart` waits for `claude --bg`). */
const ACTION_TIMEOUT_MS: Record<ActionKind, number> = {
  restart: 60_000,
  approve: 120_000,
  'merge-spec': 120_000,
  // merge-pr returns `again` while CI runs: the pane asks again, up to this long in all.
  'merge-pr': 30 * 60_000,
  autopilot: 120_000,
  'queue-top': 30_000,
  'queue-up': 30_000,
  'queue-down': 30_000,
}
/** One merge-pr call waits for CI this long before it returns `again`. */
const MERGE_CALL_SECONDS = 120
/** `tdd-flow open-session` can wait on the macOS Automation consent dialog, once per terminal app. */
const OPEN_TIMEOUT_MS = 120_000
/** The fullscreen layout docks a pane beside the transcript from this width; below it an unasked pane lands inline. */
const DOCK_COLUMNS = 110
const ANSWER_SKILL = 'tdd-flow:answer-decision'
const AUTOPILOT_SKILL = 'tdd-flow:autopilot'

// Change a shape tag when the value's fields change: a reload then reads what the old code stored as the initial.
const status = atom({ plugin: 'tdd-flow', key: 'status' } as const, null, { shape: 'status-2' })
const isClosed = atom({ plugin: 'tdd-flow', key: 'isClosed' } as const, false)
const sent = atom({ plugin: 'tdd-flow', key: 'sent' } as const, [], { shape: 'sent-1' })
const actions = atom({ plugin: 'tdd-flow', key: 'actions' } as const, [], { shape: 'actions-1' })
const pipeline = atom({ plugin: 'tdd-flow', key: 'pipeline' } as const, null, { shape: 'pipeline-1' })
const workflows = atom({ plugin: 'tdd-flow', key: 'workflows' } as const, [], { shape: 'workflows-1' })

/** Display order and colour per kind of row; a blocked row with a decision is its own kind. */
const KINDS: readonly { kind: string; color: ThemeKey }[] = [
  { kind: 'decision', color: 'permission' },
  { kind: 'blocked', color: 'error' },
  { kind: 'stalled', color: 'warning' },
  { kind: 'starting', color: 'suggestion' },
  { kind: 'running', color: 'suggestion' },
  { kind: 'queued', color: 'inactive' },
  { kind: 'done', color: 'success' },
]
const kindOf = (row: StatusRow): string => (row.decision ? 'decision' : row.status)
const rankOf = (row: StatusRow): number => {
  const i = KINDS.findIndex(k => k.kind === kindOf(row))
  return i < 0 ? KINDS.length : i
}
const colorOf = (row: StatusRow): ThemeKey => KINDS.find(k => k.kind === kindOf(row))?.color ?? 'subtle'
/** Started or working: a session is (about to be) on it. */
const isRunning = (row: StatusRow): boolean => ['starting', 'running'].includes(row.status)
const isActive = (row: StatusRow): boolean => isRunning(row) || ['blocked', 'stalled'].includes(row.status)
/**
 * A blocked row without a decision or a stalled row: what `tdd-flow restart` takes. Not a session that waits for a
 * permission or an answer (a restart would throw its work away: attach instead) or stands at the usage limit.
 */
const isRestartable = (row: StatusRow): boolean =>
  !row.decision && ['blocked', 'stalled'].includes(row.status) && !['permission', 'question', 'limit'].includes(row.waiting ?? '')

/** Cuts `text` to `width` cells with an ellipsis. */
const fit = (text: string, width: number): string =>
  text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`
const firstLine = (text: string): string => text.split('\n')[0] ?? ''
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const cli = ($: EngineInterface): string => `${$.plugin.root}/bin/tdd-flow`

/** `5/10 done · T-6 title`; the open task's position goes after its id when the id's number is not that position. */
function progressLine(row: StatusRow): string {
  if (row.total === null) return '–'
  const open = row.current.match(/^([A-Z]+-(\d+)[a-z]*)(?: (.*))?$/)
  const current = open && row.position !== null && Number(open[2]) !== row.position
    ? `${open[1]} (task ${row.position})${open[3] ? ` ${open[3]}` : ''}`
    : row.current
  return `${row.done}/${row.total} done${current ? ` · ${current}` : ''}`
}

/** `issue #25` / `PR #24`; without a number, the word and the URL's last path part. */
function linkLabel(word: string, url: string, num: number | null): string {
  return num !== null ? `${word} #${num}` : `${word} ${url.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() ?? ''}`
}

/** The feature a Workflow call works on: its `args` slug, or `args.feature`. */
function featureOf(args: unknown): string {
  if (typeof args === 'string') {
    if (!args.trim().startsWith('{')) return args.trim()
    try {
      return featureOf(JSON.parse(args))
    } catch {
      return ''
    }
  }
  if (args && typeof args === 'object' && 'feature' in args && typeof args.feature === 'string') return args.feature
  return ''
}

// What the drawing sites last said about the layout: whether a pane opened unasked would dock as a sidebar.
let viewport: RenderViewport | undefined

/** The main checkout's root when the session is in a git repo with `.tdd-flow/`, else null. */
async function specRoot($: EngineInterface): Promise<string | null> {
  const repo = await $.session.repo()
  if (!repo) return null
  return (await $.fs.exists(`${repo.root}/.tdd-flow`)) ? repo.root : null
}

/** Runs `tdd-flow status`; a failure keeps the rows of the last good call and says why in `error`. */
async function runStatus($: EngineInterface, root: string, isPaneOpen: boolean, prev: StatusSnapshot | null): Promise<StatusSnapshot> {
  const kept = prev?.rows ?? []
  try {
    const ran = await $.process.run([cli($), 'status'], {
      cwd: root,
      stdin: JSON.stringify(isPaneOpen ? { pane: true } : {}),
      timeoutMs: CLI_TIMEOUT_MS,
    })
    const out = JSON.parse(ran.stdout) as { ok: boolean; result?: { rows: StatusRow[] }; error?: string }
    if (out.ok && out.result) return { rows: out.result.rows, error: '' }
    return { rows: kept, error: `tdd-flow status: ${out.error ?? `exit ${ran.exitCode}`}` }
  } catch (err) {
    return { rows: kept, error: `tdd-flow status failed: ${errorText(err)}` }
  }
}

/** Runs `tdd-flow pipeline`; a failure keeps the data of the last good call and says why in `error`. */
async function runPipeline($: EngineInterface, root: string, prev: PipelineSnapshot | null): Promise<PipelineSnapshot> {
  const kept: PipelineSnapshot = prev ?? { queue: [], skipped: [], awaiting: [], openPrs: [], autopilotRunning: false, error: '' }
  try {
    const ran = await $.process.run([cli($), 'pipeline'], { cwd: root, stdin: '{}', timeoutMs: CLI_TIMEOUT_MS })
    const out = JSON.parse(ran.stdout) as { ok: boolean; result?: Omit<PipelineSnapshot, 'error'>; error?: string }
    if (out.ok && out.result) return { ...out.result, error: '' }
    return { ...kept, error: `tdd-flow pipeline: ${firstLine(out.error ?? `exit ${ran.exitCode}`)}` }
  } catch (err) {
    return { ...kept, error: `tdd-flow pipeline failed: ${firstLine(errorText(err))}` }
  }
}

/** Reads the pipeline into its atom (only when it changed), while the pane is open or when `isForced`. */
async function refreshPipeline($: EngineInterface, isForced = false): Promise<void> {
  const root = await specRoot($)
  if (root === null) return
  const isOpen = (await $.ui.panes()).some(p => p.id === PANE && p.isPlaced)
  if (!isOpen && !isForced) return
  const prev = await read($, pipeline)
  const next = await runPipeline($, root, prev)
  if (JSON.stringify(next) !== JSON.stringify(prev)) await update($, pipeline, () => next)
  await pruneActions($)
}

/** Whether the pane still offers the button of `action`, by the latest status and pipeline. */
function isOffered(action: ActionState, rows: StatusRow[], pipe: PipelineSnapshot | null): boolean {
  switch (action.kind) {
    case 'restart':
      return rows.some(r => r.slug === action.slug && isRestartable(r))
    case 'approve':
      return pipe?.awaiting.some(a => a.slug === action.slug && a.kind === 'draft') ?? true
    case 'merge-spec':
      return pipe?.awaiting.some(a => a.slug === action.slug && a.kind === 'spec-pr') ?? true
    case 'merge-pr':
      return pipe?.openPrs.some(p => p.slug === action.slug) ?? true
    case 'queue-top':
    case 'queue-up':
    case 'queue-down':
      // A reorder that went through is done; a refusal stays while the spec is queued.
      return action.state !== 'sent' && (pipe?.queue.some(q => q.slug === action.slug) ?? true)
    case 'autopilot':
      return !(pipe?.autopilotRunning ?? false)
  }
}

/**
 * A press stays "…ing" while its command runs (a lost answer expires after the command's timeout), then until the
 * status or pipeline no longer offers its button; a refusal's error stays while the button is offered.
 */
async function pruneActions($: EngineInterface): Promise<void> {
  const rows = (await read($, status))?.rows ?? []
  const pipe = await read($, pipeline)
  const now = await $.clock.now()
  const isKept = (a: ActionState): boolean =>
    a.state === 'failed'
      ? isOffered(a, rows, pipe)
      : now - a.at <= ACTION_TIMEOUT_MS[a.kind] && (a.state === 'running' || isOffered(a, rows, pipe))
  if (!(await read($, actions)).every(isKept)) await update($, actions, list => list.filter(isKept))
}

/** One timer tick: new status into the atom (only when it changed), answered decisions, auto-open, status line. */
async function refresh($: EngineInterface): Promise<void> {
  const root = await specRoot($)
  if (root === null) return
  const pane = (await $.ui.panes()).find(p => p.id === PANE)
  const closedByPerson = await read($, isClosed)
  const prev = await read($, status)
  const snapshot = await runStatus($, root, pane?.isPlaced === true, prev)
  if (JSON.stringify(snapshot) !== JSON.stringify(prev)) await update($, status, () => snapshot)
  const { rows } = snapshot

  // "answer sent" stays until the spec runs again (or its row is gone).
  const answered = await read($, sent)
  const waiting = answered.filter(s => rows.some(r => r.slug === s.slug && !isRunning(r)))
  if (waiting.length !== answered.length) await update($, sent, list => list.filter(s => waiting.some(w => w.slug === s.slug)))

  await pruneActions($)

  const docks = viewport?.isFullscreen === true && viewport.columns >= DOCK_COLUMNS
  if (!pane && !closedByPerson && docks && rows.some(isActive)) await $.ui.open({ id: PANE, title: TITLE })

  const running = rows.filter(isRunning).length
  const decisions = rows.filter(r => r.decision).length
  $.ui.status(!pane && running + decisions > 0 ? `tdd-flow: ${running} running, ${decisions} waiting` : undefined)
  if (pane && (await read($, workflows)).length > 0) $.ui.invalidate('ui.render') // minutes running
}

/** Writes an error no tick could record into the snapshot, so the pane shows it as its one dim line. */
async function showError($: EngineInterface, err: unknown): Promise<void> {
  const error = `tdd-flow status pane: ${errorText(err)}`
  await update($, status, prev => ({ rows: prev?.rows ?? [], error })).catch(() => $.ui.log(error))
}

/** Runs a tdd-flow skill in this session; where the command is not listed, asks the model for it as the person's prompt. */
async function runSkill($: EngineInterface, skill: string, args: string): Promise<void> {
  const isListed = (await $.command.list()).some(c => c.name === skill)
  try {
    if (!isListed) throw new Error(`${skill} is not listed`)
    await $.command.run({ command: skill, args })
  } catch {
    // The engine refuses a plugin prompt that starts with "/", so the fallback asks the model to run the skill.
    await $.prompt.submit({ text: `Run the ${skill} skill with these arguments: ${args}`, asUser: true })
  }
}

/** Answers a decision through the answer-decision skill in this session; the row says "answer sent" meanwhile. */
async function answer($: EngineInterface, slug: string, id: string, text: string): Promise<void> {
  const reply = text.replace(/\s+/g, ' ').trim()
  if (!reply) return
  await update($, sent, list => [...list.filter(s => s.slug !== slug), { slug, id }])
  try {
    await runSkill($, ANSWER_SKILL, `${slug} ${id} ${reply}`)
  } catch (err) {
    await update($, sent, list => list.filter(s => s.slug !== slug))
    $.ui.log(`tdd-flow: the answer to ${slug} ${id} was not sent: ${errorText(err)}`)
  }
}

type CliOut = { ok: boolean; again?: boolean; error?: string; result?: { merged?: boolean; step?: string; reason?: string } }

/**
 * Runs a button's work with its row saying "…ing" meanwhile: `work` resolves to '' when it went through, else the
 * error line the row shows. A second press while one runs is ignored. The status and pipeline are read again after.
 */
async function runAction($: EngineInterface, kind: ActionKind, slug: string, work: (root: string) => Promise<string>): Promise<void> {
  if ((await read($, actions)).some(a => a.kind === kind && a.slug === slug && a.state === 'running')) return
  const set = async (state: ActionState['state'], error = ''): Promise<unknown> => {
    const at = await $.clock.now()
    return update($, actions, list => [...list.filter(a => !(a.kind === kind && a.slug === slug)), { slug, kind, state, error, at }])
  }
  await set('running')
  try {
    const root = await specRoot($)
    if (root === null) throw new Error('no git repo with .tdd-flow/')
    const error = await work(root)
    await set(error ? 'failed' : 'sent', error)
  } catch (err) {
    await set('failed', `tdd-flow ${kind} failed: ${firstLine(errorText(err))}`)
  }
  await refresh($).catch(err => showError($, err))
  await refreshPipeline($).catch(err => showError($, err))
}

/** One `tdd-flow <command>` call with a JSON input. */
async function callCli($: EngineInterface, root: string, command: string, input: object, timeoutMs: number): Promise<CliOut & { exitCode: number }> {
  const ran = await $.process.run([cli($), command], { cwd: root, stdin: JSON.stringify(input), timeoutMs })
  return { ...(JSON.parse(ran.stdout) as CliOut), exitCode: ran.exitCode }
}

/** A CLI command a button runs once: restart, approve, merge-spec. A merge-spec note (the base not fast-forwarded) is logged. */
async function runOnce($: EngineInterface, kind: 'restart' | 'approve' | 'merge-spec', slug: string): Promise<void> {
  await runAction($, kind, slug, async root => {
    const out = await callCli($, root, kind, { slug }, ACTION_TIMEOUT_MS[kind])
    if (!out.ok) return `tdd-flow ${kind}: ${firstLine(out.error ?? `exit ${out.exitCode}`)}`
    if (out.result?.reason) $.ui.log(`tdd-flow ${kind} ${slug}: ${firstLine(out.result.reason)}`)
    return ''
  })
}

/** top / up / down on a queued spec: `tdd-flow queue-order {action, slug}`. */
async function queueOrder($: EngineInterface, action: 'top' | 'up' | 'down', slug: string): Promise<void> {
  await runAction($, `queue-${action}`, slug, async root => {
    const out = await callCli($, root, 'queue-order', { action, slug }, ACTION_TIMEOUT_MS[`queue-${action}`])
    return out.ok ? '' : `tdd-flow queue-order: ${firstLine(out.error ?? `exit ${out.exitCode}`)}`
  })
}

/** merge PR: `tdd-flow merge-pr {approvedByPerson}`, asked again while it says `again` (CI runs, base synced). */
async function mergePr($: EngineInterface, slug: string): Promise<void> {
  await runAction($, 'merge-pr', slug, async root => {
    const end = (await $.clock.now()) + ACTION_TIMEOUT_MS['merge-pr']
    for (;;) {
      const out = await callCli($, root, 'merge-pr', { slug, approvedByPerson: true, callSeconds: MERGE_CALL_SECONDS }, (MERGE_CALL_SECONDS + 60) * 1000)
      if (!out.ok) return `tdd-flow merge-pr: ${firstLine(out.error ?? `exit ${out.exitCode}`)}`
      if (out.result?.merged) return ''
      if (!out.again || (await $.clock.now()) > end) return `tdd-flow merge-pr: ${out.result?.step ?? ''} - ${firstLine(out.result?.reason ?? 'not merged')}`
    }
  })
}

/** start autopilot: the autopilot skill with --merge in this session. */
async function startAutopilot($: EngineInterface): Promise<void> {
  await runAction($, 'autopilot', '', async () => {
    await runSkill($, AUTOPILOT_SKILL, '--merge')
    return ''
  })
}

/**
 * Runs `tdd-flow open-session`: the tab of iTerm2 or Terminal where the session is attached comes to the front, else a
 * new one attaches. Success shows as that terminal; only a failure is logged.
 */
async function openSession($: EngineInterface, attach: string): Promise<void> {
  try {
    const ran = await $.process.run([cli($), 'open-session'], { stdin: JSON.stringify({ attach }), timeoutMs: OPEN_TIMEOUT_MS })
    const out = JSON.parse(ran.stdout) as { ok: boolean; error?: string }
    if (!out.ok) $.ui.log(`tdd-flow: open ${attach}: ${firstLine(out.error ?? `exit ${ran.exitCode}`)}`)
  } catch (err) {
    $.ui.log(`tdd-flow: open ${attach} failed: ${firstLine(errorText(err))}`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // Background sessions (the autopilot's) and -p runs have nobody to show a pane to.
    if (!e.isInteractive) return next(e)
    await $.command.register({ name: 'tdd-status', description: 'Show the tdd-flow status pane: every spec of this repo and its waiting decisions' })
    const tick = (): void => {
      refresh($).catch(err => showError($, err))
    }
    $.clock.after(1, tick)
    $.clock.every(POLL_MS, tick)
    $.clock.every(PIPELINE_POLL_MS, () => {
      refreshPipeline($).catch(err => showError($, err))
    })
    return next(e)
  })

  on('command.run', { command: 'tdd-status' }, async $ => {
    await update($, isClosed, () => false)
    await $.ui.open({ id: PANE, title: TITLE, focus: true })
    await refresh($).catch(err => showError($, err))
    await refreshPipeline($, true).catch(err => showError($, err))
    return { text: 'tdd-flow status pane opened.' }
  })

  // A pane the person closed stays closed until /tdd-status.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') await update($, isClosed, () => true)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Workflow' }, async ($, e, next) => {
    const ran = await next(e)
    const launched = ran.isError || ran.deny !== undefined ? undefined : (ran.result as { taskId?: unknown; workflowName?: unknown })
    if (launched && typeof launched.taskId === 'string') {
      const taskId = launched.taskId
      const name = typeof launched.workflowName === 'string' ? launched.workflowName : e.name ?? 'workflow'
      const run = { taskId, name, feature: featureOf(e.args), startedAt: await $.clock.now() }
      await update($, workflows, list => [...list.filter(w => w.taskId !== taskId), run])
    }
    return ran
  }).catch(($, e, next) => next(e))

  // A workflow's task notification names its task id: the workflow has ended.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') {
      const list = await read($, workflows)
      if (list.some(w => e.text.includes(w.taskId))) await update($, workflows, all => all.filter(w => !e.text.includes(w.taskId)))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  const seeViewport = (seen: RenderViewport | undefined): void => {
    if (seen?.isFullscreen !== undefined) viewport = seen
  }
  on('ui.render', { component: 'PromptHint' }, ($, e, next) => {
    seeViewport(e.viewport)
    return next(e)
  })
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    seeViewport(e.viewport)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const elements = $.ui.resolve(e)
    const { Box, Text, Button, Link } = elements
    const Input = 'Input' in elements ? elements.Input : undefined
    const cols = Math.max(20, e.props.bodyColumns)
    const snapshot = await read($, status)
    const answered = await read($, sent)
    const pressed = await read($, actions)
    const pipe = await read($, pipeline)
    const flows = await read($, workflows)
    const now = await $.clock.now()
    const rows = [...(snapshot?.rows ?? [])].sort((a, b) => rankOf(a) - rankOf(b))
    const firstDecision = rows.find(r => r.decision)?.slug

    const meta = (row: StatusRow) => {
      const parts = [
        row.phase ? <Text>{row.phase}</Text> : null,
        row.issueUrl ? <Link href={row.issueUrl} label={linkLabel('issue', row.issueUrl, row.issueNumber)} /> : null,
        row.prUrl ? <Link href={row.prUrl} label={linkLabel('PR', row.prUrl, row.prNumber)} /> : null,
        row.attach ? <Text>{row.attach}</Text> : null,
      ].filter(part => part !== null)
      if (parts.length === 0) return null
      return (
        <Box flexDirection="row" columnGap={1}>
          <Text dimColor wrap="truncate-end">
            {'  '}
            {parts.flatMap((part, i) => (i === 0 ? [part] : [' · ', part]))}
          </Text>
          {row.attach ? <Button key={`copy:${row.slug}`} label="copy" onPress={press => void $.ui.copy({ text: row.attach, surface: press.surface })} /> : null}
          {row.attach ? <Button key={`open:${row.slug}`} label="open" onPress={() => void openSession($, row.attach)} /> : null}
        </Box>
      )
    }

    const decisionBlock = (row: StatusRow) => {
      const d = row.decision
      if (!d) return null
      const isSent = answered.some(s => s.slug === row.slug && s.id === d.id)
      const hotkeys = row.slug === firstDecision
      return (
        <Box flexDirection="column" paddingLeft={2}>
          <Text wrap="wrap">{`${d.id}: ${d.question}`}</Text>
          {d.tasks.length > 0 ? <Text dimColor>{`Blocks ${d.tasks.join(', ')}`}</Text> : null}
          <Text dimColor wrap="wrap">{`Recommendation: ${d.recommendation}`}</Text>
          {isSent ? (
            <Text color="success">answer sent</Text>
          ) : (
            <Box flexDirection="column">
              {d.options.map((option, i) => (
                <Button
                  key={`option:${row.slug}:${i}`}
                  label={option}
                  {...(hotkeys && i < 9 ? { hotkey: String(i + 1) } : {})}
                  onPress={() => void answer($, row.slug, d.id, option)}
                />
              ))}
              <Button key={`recommendation:${row.slug}`} label="use recommendation" variant="primary" onPress={() => void answer($, row.slug, d.id, d.recommendation)} />
              {Input ? (
                <Input key={`answer:${row.slug}`} placeholder="or type your own answer" submitLabel="send" onSubmit={value => void answer($, row.slug, d.id, value)} />
              ) : null}
            </Box>
          )}
        </Box>
      )
    }

    /** A button with its press state: "…ing" while it runs (and until its effect shows), its error line after a refusal. */
    const actionButton = (kind: ActionKind, slug: string, label: string, busy: string, onPress: () => void, indent = 2) => {
      const a = pressed.find(x => x.kind === kind && x.slug === slug)
      const pad = ' '.repeat(indent)
      if (a && a.state !== 'failed') return <Text color="suggestion">{`${pad}${busy}`}</Text>
      return (
        <Box flexDirection="column">
          {a ? <Text color="error" wrap="truncate-end">{`${pad}${a.error}`}</Text> : null}
          <Box flexDirection="row" paddingLeft={indent}>
            <Button key={`${kind}:${slug}`} label={label} onPress={onPress} />
          </Box>
        </Box>
      )
    }

    const restartBlock = (row: StatusRow) =>
      isRestartable(row) ? actionButton('restart', row.slug, 'restart', 'restarting…', () => void runOnce($, 'restart', row.slug)) : null

    // A done spec whose PR is still open: the person merges it from here.
    const mergePrBlock = (row: StatusRow) =>
      row.status === 'done' && pipe?.openPrs.some(p => p.slug === row.slug)
        ? actionButton('merge-pr', row.slug, 'merge PR', 'merging…', () => void mergePr($, row.slug))
        : null

    const specRow = (row: StatusRow) => {
      const word = kindOf(row)
      const why = !row.decision && ['blocked', 'stalled'].includes(row.status) && row.details ? firstLine(row.details) : ''
      const clash = row.conflicts?.length ? `conflicts with ${row.conflicts.join(', ')}` : ''
      // The title is the label; the slug follows, dim, only where both fit (and alone when there is no title).
      const room = cols - word.length - 3
      const label = row.title || row.slug
      const withSlug = row.title !== '' && row.title.length + 1 + row.slug.length <= room
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text wrap="truncate-end">
              <Text color={colorOf(row)}>●</Text>
              {` ${fit(label, room)}`}
              {withSlug ? <Text dimColor>{` ${row.slug}`}</Text> : null}
            </Text>
            <Text color={colorOf(row)}>{word}</Text>
          </Box>
          <Text dimColor wrap="truncate-end">{`  ${progressLine(row)}`}</Text>
          {meta(row)}
          {clash ? <Text dimColor wrap="truncate-end">{`  ${clash}`}</Text> : null}
          {why ? <Text color={colorOf(row)} wrap="truncate-end">{`  ${why}`}</Text> : null}
          {restartBlock(row)}
          {mergePrBlock(row)}
          {decisionBlock(row)}
        </Box>
      )
    }

    // Lower part: two columns side by side at every width, the queue left, what awaits the person right.
    const half = Math.max(10, Math.floor((cols - 3) / 2))

    // Reorder buttons only inside wave 1 (specs that can start), and only the moves that change something.
    const reorderButtons = (p: PipelineSnapshot, i: number) => {
      const q = p.queue[i]
      if (!q || q.wave !== 1) return null
      const wave1 = p.queue.filter(x => x.wave === 1).length
      if (wave1 < 2) return null
      const moves: ('top' | 'up' | 'down')[] = []
      if (i > 0) moves.push('top', 'up')
      if (i < wave1 - 1) moves.push('down')
      return moves.map(m => actionButton(`queue-${m}`, q.slug, m, 'moving…', () => void queueOrder($, m, q.slug), 2))
    }

    const queueEntry = (q: QueueEntry, isFirstOfWave: boolean, buttons: JSX.Element[] | null = null) => (
      <Box flexDirection="column">
        <Text wrap="truncate-end">
          {isFirstOfWave ? <Text bold>{String(q.wave).padEnd(2)}</Text> : '  '}
          <Text color={q.why ? 'inactive' : 'suggestion'}>○</Text>
          {` ${q.slug}`}
          {q.title ? <Text dimColor>{` ${q.title}`}</Text> : null}
        </Text>
        {q.why ? <Text dimColor wrap="truncate-end">{`    ${q.why}`}</Text> : null}
        {buttons}
      </Box>
    )

    const queueColumn = (p: PipelineSnapshot) => {
      const canStart = !p.autopilotRunning && p.queue.some(q => q.why === '')
      return (
        <Box flexDirection="column" width={half}>
          <Text bold>Queue</Text>
          {canStart ? actionButton('autopilot', '', 'start autopilot', 'starting autopilot…', () => void startAutopilot($), 0) : null}
          {p.autopilotRunning ? <Text color="suggestion">autopilot running</Text> : null}
          {p.queue.length === 0 ? <Text dimColor>nothing queued</Text> : null}
          {p.queue.map((q, i) => queueEntry(q, i === 0 || p.queue[i - 1]?.wave !== q.wave, reorderButtons(p, i)))}
          {p.skipped.length > 0 ? <Text dimColor>skipped</Text> : null}
          {p.skipped.map(x => (
            <Text dimColor wrap="truncate-end">{`  ${x.slug} ${x.why}`}</Text>
          ))}
        </Box>
      )
    }

    const awaitingEntry = (a: AwaitingSpec) => {
      const after = a.dependsOn.length ? ` · after ${a.dependsOn.join(', ')}` : ''
      const what = a.kind === 'draft'
        ? `draft · ${a.tasks} task${a.tasks === 1 ? '' : 's'}${after}`
        : `spec PR #${a.prNumber ?? ''} · CI ${a.checks || 'unknown'}`
      const action = a.kind === 'draft'
        ? a.openQuestions > 0
          ? <Text color="warning" wrap="truncate-end">{`  ${a.openQuestions} open question${a.openQuestions === 1 ? '' : 's'}: resolve them first`}</Text>
          : actionButton('approve', a.slug, 'approve', 'approving…', () => void runOnce($, 'approve', a.slug))
        : ['pass', 'none'].includes(a.checks)
          ? actionButton('merge-spec', a.slug, 'merge', 'merging…', () => void runOnce($, 'merge-spec', a.slug))
          : null
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Text wrap="truncate-end">
            {a.slug}
            {a.title ? <Text dimColor>{` ${a.title}`}</Text> : null}
          </Text>
          <Text dimColor wrap="truncate-end">
            {'  '}
            {a.prUrl ? <Link href={a.prUrl} label={what} /> : what}
          </Text>
          {action}
        </Box>
      )
    }

    const pipelineSection = (p: PipelineSnapshot) => (
      <Box flexDirection="column">
        <Text dimColor>{'─'.repeat(cols)}</Text>
        {p.error ? <Text dimColor wrap="truncate-end">{p.error}</Text> : null}
        <Box flexDirection="row" columnGap={3}>
          {queueColumn(p)}
          <Box flexDirection="column" width={cols - 3 - half}>
            <Text bold>Awaiting you</Text>
            {p.awaiting.length === 0 ? <Text dimColor>nothing to approve or merge</Text> : null}
            {p.awaiting.map(awaitingEntry)}
          </Box>
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column">
        {snapshot?.error ? <Text dimColor wrap="truncate-end">{snapshot.error}</Text> : null}
        {flows.length > 0 ? (
          <Box flexDirection="column" marginBottom={1}>
            <Text bold>This session</Text>
            {flows.map(w => (
              <Text wrap="truncate-end">{`  ${w.name}${w.feature ? ` · ${w.feature}` : ''} · ${Math.floor((now - w.startedAt) / 60_000)} min`}</Text>
            ))}
          </Box>
        ) : null}
        {snapshot === null ? <Text dimColor>Reading tdd-flow status…</Text> : null}
        {snapshot !== null && rows.length === 0 && !snapshot.error ? <Text dimColor>No tdd-flow spec has a worktree or a run yet.</Text> : null}
        {rows.map(specRow)}
        {pipe ? pipelineSection(pipe) : null}
      </Box>
    )
  })
}
