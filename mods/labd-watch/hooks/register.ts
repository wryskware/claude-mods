// labd-watch: keeps every labd job a Claude agent submits through Bash tied to that
// agent, and tells it (or the main conversation) when the job is stuck or has ended.
//
// 1. A Bash `tool.call` hook records each submit in `$.store` (job:<id>) and answers
//    with the job's state and placement as context.
// 2. A 2-minute `$.clock.every` pass reads `lab status --json` (read-only, bounded by
//    a timeout; a failure skips the pass) and the new lines of labd's events.jsonl,
//    and raises an alert once per job per level: waited 20 min / 1 h / 3 h (or a
//    labd stuck level), ended, widened; and for a running job, once per kind and
//    level (kept in the job's record): overrun, idle, test-failed, from labd's events
//    or its status task fields, or, on a labd without them, the mod's own check (ran
//    more than 3x the spec's est_h and at least 30 minutes). No model call anywhere.
// 3. Alerts go to the submitting subagent while its loop runs, else to the main
//    conversation; a stuck, failed, idle, test-failed or level-2 overrun one wakes an
//    idle main session with a prompt.
// 4. At a session's start, jobs an ended session of the same repository left are
//    listed once and adopted.
// The mod never runs a labd command that changes anything.

import type { EngineInterface, Register } from 'claude-code'

import type { JobView, TrackedJob } from '../types'
import {
  KEEP_MS,
  TERMINAL,
  RUN_EVENTS,
  alertMessage,
  conditionFromEvent,
  conditionsFromRow,
  endedAlert,
  isWatched,
  jobIds,
  labdLevel,
  listing,
  lostAlert,
  newRunAlerts,
  orphanMessage,
  placementLines,
  span,
  specOf,
  statusText,
  stuckAlert,
  submitContext,
  submitKind,
  viewOf,
  waitLevel,
  waitedMs,
  widenedAlert,
} from './labd'
import type { Alert, LabEvent, LabRow, RunCondition } from './labd'

const TICK_MS = 120_000
/** A `lab status` call that takes longer is cut and the pass skipped. */
const LAB_TIMEOUT_MS = 30_000
/** A session whose watcher has been silent this long counts as ended (its jobs may be adopted). */
const GONE_MS = 10 * 60_000
/** Passes a tracked job may be missing from `lab status` before it is dropped. */
const LOST_PASSES = 3
/** A job id printed by a submit that labd already had this long before is an old one, not this submit's. */
const OLD_ID_S = 600
/** Events read per pass at most. */
const EVENTS_CHUNK = 4 * 1024 * 1024

const snapshotRef = { plugin: 'labd-watch', key: 'snapshot' } as const
const offsetRef = { plugin: 'labd-watch', key: 'eventsOffset' } as const
const noticeRef = { plugin: 'labd-watch', key: 'noticeKey' } as const

type SessionMark = { beat: number; ended?: boolean }

let passRunning = false
/** The session the last pass ran for; a change (a start, a reload, a /clear) adopts orphans again. */
let adoptedFor: string | undefined

const jobKey = (id: string) => `job:${id}`

function isTracked(value: unknown): value is TrackedJob {
  const job = value as TrackedJob | undefined
  return !!job && typeof job.id === 'string' && typeof job.session === 'string' && typeof job.submittedAt === 'number'
}

function isRow(value: unknown): value is LabRow {
  const row = value as LabRow | undefined
  return !!row && typeof row.id === 'string' && typeof row.state === 'string'
}

/** `lab status --json ARGS`, read-only; undefined when it fails, times out or prints no list. */
async function labStatus($: EngineInterface, args: string[]): Promise<LabRow[] | undefined> {
  try {
    const ran = await $.process.run(['lab', 'status', '--json', ...args], { timeoutMs: LAB_TIMEOUT_MS })
    if (ran.exitCode !== 0) return undefined
    const rows = JSON.parse(ran.stdout) as unknown
    return Array.isArray(rows) ? rows.filter(isRow) : undefined
  } catch {
    return undefined
  }
}

/** labd's state folder: $LABD_STATE, else ~/.local/state/labd (labkit/store.py). */
async function stateDir($: EngineInterface): Promise<string | undefined> {
  const home = await $.env.get('HOME')
  const own = await $.env.get('LABD_STATE')
  if (own) return home ? own.replace(/^~(?=\/|$)/, home) : own
  return home ? `${home}/.local/state/labd` : undefined
}

