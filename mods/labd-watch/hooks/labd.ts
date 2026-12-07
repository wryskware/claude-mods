// Pure parts of labd-watch: what a command and its output say, how long a job has
// waited, and the words of every message. No `$` here; register.ts does the calls.

import type { JobView, TrackedJob } from '../types'

/** labd's job id: `MMDD-HHMMSS-<label up to 24 of [A-Za-z0-9_-]>-<4 hex>` (labkit/store.py new_id). */
const ID_RE = /\b\d{4}-\d{6}-[A-Za-z0-9_-]{1,24}-[0-9a-f]{4}\b/g

export const TERMINAL = ['done', 'aborted', 'cancelled', 'failed', 'rejected']
/** Ended states that wake an idle main session. */
const FAILED = ['aborted', 'failed', 'rejected']
/** States in which a job is waiting, not running. `spooled`: labd has not read it from incoming/ yet. */
const WAITING = ['pending', 'preflight', 'spooled']
/** Waiting thresholds, minutes: an alert as each is crossed. */
export const WAIT_LEVELS_MIN = [20, 60, 180]
/** A job stuck this long also raises a native notification. */
export const NOTIFY_MS = 60 * 60_000
export const KEEP_MS = 14 * 24 * 3600_000

/** One labd task, as `lab status --json` prints it once LAB-GATE lands (absent today). */
export type LabTask = {
  name?: string
  state?: string
  host?: string | null
  reason?: string | null
  waiting_since?: number | null
  waited_s?: number | null
  stuck_level?: number | null
  confined?: string | boolean | null
}

/** One job row of `lab status --json` (times in epoch seconds). */
export type LabRow = {
  id: string
  kind?: string
  name?: string
  state: string
  spec?: string | null
  out?: string | null
  submitted?: number | null
  started?: number | null
  finished?: number | null
  reason?: string | null
  tasks?: LabTask[]
}

export type LabSpec = { quick?: boolean; _confined?: string; out?: string; argv?: unknown }

/** labd's `stuck` and `widened` events (brief-common.md), as read from events.jsonl. */
export type LabEvent = {
  event: string
  job?: string
  task?: string
  waited_s?: number
  level?: number
  reason?: string
  could_run_on?: string[]
  blocked_by?: string
  what?: string
}

export type Alert = {
  job: TrackedJob
  kind: 'stuck' | 'ended' | 'widened' | 'lost'
  /** Wakes an idle main session (a STUCK or FAILED alert). */
  wake: boolean
  /** Raises a native notification (stuck an hour or more). */
  notify: boolean
  text: string
}

/**
 * Which labd submit a Bash command ran, or undefined. cargo-slot.sh alone is no submit here:
 * its quick build jobs are left out by `isWatched`, even beside a real submit.
 */
export function submitKind(command: string): { isQuick: boolean } | undefined {
  const lead = String.raw`(?:^|[\s;&|(\x60/])`
  const isQuick = new RegExp(`${lead}lab\\s+quick\\b`).test(command)
  const isSubmit =
    isQuick ||
    new RegExp(`${lead}lab\\s+submit\\b`).test(command) ||
    /merge-checks\/submit\.py\b/.test(command) ||
    /\bresub\.py\b/.test(command)
  return isSubmit ? { isQuick } : undefined
}

/** Every distinct job id in a text, in order. */
export function jobIds(text: string): string[] {
  return [...new Set(text.match(ID_RE) ?? [])]
}

export function specOf(row: LabRow): LabSpec {
  try {
    const spec = JSON.parse(row.spec ?? '{}') as unknown
    return spec && typeof spec === 'object' ? (spec as LabSpec) : {}
  } catch {
    return {}
  }
}

/**
 * Whether a job a submit printed is one to watch: never a cargo-slot.sh build, and a
 * quick job only when the command itself ran `lab quick`.
 */
