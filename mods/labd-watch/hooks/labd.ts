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
  /** Seconds the task has run (labd's run-time watch; absent on older labd). */
  ran_s?: number | null
  /** 1 past 2x its expected run time, 2 past 5x. */
  overrun_level?: number | null
  /** Seconds it has been idle on `idle_what`. */
  idle_s?: number | null
  /** `cpu`, or `gpu` for a card it holds exclusively. */
  idle_what?: string | null
  /** The first failed-test line of a test job's log, or true. */
  test_failed?: string | boolean | null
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

export type LabSpec = { quick?: boolean; _confined?: string; out?: string; argv?: unknown; est_h?: unknown }

/**
 * labd's events, as read from events.jsonl: `stuck` and `widened` for waiting jobs, and
 * `overrun`, `idle` and `test-failed` for running ones.
 */
export type LabEvent = {
  event: string
  job?: string
  task?: string
  host?: string
  waited_s?: number
  level?: number
  reason?: string
  could_run_on?: string[]
  blocked_by?: string
  what?: string
  ran_s?: number
  expected_s?: number
  basis?: string
  idle_s?: number
  first?: string
}

/** The events about running tasks. */
export const RUN_EVENTS = ['overrun', 'idle', 'test-failed']

export type Alert = {
  job: TrackedJob
  kind: 'stuck' | 'ended' | 'widened' | 'lost' | 'overrun' | 'idle' | 'test-failed'
  /** Wakes an idle main session (stuck, failed, idle, test-failed, overrun level 2). */
  wake: boolean
  /** Raises a native notification (stuck an hour or more). */
  notify: boolean
  text: string
}

/**
 * Which labd submit a Bash command ran, or undefined. cargo-slot.sh alone is no submit here:
 * its quick build jobs are left out by `isWatched`, even beside a real submit.
 */
export function submitKind(raw: string): { isQuick: boolean } | undefined {
  // Words inside quotes and here-documents are text, not commands: a commit message or a grep
  // pattern that says "lab submit" is no submit.
  const command = raw
    .replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/g, ' ')
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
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

/** labd's idle thresholds, seconds: level 1 at 15 minutes, level 2 at an hour. */
const IDLE_LEVELS_S = [15 * 60, 60 * 60]
/** The run-time multiple each labd overrun level stands for. */
const OVERRUN_TIMES = [2, 5]
/** The mod's own overrun check on a labd without one: 3x the spec's est_h, and at least 30 minutes. */
export const FALLBACK_TIMES = 3
export const FALLBACK_MIN_MS = 30 * 60_000

/** One thing gone wrong with a running job, from an event, a status row, or the mod's own est_h check. */
export type RunCondition = {
  kind: 'overrun' | 'idle' | 'test-failed'
  level: number
  task?: string
  host?: string
  ranS?: number
  expectedS?: number
  basis?: string
  idleS?: number
  what?: string
  first?: string
}