/** A job labd has not read yet: its spool file in incoming/. */
async function spooled($: EngineInterface, id: string): Promise<LabRow | undefined> {
  try {
    const dir = await stateDir($)
    if (!dir) return undefined
    const path = `${dir}/incoming/${id}.json`
    if (!(await $.fs.exists(path))) return undefined
    const payload = JSON.parse(String(await $.fs.read(path))) as { spec?: unknown; submitted?: number }
    return {
      id,
      state: 'spooled',
      spec: JSON.stringify(payload.spec ?? {}),
      submitted: typeof payload.submitted === 'number' ? payload.submitted : null,
      reason: 'labd has not read it from its incoming folder yet',
    }
  } catch {
    return undefined
  }
}

/**
 * The rows for `ids`: the active jobs first (a small answer), then the 1,500 newest
 * of any state for ids not active, then labd's incoming folder. Undefined when
 * `lab status` failed, so the caller skips quietly.
 */
async function lookup($: EngineInterface, ids: string[]): Promise<Map<string, LabRow> | undefined> {
  const active = await labStatus($, ['--limit', '5000'])
  if (!active) return undefined
  const rows = new Map(active.map(row => [row.id, row]))
  if (ids.some(id => !rows.has(id))) {
    for (const row of (await labStatus($, ['--all', '--limit', '1500'])) ?? []) {
      if (!rows.has(row.id)) rows.set(row.id, row)
    }
  }
  for (const id of ids) {
    if (rows.has(id)) continue
    const row = await spooled($, id)
    if (row) rows.set(id, row)
  }
  return rows
}

async function allTracked($: EngineInterface): Promise<TrackedJob[]> {
  const jobs: TrackedJob[] = []
  for (const key of await $.store.keys()) {
    if (!key.startsWith('job:')) continue
    const value = await $.store.get(key)
    if (isTracked(value)) jobs.push(value)
  }
  return jobs
}

async function repoOf($: EngineInterface): Promise<string> {
  return (await $.session.repo().catch(() => null))?.root ?? (await $.session.cwd())
}

/** The text of a Bash result: its stdout and stderr, or what the model read. */
function outputOf(ran: unknown): string {
  const record = ran as { result?: { stdout?: unknown; stderr?: unknown }; text?: unknown }
  const out = record.result?.stdout
  const err = record.result?.stderr
  if (typeof out === 'string' || typeof err === 'string') {
    return `${typeof out === 'string' ? out : ''}\n${typeof err === 'string' ? err : ''}`
  }
  return typeof record.text === 'string' ? record.text : ''
}

/** The new `stuck`, `widened` and running-task (`overrun`, `idle`, `test-failed`) events for the given jobs since the last read. */
async function readEvents(
  $: EngineInterface,
  ids: Set<string>,
): Promise<{ stuck: Map<string, LabEvent>; widened: Map<string, LabEvent[]>; running: Map<string, LabEvent[]> }> {
  const found = {
    stuck: new Map<string, LabEvent>(),
    widened: new Map<string, LabEvent[]>(),
    running: new Map<string, LabEvent[]>(),
  }
  try {
    const dir = await stateDir($)
    if (!dir) return found
    const path = `${dir}/events.jsonl`
    const { size } = await $.fs.stat(path)
    const { value: held = -1 } = await $.state.get(offsetRef)
    if (held < 0 || held > size) {
      await $.state.set(offsetRef, size)
      return found
    }
    if (held === size) return found
    const text = String(await $.fs.read(path, { offset: held, length: Math.min(size - held, EVENTS_CHUNK) }))
    const end = text.lastIndexOf('\n')
    if (end < 0) return found
    const whole = text.slice(0, end + 1)
    await $.state.set(offsetRef, held + new TextEncoder().encode(whole).length)
    for (const line of whole.split('\n')) {
      if (!['"stuck"', '"widened"', ...RUN_EVENTS.map(name => `"${name}"`)].some(name => line.includes(name))) continue
      let event: LabEvent
      try {
        event = JSON.parse(line) as LabEvent
      } catch {
        continue
      }
      if (!event.job || !ids.has(event.job)) continue
      if (event.event === 'stuck') {
        const before = found.stuck.get(event.job)
        if (!before || (event.level ?? 0) >= (before.level ?? 0)) found.stuck.set(event.job, event)
      } else if (event.event === 'widened') {
        found.widened.set(event.job, [...(found.widened.get(event.job) ?? []), event])
      } else if (RUN_EVENTS.includes(event.event)) {
        found.running.set(event.job, [...(found.running.get(event.job) ?? []), event])
      }
    }
  } catch {
    // No events file, or it could not be read: the status rows still carry the levels.
  }
  return found
}