export function isWatched(row: LabRow, kind: { isQuick: boolean }): boolean {
  const spec = specOf(row)
  const isSlot = Array.isArray(spec.argv) && spec.argv.includes('cargo-slot')
  return !isSlot && (!spec.quick || kind.isQuick)
}

/** The lines labd printed about where a job can run (its warnings and notes). */
export function placementLines(output: string): string[] {
  return output
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^lab: (warning|note):/.test(line) || /can run only on/.test(line))
}

/** How long the job has waited without running, in ms, or undefined while it runs or has ended. */
export function waitedMs(row: LabRow, now: number): number | undefined {
  if (TERMINAL.includes(row.state)) return undefined
  if (row.tasks?.length) {
    // labd's own wait clock, per task (time since it became eligible).
    const waits = row.tasks
      .filter(t => t.state !== undefined && WAITING.includes(t.state))
      .map(t =>
        typeof t.waited_s === 'number'
          ? t.waited_s * 1000
          : typeof t.waiting_since === 'number'
            ? now - t.waiting_since * 1000
            : undefined,
      )
      .filter((w): w is number => w !== undefined)
    if (waits.length) return Math.max(0, ...waits)
    if (row.state === 'running' || row.state === 'aborting') return undefined
  }
  if (!WAITING.includes(row.state) || typeof row.submitted !== 'number') return undefined
  return Math.max(0, now - row.submitted * 1000)
}

/** labd's own stuck level for the job: the highest of its tasks'. */
export function labdLevel(row: LabRow): number {
  return Math.max(0, ...(row.tasks ?? []).map(t => t.stuck_level ?? 0))
}

export function waitLevel(ms: number): number {
  return WAIT_LEVELS_MIN.filter(min => ms >= min * 60_000).length
}

export function span(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  const rest = min % 60
  return rest ? `${h} h ${rest} min` : `${h} h`
}

/** The confinement text labd recorded for the job, from its spec or its tasks. */
export function confinement(row: LabRow): string | undefined {
  const spec = specOf(row)
  if (spec._confined) return spec._confined
  const task = row.tasks?.find(t => typeof t.confined === 'string' && t.confined)
  return typeof task?.confined === 'string' ? task.confined : undefined
}

/** What the model reads after a submit: state, reason, placement, and the tracking line. */
export function submitContext(row: LabRow, printed: string[]): string {
  const lines = [`labd-watch: job ${row.id} is ${row.state}${row.reason ? `; reason: ${row.reason}` : ''}.`]
  const confined = confinement(row)
  const placement = [...printed]
  if (confined && !placement.some(line => line.includes(confined))) placement.push(`labd recorded: ${confined}`)
  if (placement.length) lines.push(`Where labd says it can run: ${placement.join(' | ')}`)
  lines.push(`labd-watch is tracking ${row.id}; you will be told if it is stuck, and when it ends.`)
  return lines.join('\n')
}

/** The stuck alert for a job that crossed a waiting threshold or a labd stuck level. */
export function stuckAlert(job: TrackedJob, row: LabRow, waited: number, event: LabEvent | undefined): Alert {
  const reason = event?.reason || row.reason || row.tasks?.find(t => t.reason)?.reason || 'labd gives none'
  const confined = confinement(row)
  const parts = [`Job ${row.id} has waited ${span(waited)} without running (state ${row.state}). Reason: ${reason}.`]
  if (confined) parts.push(`labd says: ${confined}.`)
  if (event?.blocked_by) parts.push(`Blocked by: ${event.blocked_by}.`)
  if (event?.could_run_on?.length) {
    parts.push(`Hosts with room that could run it if its pin or confinement were lifted: ${event.could_run_on.join(', ')}.`)
  }
  let step: string
  if (confined) step = `fix the spec and resubmit: \`lab status\` says ${confined}`
  else if (event?.could_run_on?.length) step = `widen the spec (drop the pin or the named card) and resubmit, so ${event.could_run_on.join(' or ')} can take it`
  else step = 'read `lab status` for what holds it; if the reason is not one you expected, ask the owner'
  parts.push(`Next step: ${step}.`)
  return { job, kind: 'stuck', wake: true, notify: waited >= NOTIFY_MS, text: parts.join(' ') }
}