/** What a reported condition is remembered by: once per job per kind and level. */
export function conditionKey(c: RunCondition): string {
  return c.kind === 'test-failed' ? 'test-failed' : `${c.kind}:${c.level}`
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** The spec's expected run time, seconds, from its `est_h`. */
export function expectedS(row: LabRow): number | undefined {
  const h = num(specOf(row).est_h)
  return h !== undefined && h > 0 ? h * 3600 : undefined
}

/** How long the job has run, ms: its longest task's `ran_s`, else since `started`. */
export function ranMs(row: LabRow, now: number): number | undefined {
  if (TERMINAL.includes(row.state)) return undefined
  const ran = (row.tasks ?? []).map(t => num(t.ran_s)).filter((s): s is number => s !== undefined)
  if (ran.length) return Math.max(...ran) * 1000
  if (row.state !== 'running' && row.state !== 'aborting') return undefined
  const started = num(row.started)
  return started !== undefined ? Math.max(0, now - started * 1000) : undefined
}

export function conditionFromEvent(event: LabEvent): RunCondition | undefined {
  const base = {
    ...(event.task ? { task: event.task } : {}),
    ...(event.host ? { host: event.host } : {}),
  }
  if (event.event === 'test-failed') {
    return { kind: 'test-failed', level: 1, ...base, ...(event.first ? { first: event.first } : {}) }
  }
  const level = num(event.level) ?? 0
  if (level < 1) return undefined
  if (event.event === 'overrun') {
    return {
      kind: 'overrun',
      level,
      ...base,
      ...(num(event.ran_s) !== undefined ? { ranS: event.ran_s } : {}),
      ...(num(event.expected_s) !== undefined ? { expectedS: event.expected_s } : {}),
      ...(event.basis ? { basis: event.basis } : {}),
    }
  }
  if (event.event === 'idle') {
    return {
      kind: 'idle',
      level,
      ...base,
      ...(num(event.idle_s) !== undefined ? { idleS: event.idle_s } : {}),
      ...(event.what ? { what: event.what } : {}),
    }
  }
  return undefined
}

/**
 * The conditions a `lab status --json` row shows now: its tasks' run fields, and, where
 * no task carries labd's own overrun level, the mod's est_h check.
 */
export function conditionsFromRow(row: LabRow, now: number): RunCondition[] {
  if (TERMINAL.includes(row.state)) return []
  const found: RunCondition[] = []
  const expected = expectedS(row)
  for (const t of row.tasks ?? []) {
    const base = { ...(t.name ? { task: t.name } : {}), ...(t.host ? { host: t.host } : {}) }
    const ranS = num(t.ran_s)
    const overrun = num(t.overrun_level) ?? 0
    if (overrun >= 1) {
      found.push({
        kind: 'overrun',
        level: overrun,
        ...base,
        ...(ranS !== undefined ? { ranS } : {}),
        ...(expected !== undefined ? { expectedS: expected } : {}),
      })
    }
    const idleS = num(t.idle_s) ?? 0
    const idleLevel = IDLE_LEVELS_S.filter(s => idleS >= s).length
    if (idleLevel >= 1) {
      found.push({ kind: 'idle', level: idleLevel, ...base, idleS, ...(t.idle_what ? { what: t.idle_what } : {}) })
    }
    if (t.test_failed) {
      found.push({ kind: 'test-failed', level: 1, ...base, ...(typeof t.test_failed === 'string' ? { first: t.test_failed } : {}) })
    }
  }
  const ran = ranMs(row, now)
  if (row.state === 'running' && expected !== undefined && ran !== undefined) {
    if (ran >= FALLBACK_TIMES * expected * 1000 && ran >= FALLBACK_MIN_MS) {
      const task = row.tasks?.find(t => t.state === 'running') ?? row.tasks?.[0]
      found.push({
        kind: 'overrun',
        level: 1,
        ...(task?.name ? { task: task.name } : {}),
        ...(task?.host ? { host: task.host } : {}),
        ranS: ran / 1000,
        expectedS: expected,
        basis: `labd-watch's own check: more than ${FALLBACK_TIMES} times the spec's est_h`,
      })
    }
  }
  return found
}

function where(c: RunCondition): string {
  if (c.task && c.host) return ` (task ${c.task} on ${c.host})`
  if (c.task) return ` (task ${c.task})`
  if (c.host) return ` (on ${c.host})`
  return ''
}

/** The alert for one condition of a running job. */
export function runAlert(job: TrackedJob, row: LabRow, c: RunCondition): Alert {
  const out = row.out || specOf(row).out
  const log = out ? ` in ${out}` : ''
  const at = `Job ${job.id}${where(c)}`
  if (c.kind === 'test-failed') {
    const first = c.first ? `: ${c.first}` : ' (labd gives no line)'
    return {
      job,
      kind: 'test-failed',
      wake: true,
      notify: false,
      text: `${at}: a test has already failed while the job still runs; the first failed line${first}. Next step: a test has already failed: read the log${log} now; cancel the job if the rest of the run no longer matters.`,
    }
  }
  if (c.kind === 'idle') {
    const isCard = c.what === 'gpu'
    const how = c.idleS !== undefined ? span(c.idleS * 1000) : `at least ${span((IDLE_LEVELS_S[c.level - 1] ?? 0) * 1000)}`
    const on = isCard
      ? 'it holds a graphics card exclusively and the card stayed under 5 % busy'
      : 'it used almost no CPU'
    const step = isCard
      ? 'it holds a graphics card and is not using it: check it is not hung; cancel or fix it'
      : 'it is running and using almost no CPU: check it is not hung; cancel or fix it'
    return {
      job,
      kind: 'idle',
      wake: true,
      notify: c.level >= 2,
      text: `${at} has been idle for ${how} while running: ${on} (labd idle level ${c.level}). Next step: ${step}.`,
    }
  }
  const times =
    c.ranS !== undefined && c.expectedS
      ? (Math.floor((c.ranS / c.expectedS) * 10) / 10).toString()
      : `at least ${OVERRUN_TIMES[c.level - 1] ?? OVERRUN_TIMES.at(-1)}`
  const ran = c.ranS !== undefined ? span(c.ranS * 1000) : 'past its expected time'
  const expected = c.expectedS ? ` against an expected ${span(c.expectedS * 1000)}` : ''
  const basis = c.basis ? `; basis: ${c.basis}` : ''
  return {
    job,
    kind: 'overrun',
    wake: c.level >= 2,
    notify: c.level >= 2,
    text: `${at} has run ${ran}${expected} (overrun level ${c.level}${basis}). Next step: it has run ${times} times its expected time: check its log${log} for progress.`,
  }
}

/**
 * The alerts for a job's conditions not yet reported, and the keys now reported. Earlier
 * conditions win a key (events come first, so their text is used); within one kind only
 * the highest new level alerts, and the lower levels count as reported with it.
 */
export function newRunAlerts(
  job: TrackedJob,
  row: LabRow,
  conditions: RunCondition[],
): { alerts: Alert[]; reported: string[] } {
  const reported = new Set(job.reported ?? [])
  const best = new Map<RunCondition['kind'], RunCondition>()
  for (const c of conditions) {
    if (reported.has(conditionKey(c))) continue
    const held = best.get(c.kind)
    if (!held || c.level > held.level) best.set(c.kind, c)
  }
  const alerts: Alert[] = []
  for (const c of best.values()) {
    alerts.push(runAlert(job, row, c))
    if (c.kind === 'test-failed') reported.add('test-failed')
    else for (let level = 1; level <= c.level; level++) reported.add(`${c.kind}:${level}`)
  }
  return { alerts, reported: [...reported] }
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

/**
 * The status line: "labd: 3 jobs · 1 waiting 2 h · 1 idle on a card", or undefined when
 * the session tracks none.
 */
export function statusText(views: JobView[]): string | undefined {
  const open = views.filter(v => !TERMINAL.includes(v.state))
  if (!open.length) return undefined
  const waiting = open.filter(v => v.waitedMs !== undefined)
  const longest = Math.max(0, ...waiting.map(v => v.waitedMs ?? 0))
  const parts = [`labd: ${open.length} job${open.length === 1 ? '' : 's'}`]
  if (waiting.length) parts.push(`${waiting.length} waiting ${span(longest)}`)
  const count = (n: number, words: string) => {
    if (n) parts.push(`${n} ${words}`)
  }
  count(open.filter(v => v.testFailed !== undefined).length, 'with a failed test')
  count(open.filter(v => v.idleWhat === 'gpu').length, 'idle on a card')
  count(open.filter(v => v.idleWhat !== undefined && v.idleWhat !== 'gpu').length, 'idle')
  count(open.filter(v => (v.overrunLevel ?? 0) > 0).length, 'over time')
  return parts.join(' · ')
}

/** A job's run state for `/labd`: run time against expected, overrun, idle, failed test. */
function runState(v: JobView): string {
  const parts: string[] = []
  if (v.ranMs !== undefined) {
    parts.push(`ran ${span(v.ranMs)}${v.expectedMs !== undefined ? ` of an expected ${span(v.expectedMs)}` : ''}`)
  }
  if (v.overrunLevel) parts.push(`over time (level ${v.overrunLevel})`)
  if (v.idleWhat !== undefined) {
    parts.push(`idle ${v.idleMs !== undefined ? `${span(v.idleMs)} ` : ''}on ${v.idleWhat === 'gpu' ? 'its graphics card' : v.idleWhat}`)
  }
  if (v.testFailed !== undefined) parts.push(`a test failed${v.testFailed ? `: ${v.testFailed}` : ''}`)
  return parts.length ? `, ${parts.join(', ')}` : ''
}

/** The `/labd` listing. */
export function listing(views: JobView[]): string {
  if (!views.length) return 'labd-watch: this session tracks no labd jobs.'
  return [
    `labd-watch: ${views.length} tracked job${views.length === 1 ? '' : 's'} in this session:`,
    ...views.map(v => {
      const waited = v.waitedMs !== undefined ? `, waited ${span(v.waitedMs)}` : ''
      const reason = v.reason ? `, reason: ${v.reason}` : ''
      return `- ${v.id}: ${v.state}${waited}${runState(v)}${reason}`
    }),
  ].join('\n')
}

/**
 * A job's view from its status row, the conditions seen this pass (events and row), and
 * what was reported before (an overrun or a failed test stays true while the job runs).
 */
export function viewOf(
  row: LabRow | undefined,
  id: string,
  now: number,
  job?: TrackedJob,
  conditions: RunCondition[] = [],
): JobView {
  if (!row) return { id, state: 'unknown' }
  const waited = waitedMs(row, now)
  const reason = row.reason || confinement(row) || row.tasks?.find(t => t.reason)?.reason || undefined
  const view: JobView = {
    id,
    state: row.state,
    ...(waited !== undefined ? { waitedMs: waited } : {}),
    ...(reason ? { reason } : {}),
  }
  if (TERMINAL.includes(row.state)) return view
  const all = [...conditions, ...conditionsFromRow(row, now)]
  const ran = ranMs(row, now)
  if (ran !== undefined && waited === undefined) view.ranMs = ran
  const expected = expectedS(row)
  if (expected !== undefined) view.expectedMs = expected * 1000
  const reportedOverrun = Math.max(0, ...(job?.reported ?? []).map(k => (k.startsWith('overrun:') ? Number(k.slice(8)) || 0 : 0)))
  const overrun = Math.max(reportedOverrun, ...all.filter(c => c.kind === 'overrun').map(c => c.level))
  if (overrun > 0) view.overrunLevel = overrun
  const idle = all.find(c => c.kind === 'idle')
  if (idle) {
    view.idleWhat = idle.what ?? 'cpu'
    if (idle.idleS !== undefined) view.idleMs = idle.idleS * 1000
  }
  const failed = all.find(c => c.kind === 'test-failed')
  if (failed) view.testFailed = failed.first ?? ''
  else if (job?.reported?.includes('test-failed')) view.testFailed = job.testFailed ?? ''
  return view
}