function textRow(text: string) {
  return [{ type: 'text' as const, text }]
}

/** Sends a pass's alerts: per running submitter subagent, the rest to main in one message. */
async function deliver($: EngineInterface, alerts: Alert[]) {
  if (!alerts.length) return
  let live = new Set<string>()
  try {
    live = new Set(
      (await $.agent.list())
        .filter(agent => agent.status === 'running' || agent.status === 'waiting' || agent.status === 'pending')
        .map(agent => agent.id),
    )
  } catch {
    // No list: everything goes to main.
  }
  const byAgent = new Map<string, Alert[]>()
  const main: Alert[] = []
  for (const alert of alerts) {
    const agentId = alert.job.agentId
    if (agentId && live.has(agentId)) byAgent.set(agentId, [...(byAgent.get(agentId) ?? []), alert])
    else main.push(alert)
  }
  for (const [agentId, list] of byAgent) {
    try {
      const appended = await $.session.append({ agentId, message: { type: 'user', content: textRow(alertMessage(list)) } })
      if ('deny' in appended && appended.deny) main.push(...list)
    } catch {
      main.push(...list) // the loop ended meanwhile
    }
  }
  if (main.length) {
    const text = alertMessage(main)
    let isIdle = false
    try {
      isIdle = (await $.session.info()).state?.status === 'idle'
    } catch {
      // Unknown: do not wake.
    }
    if (isIdle && main.some(alert => alert.wake)) await $.prompt.submit({ text })
    else await $.session.append({ message: { type: 'user', content: textRow(text) } })
  }
  for (const alert of alerts) {
    if (alert.notify) await $.ui.notify(alert.text, { title: 'labd-watch' }).catch(() => undefined)
  }
}

async function showStatus($: EngineInterface, views: JobView[]) {
  await $.state.set(snapshotRef, views)
  $.ui.status(statusText(views))
}

async function isGone($: EngineInterface, session: string, now: number): Promise<boolean> {
  const mark = (await $.store.get(`session:${session}`)) as SessionMark | undefined
  return !mark || mark.ended === true || now - mark.beat > GONE_MS
}

/**
 * Lists to this session, once, the jobs an ended session of the same repository
 * left: pending or running ones are adopted, ended ones reported and dropped.
 * Drops whatever is older than 14 days. False when `lab status` did not answer.
 */
async function adoptOrphans($: EngineInterface, session: string, now: number): Promise<boolean> {
  const all = await allTracked($)
  for (const job of all) if (now - job.submittedAt > KEEP_MS) await $.store.delete(jobKey(job.id))
  for (const key of await $.store.keys()) {
    if (!key.startsWith('session:')) continue
    const mark = (await $.store.get(key)) as SessionMark | undefined
    if (!mark || now - mark.beat > KEEP_MS) await $.store.delete(key)
  }
  const repo = await repoOf($)
  const orphans: TrackedJob[] = []
  for (const job of all) {
    if (now - job.submittedAt > KEEP_MS || job.session === session || job.repo !== repo) continue
    if (await isGone($, job.session, now)) orphans.push(job)
  }
  if (!orphans.length) return true
  const rows = await lookup($, orphans.map(job => job.id))
  if (!rows) return false
  const lines: string[] = []
  for (const job of orphans) {
    const row = rows.get(job.id)
    if (!row) {
      lines.push(`${job.id}: no longer in \`lab status\`; dropped.`)
      await $.store.delete(jobKey(job.id))
    } else if (TERMINAL.includes(row.state)) {
      const out = row.out || specOf(row).out
      lines.push(
        `${job.id}: ended ${row.state}${row.reason ? ` (${row.reason})` : ''}${out ? `; output in ${out}` : ''}.`,
      )
      await $.store.delete(jobKey(job.id))
    } else {
      const waited = waitedMs(row, now)
      const reason = row.reason ? `; reason: ${row.reason}` : ''
      lines.push(`${job.id}: still ${row.state}${waited !== undefined ? `, waited ${span(waited)}` : ''}${reason}.`)
      const { agentId: _gone, ...rest } = job
      await $.store.set(jobKey(job.id), { ...rest, session, adoptedFrom: job.session } satisfies TrackedJob)
    }
  }
  await $.session.append({ message: { type: 'user', content: textRow(orphanMessage(lines)) } })
  return true
}