/** The alert for a job that ended. */
export function endedAlert(job: TrackedJob, row: LabRow): Alert {
  const out = row.out || specOf(row).out
  const reason = row.reason ? ` Reason: ${row.reason}.` : ''
  let step: string
  if (row.state === 'done') step = out ? `read the output in ${out}` : 'read its output (`lab status` names it)'
  else if (row.state === 'cancelled') step = 'nothing, if it was cancelled on purpose; otherwise ask the owner who cancelled it'
  else step = `read the log${out ? ` in ${out}` : ''}, fix the cause, then resubmit`
  return {
    job,
    kind: 'ended',
    wake: FAILED.includes(row.state),
    notify: false,
    text: `Job ${row.id} ended: ${row.state}.${reason} Next step: ${step}.`,
  }
}

export function widenedAlert(job: TrackedJob, event: LabEvent): Alert {
  const task = event.task ? ` (task ${event.task})` : ''
  return {
    job,
    kind: 'widened',
    wake: false,
    notify: false,
    text: `Job ${job.id}${task}: labd widened it by itself: ${event.what ?? 'no detail given'}. Next step: nothing; it may now run elsewhere.`,
  }
}

export function lostAlert(job: TrackedJob): Alert {
  return {
    job,
    kind: 'lost',
    wake: false,
    notify: false,
    text: `Job ${job.id} is no longer in \`lab status\` (not among its recent jobs); labd-watch stops tracking it. Next step: check it with \`lab status --all\` if you still need it.`,
  }
}

const HEADER = 'From the labd-watch mod (an automatic message about labd jobs; not the user\'s words):'

/** One message for a batch of alerts. */
export function alertMessage(alerts: Alert[]): string {
  return [HEADER, ...alerts.map(a => `- ${a.text}`)].join('\n')
}

/** The message listing an earlier session's jobs to a new session. */
export function orphanMessage(lines: string[]): string {
  return [
    HEADER,
    'Jobs submitted by an earlier session in this repository, now tracked by this session:',
    ...lines.map(line => `- ${line}`),
  ].join('\n')
}

/** The status line: "labd: 3 jobs · 1 waiting 2 h", or undefined when the session tracks none. */
export function statusText(views: JobView[]): string | undefined {
  const open = views.filter(v => !TERMINAL.includes(v.state))
  if (!open.length) return undefined
  const waiting = open.filter(v => v.waitedMs !== undefined)
  const longest = Math.max(0, ...waiting.map(v => v.waitedMs ?? 0))
  const jobs = `labd: ${open.length} job${open.length === 1 ? '' : 's'}`
  return waiting.length ? `${jobs} · ${waiting.length} waiting ${span(longest)}` : jobs
}

/** The `/labd` listing. */
export function listing(views: JobView[]): string {
  if (!views.length) return 'labd-watch: this session tracks no labd jobs.'
  return [
    `labd-watch: ${views.length} tracked job${views.length === 1 ? '' : 's'} in this session:`,
    ...views.map(v => {
      const waited = v.waitedMs !== undefined ? `, waited ${span(v.waitedMs)}` : ''
      const reason = v.reason ? `, reason: ${v.reason}` : ''
      return `- ${v.id}: ${v.state}${waited}${reason}`
    }),
  ].join('\n')
}

export function viewOf(row: LabRow | undefined, id: string, now: number): JobView {
  if (!row) return { id, state: 'unknown' }
  const waited = waitedMs(row, now)
  const reason = row.reason || confinement(row) || row.tasks?.find(t => t.reason)?.reason || undefined
  return { id, state: row.state, ...(waited !== undefined ? { waitedMs: waited } : {}), ...(reason ? { reason } : {}) }
}
