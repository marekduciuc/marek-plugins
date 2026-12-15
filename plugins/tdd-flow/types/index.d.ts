// State contract of the tdd-flow status pane (hooks/register.tsx): the values it keeps in $.state.

/** A blocked run's question for the user, as `tdd-flow run-report` recorded it. */
export type Decision = { id: string; question: string; recommendation: string; options: string[]; tasks: string[] }

/** One row of `tdd-flow status`: a spec with a worktree or a run file. */
export type StatusRow = {
  slug: string
  /** running, starting (session not working yet, at most 90 s), blocked, stalled, queued or done. */
  status: string
  done: number | null
  total: number | null
  current: string
  prUrl: string
  details: string
  attach: string
  /** Branches this spec's branch is predicted to conflict with: other slugs, or the base (`origin/main`). */
  conflicts?: string[]
  /** Why a stalled session waits, when a hook saw it: permission, question, idle, limit, error or ended. */
  waiting?: string
  /** What it waits for, e.g. the command that needs permission. */
  waitingDetail?: string
  decision?: Decision
  task: string
  phase: string
  /** The Source of the spec when it is a URL, else the first issue URL it names; empty when there is none. */
  issueUrl: string
  title: string
  session: string
  sessionState: string
  at: string
  /** Position of the open task in tasks.md, from 1; null when every task is ticked or there is no task list. */
  position: number | null
  /** The number of `/issues/<n>` in `issueUrl`, of `/pull/<n>` in `prUrl`; null when the URL has none. */
  issueNumber: number | null
  prNumber: number | null
}

/** The last `tdd-flow status` result, or the error of the last failed call (rows kept from before). */
export type StatusSnapshot = { rows: StatusRow[]; error: string }

/** A decision answered from the pane, shown as "answer sent" until the spec runs again. */
export type SentAnswer = { slug: string; id: string }

/** What a pane button runs: `tdd-flow restart`, `approve`, `merge-spec`, `merge-pr`, or the autopilot skill. */
export type ActionKind = 'restart' | 'approve' | 'merge-spec' | 'merge-pr' | 'autopilot' | 'queue-top' | 'queue-up' | 'queue-down'

/**
 * A button press: in flight (`running`), done until the next status or pipeline no longer offers the button (`sent`),
 * or refused (`failed`, with the CLI's error line). `at`: when it got this state ($.clock.now), so a lost one expires.
 * `slug` is '' for the autopilot.
 */
export type ActionState = { slug: string; kind: ActionKind; state: 'running' | 'sent' | 'failed'; error: string; at: number }

/** An approved spec that has not started, from `tdd-flow pipeline`: its wave and why it waits ('' when it can start). */
export type QueueEntry = { slug: string; title: string; wave: number; why: string }

/** A spec that waits for the person: a draft to approve, or an open `spec/<slug>` PR to merge (`checks`: pass, pending, fail, none). */
export type AwaitingSpec = {
  slug: string
  title: string
  kind: 'draft' | 'spec-pr'
  tasks: number
  dependsOn: string[]
  openQuestions: number
  prNumber: number | null
  prUrl: string
  checks: string
}

/** The last `tdd-flow pipeline` result, or the error of the last failed call (data kept from before). */
export type PipelineSnapshot = {
  queue: QueueEntry[]
  skipped: { slug: string; why: string }[]
  awaiting: AwaitingSpec[]
  /** Open `feature/<slug>` PRs: a done spec's row gets the merge PR button. */
  openPrs: { slug: string; prNumber: number; prUrl: string }[]
  autopilotRunning: boolean
  error: string
}

/** A Workflow started in this session that has not sent its task notification yet. */
export type SessionWorkflow = { taskId: string; name: string; feature: string; startedAt: number }

declare module 'claude-code' {
  interface PluginState {
    'tdd-flow': {
      status: Shaped<StatusSnapshot | null>
      isClosed: boolean
      sent: Shaped<SentAnswer[]>
      actions: Shaped<ActionState[]>
      pipeline: Shaped<PipelineSnapshot | null>
      workflows: Shaped<SessionWorkflow[]>
    }
  }
}