/** One watch pass: read the queue once, alert what crossed a level, keep the store and the status line. */
async function pass($: EngineInterface) {
  if (passRunning) return
  passRunning = true
  try {
    const session = await $.session.id()
    const now = await $.clock.now()
    await $.store.set(`session:${session}`, { beat: now } satisfies SessionMark)
    if (adoptedFor !== session && (await adoptOrphans($, session, now))) adoptedFor = session

    const mine = (await allTracked($)).filter(job => job.session === session)
    if (!mine.length) {
      await $.state.set(offsetRef, -1)
      await showStatus($, [])
      return
    }
    const rows = await lookup($, mine.map(job => job.id))
    if (!rows) return
    const events = await readEvents($, new Set(mine.map(job => job.id)))

    const alerts: Alert[] = []
    const views: JobView[] = []
    const changes = new Map<string, TrackedJob | null>()
    for (const job of mine) {
      const row = rows.get(job.id)
      if (!row) {
        if (job.missing + 1 >= LOST_PASSES) {
          alerts.push(lostAlert(job))
          changes.set(job.id, null)
        } else {
          changes.set(job.id, { ...job, missing: job.missing + 1 })
          views.push(viewOf(undefined, job.id, now))
        }
        continue
      }
      for (const event of events.widened.get(job.id) ?? []) alerts.push(widenedAlert(job, event))
      if (TERMINAL.includes(row.state)) {
        alerts.push(endedAlert(job, row))
        changes.set(job.id, null)
        continue
      }
      const waited = waitedMs(row, now)
      const event = events.stuck.get(job.id)
      const level = waited !== undefined ? waitLevel(waited) : 0
      const labd = Math.max(labdLevel(row), event?.level ?? 0)
      let next: TrackedJob = job.missing ? { ...job, missing: 0 } : job
      if (level > job.waitLevel || labd > job.labdLevel) {
        alerts.push(stuckAlert(job, row, waited ?? (event?.waited_s ?? 0) * 1000, event))
        next = { ...next, waitLevel: Math.max(job.waitLevel, level), labdLevel: Math.max(job.labdLevel, labd) }
      }
      // A running job gone wrong: events first (their text wins), then the row's fields
      // and the est_h check; one alert per kind and level, ever, kept in the record.
      const fromEvents = (events.running.get(job.id) ?? [])
        .map(conditionFromEvent)
        .filter((c): c is RunCondition => c !== undefined)
      const conditions = [...fromEvents, ...conditionsFromRow(row, now)]
      const run = newRunAlerts(next, row, conditions)
      if (run.alerts.length) {
        alerts.push(...run.alerts)
        const failed = conditions.find(c => c.kind === 'test-failed' && c.first)
        next = {
          ...next,
          reported: run.reported,
          ...(failed?.first && !next.testFailed ? { testFailed: failed.first } : {}),
        }
      }
      views.push(viewOf(row, job.id, now, next, fromEvents))
      if (next !== job) changes.set(job.id, next)
    }

    await deliver($, alerts)
    for (const [id, job] of changes) {
      if (job) await $.store.set(jobKey(id), job)
      else await $.store.delete(jobKey(id))
    }
    await showStatus($, views)
  } catch {
    // A pass that fails is skipped; the next one tries again.
  } finally {
    passRunning = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'labd',
        description:
          "List this session's labd jobs that labd-watch tracks: full ids, states, waited or run time, idle, over time, failed tests and reasons",
      })
    } catch {
      // Without the command the watch still runs.
    }
    $.clock.every(TICK_MS, () => pass($))
    void pass($)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    try {
      await $.store.set(`session:${e.sessionId}`, { beat: await $.clock.now(), ended: true } satisfies SessionMark)
    } catch {
      // The heartbeat runs out by itself.
    }
    return next(e)
  })

  // 1 and 2: record a submit and answer with the job's state.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    let began = 0
    try {
      began = await $.clock.now()
    } catch {
      // Without a start time only the age limit below applies.
    }
    const ran = await next(e)
    try {
      const kind = submitKind(e.command)
      if (!kind || ran.deny !== undefined) return ran
      const output = outputOf(ran)
      const ids = jobIds(output)
      if (!ids.length) return ran
      const rows = await lookup($, ids)
      if (!rows) return ran
      const session = await $.session.id()
      const cwd = await $.session.cwd()
      const repo = await repoOf($)
      const now = await $.clock.now()
      const printed = placementLines(output)
      const notes: string[] = []
      const views: JobView[] = []
      for (const id of ids) {
        const row = rows.get(id)
        if (!row) continue // not a job labd knows: an id-shaped word, or a refused spec
        if (!isWatched(row, kind)) continue // a cargo-slot build, or a quick job some script relayed
        if (typeof row.submitted === 'number' && row.submitted < now / 1000 - OLD_ID_S) continue // an old job named in the output
        // A job labd had before this command began was not submitted by it (5 s for clock rounding).
        if (began && typeof row.submitted === 'number' && row.submitted < began / 1000 - 5) continue
        if (isTracked(await $.store.get(jobKey(id)))) continue
        const job: TrackedJob = {
          id,
          submittedAt: now,
          session,
          ...(e.agentId ? { agentId: e.agentId } : {}),
          command: e.command.slice(0, 200),
          cwd,
          repo,
          waitLevel: 0,
          labdLevel: 0,
          missing: 0,
        }
        await $.store.set(jobKey(id), job)
        notes.push(submitContext(row, printed))
        views.push(viewOf(row, id, now))
      }
      if (!notes.length) return ran
      const { value: before = [] } = await $.state.get(snapshotRef)
      await showStatus($, [...before.filter(view => !views.some(v => v.id === view.id)), ...views])
      const { value: offset = -1 } = await $.state.get(offsetRef)
      if (offset < 0) {
        const dir = await stateDir($)
        const size = dir ? await $.fs.stat(`${dir}/events.jsonl`).then(s => s.size).catch(() => -1) : -1
        if (size >= 0) await $.state.set(offsetRef, size)
      }
      return { ...ran, context: [...(ran.context ?? []), ...notes] } as typeof ran
    } catch {
      return ran
    }
  }).catch(($, e, next) => next(e)) // never refuses: a failure passes the call's own result on

  // 6: a main turn that ends with jobs outstanding shows them; the stop goes on.
  on('turn.complete', async ($, e, next) => {
    const ended = await next(e)
    if (e.agentId) return ended
    try {
      const { value: views = [] } = await $.state.get(snapshotRef)
      $.ui.status(statusText(views))
      const open = views.filter(view => !TERMINAL.includes(view.state))
      const key = open.map(view => view.id).sort().join(' ')
      const { value: last = '' } = await $.state.get(noticeRef)
      if (key !== last) {
        await $.state.set(noticeRef, key)
        if (open.length) {
          const list = open.map(view => `${view.id} (${view.state})`).join(', ')
          await $.session.append({
            message: {
              type: 'system',
              content: textRow(
                `labd-watch: ${open.length} labd job${open.length === 1 ? '' : 's'} from this session still pending or running: ${list}. They are watched; an alert follows if one is stuck or when it ends.`,
              ),
            },
          })
        }
      }
    } catch {
      // Showing is best effort; the stop is never held.
    }
    return ended
  })

  // 7: `/labd`.
  on('command.run', { command: 'labd' }, async $ => {
    try {
      const session = await $.session.id()
      const now = await $.clock.now()
      const mine = (await allTracked($)).filter(job => job.session === session)
      if (!mine.length) return { text: listing([]) }
      const rows = await lookup($, mine.map(job => job.id))
      if (!rows) {
        const { value: views = [] } = await $.state.get(snapshotRef)
        return { text: `${listing(views)}\n(\`lab status\` did not answer; these are the states of the last check.)` }
      }
      return { text: listing(mine.map(job => viewOf(rows.get(job.id), job.id, now, job))) }
    } catch {
      return { text: 'labd-watch: could not read the tracked jobs.' }
    }
  })
}
