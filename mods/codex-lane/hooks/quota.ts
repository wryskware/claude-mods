// Quota lane: one line of Claude/Codex/Antigravity usage the model reads beside each prompt
// and after each Agent or dispatch call, so it can pick a lane without asking.
//
// The numbers come from `ai-usagebar usage --json`, which owns the credentials
// and the provider rate limits. It is asked at most every 5 minutes, from the
// mod's timer (register.tsx runs it), never from a hook a prompt waits on; without it the line is
// simply left out. Spawns counted since the last sample cover a burst of
// dispatches the sample cannot see yet.
//
// The Claude lane prefers Claude Code's own numbers: the status line (via Rail's
// voidwell/widgets/lib/claude-quota.cjs) saves each session's `rate_limits` to
// ~/.cache/cc-usage/claude-sessions/ (applyClaudeSessions reads them every tick).
// Claude Code reports only the 5h and overall week; a Fable window comes only from
// ai-usagebar, and is shown (flagged stale when old) beside Claude Code's numbers. ai-usagebar's Anthropic login goes
// stale within a day and then serves an old cached sample with no error, so any
// ai-usagebar entry whose `fetched_at` is old is marked stale in the line.

const WEEK = 604800
const FIVE_HOUR = 18000
const MAX_AGE_MS = 300_000
const RETRY_MS = 60_000

type Metric = { label: string; percent?: number; window_secs?: number; reset_at?: string }
type Entry = { id: string; metrics?: Metric[]; error?: string | null; fetched_at?: string }
type Window = { name: string; pct: number; resetsAt?: number; windowSecs?: number }
type Lane = { windows: Window[]; error?: string; fetchedAt?: number }

export type LaneName = 'claude' | 'codex' | 'agy'

const VENDORS: Record<string, LaneName> = { anthropic: 'claude', openai: 'codex', antigravity: 'agy' }
/** Antigravity also meters its Claude & GPT-OSS models; jobs here use only Gemini. */
const KEEP: Partial<Record<LaneName, RegExp>> = { agy: /^Gemini/ }

let sample: { at: number; lanes: Partial<Record<LaneName, Lane>> } | undefined
/** Claude Code's own limits, as the status line last saw them. */
let claudeOwn: Lane | undefined
/** Older than this, a lane's numbers are flagged stale in the line. */
const STALE_MS = 30 * 60_000

/** Takes Rail's per-session snapshots (~/.cache/cc-usage/claude-sessions/*.json, written by
 * the status line from Claude Code's `rate_limits`) and keeps the newest reading per window. */
export function applyClaudeSessions(texts: (string | undefined)[]) {
  const best: Record<string, { pct: number; resetsAt: number; observedAt: number }> = {}
  const now = Date.now()
  for (const text of texts) {
    let snap: Record<string, { pct?: number; resetsAt?: number; observedAt?: number }>
    try {
      snap = JSON.parse(text ?? '')
    } catch {
      continue
    }
    for (const [key, v] of Object.entries(snap ?? {})) {
      if (typeof v?.pct !== 'number' || typeof v.resetsAt !== 'number' || typeof v.observedAt !== 'number') continue
      if (v.resetsAt <= now) continue
      if (!best[key] || v.observedAt > best[key].observedAt) best[key] = v as typeof best[string]
    }
  }
  const windows: Window[] = []
  let oldest: number | undefined
  for (const [key, v] of Object.entries(best)) {
    const windowSecs = key === 'five_hour' ? FIVE_HOUR : key === 'seven_day' ? WEEK : undefined
    if (windowSecs === undefined) continue
    windows.push({ name: windowSecs === WEEK ? 'Weekly' : '5h', pct: Math.round(v.pct), resetsAt: v.resetsAt, windowSecs })
    oldest = oldest === undefined ? v.observedAt : Math.min(oldest, v.observedAt)
  }
  windows.sort((x, y) => (x.windowSecs ?? 0) - (y.windowSecs ?? 0))
  claudeOwn = windows.length ? { windows, fetchedAt: oldest } : undefined
}
let lastTry = 0
let refreshing = false
const spawned: Record<LaneName, number> = { claude: 0, codex: 0, agy: 0 }

/** Counts a spawn on a lane until the next sample shows its usage. */
export function countSpawn(lane: LaneName) {
  spawned[lane]++
}

/** Claims a refresh when the sample is stale and none is running; pair with endQuotaRefresh. */
export function startQuotaRefresh(): boolean {
  const now = Date.now()
  if (refreshing || now - lastTry < RETRY_MS) return false
  if (sample && now - sample.at < MAX_AGE_MS) return false
  refreshing = true
  lastTry = now
  return true
}

export function endQuotaRefresh() {
  refreshing = false
}

/** Takes `ai-usagebar usage --json` output as the new sample; bad JSON keeps the old one. */
export function applyQuotaReport(stdout: string) {
  let report: { entries?: Entry[] }
  try {
    report = JSON.parse(stdout) as { entries?: Entry[] }
  } catch {
    return
  }
  const lanes: Partial<Record<LaneName, Lane>> = {}
  for (const entry of report.entries ?? []) {
    const lane = VENDORS[entry.id]
    if (!lane) continue
    lanes[lane] = {
      error: entry.error ?? undefined,
      fetchedAt: entry.fetched_at ? Date.parse(entry.fetched_at) : undefined,
      windows: (entry.metrics ?? [])
        .filter(m => typeof m.percent === 'number' && (KEEP[lane]?.test(m.label) ?? true))
        .map(m => ({
          name: m.label.replace(/\s*\([^)]*\)\s*$/, '').trim(),
          pct: m.percent as number,
          resetsAt: m.reset_at ? Date.parse(m.reset_at) : undefined,
          windowSecs: m.window_secs,
        })),
    }
  }
  sample = { at: Date.now(), lanes }
  spawned.claude = 0
  spawned.codex = 0
  spawned.agy = 0
}

function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d${h % 24}h`
}

/** Points above (+) or below (−) an even burn of a weekly window. */
function pace(w: Window, now: number): number | undefined {
  if (w.windowSecs !== WEEK || w.resetsAt === undefined) return undefined
  const remaining = w.resetsAt - now
  if (remaining <= 0 || remaining > WEEK * 1000) return undefined
  return Math.round(w.pct - 100 * (1 - remaining / (WEEK * 1000)))
}

function describe(lane: Lane | undefined, now: number): string {
  if (!lane) return 'no data'
  if (lane.windows.length === 0) return lane.error ? 'unavailable' : 'no data'
  const age = lane.fetchedAt === undefined ? 0 : now - lane.fetchedAt
  const stale = age > STALE_MS ? `STALE ${span(age)} old, ignore: ` : ''
  return stale + lane.windows
    .map(w => {
      if (w.windowSecs === FIVE_HOUR) return `5h ${w.pct}%`
      const p = pace(w, now)
      const label = /weekly$/i.test(w.name) ? 'week' : `${w.name} week`
      const parts = [p === undefined ? undefined : `${p >= 0 ? '+' : '−'}${Math.abs(p)} vs pace`,
        w.resetsAt ? `resets in ${span(w.resetsAt - now)}` : undefined].filter(Boolean)
      return `${label} ${w.pct}%${parts.length ? ` (${parts.join(', ')})` : ''}`
    })
    .join(', ')
}

/** The line the model reads, or undefined while there is no sample. */
export function quotaLine(): string | undefined {
  if (!sample) return undefined
  const now = Date.now()
  // Claude Code's own numbers win unless they are older than ai-usagebar's.
  const own = claudeOwn
  const bar = sample.lanes.claude
  const claude = own
    ? `${describe(own, now)}${bar?.windows.some(w => w.name !== 'Weekly' && w.windowSecs === WEEK)
        ? `; ai-usagebar: ${describe({ ...bar, windows: bar.windows.filter(w => w.name !== 'Weekly' && w.windowSecs === WEEK) }, now)}` : ''}`
    : describe(bar, now)
  const counts = spawned.claude || spawned.codex || spawned.agy
    ? ` | spawned since: claude ${spawned.claude}, codex ${spawned.codex}, agy ${spawned.agy}`
    : ''
  // Left out for anyone without Antigravity in ai-usagebar.
  const agy = sample.lanes.agy ? ` | agy: ${describe(sample.lanes.agy, now)}` : ''
  return `[quota, ${span(now - sample.at)} old] claude: ${claude} | codex: ${describe(sample.lanes.codex, now)}${agy}${counts}`
}

// Routing rule: a temporary rule the person sets with `/route`, for what the numbers above
// cannot show (a reset they know is coming, a lane to spare or to burn). It is one file under
// the jobs root, so every session on the machine reads the same rule; it rides above the quota
// line until its end time, and is then left out with nothing to clean up.

type Rule = { text: string; until: number; setAt: number }
let rule: Rule | undefined

const MAX_RULE_MS = 7 * 24 * 3600_000

/** Takes the rule file's text as the rule in force; anything unreadable means none. */
export function applyRoutingRule(text: string | undefined) {
  rule = undefined
  try {
    const r = JSON.parse(text ?? '') as Partial<Rule>
    if (typeof r?.text === 'string' && r.text.trim() && typeof r.until === 'number' && typeof r.setAt === 'number') {
      rule = { text: r.text.trim(), until: r.until, setAt: r.setAt }
    }
  } catch {
    // No file, or not a rule.
  }
}

function clock(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Time left on a rule, to the minute while that matters (`span` drops the minutes past an hour). */
function left(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000))
  return m < 60 || m >= 48 * 60 ? span(ms) : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

/** An end time from `4h`, `90m`, `1d`, `2h30m`, or a local clock time `18:00` (its next occurrence). */
export function parseUntil(token: string, now: number): number | undefined {
  const at = /^(\d{1,2}):(\d{2})$/.exec(token)
  if (at) {
    const [h, m] = [Number(at[1]), Number(at[2])]
    if (h > 23 || m > 59) return undefined
    const d = new Date(now)
    d.setHours(h, m, 0, 0)
    if (d.getTime() <= now) d.setDate(d.getDate() + 1)
    return d.getTime()
  }
  const dur = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/.exec(token)
  if (!dur || !token) return undefined
  const ms = (Number(dur[1] ?? 0) * 1440 + Number(dur[2] ?? 0) * 60 + Number(dur[3] ?? 0)) * 60_000
  return ms > 0 && ms <= MAX_RULE_MS ? now + ms : undefined
}

export type RouteCommand =
  | { kind: 'show' }
  | { kind: 'clear' }
  | { kind: 'set'; rule: Rule }
  | { kind: 'error'; text: string }

export const ROUTE_USAGE =
  'Usage: /route <for how long or until when> <the rule>   e.g. /route 4h Codex resets at 18:00: send everything that fits Sol or Astra to Codex, whatever its pace.\n' +
  'The time is 90m, 4h, 2h30m, 1d (7d at most) or a clock time like 18:00. /route alone shows the rule in force; /route clear ends it.'

/** Reads what was typed after `/route`. */
export function parseRoute(args: string, now: number): RouteCommand {
  const typed = args.trim()
  if (!typed) return { kind: 'show' }
  if (/^(clear|off|none)$/i.test(typed)) return { kind: 'clear' }
  const [, first = '', rest = ''] = /^(?:until\s+|for\s+)?(\S+)\s*([\s\S]*)$/i.exec(typed) ?? []
  const until = parseUntil(first.toLowerCase(), now)
  if (until === undefined) return { kind: 'error', text: `"${first}" is not a time, and a routing rule needs an end.\n${ROUTE_USAGE}` }
  const text = rest.trim().replace(/\s+/g, ' ')
  if (!text) return { kind: 'error', text: `The rule itself is missing.\n${ROUTE_USAGE}` }
  return { kind: 'set', rule: { text, until, setAt: now } }
}

/** The rule in force, for the person: what `/route` prints. */
export function routingStatus(now = Date.now()): string {
  if (!rule || rule.until <= now) return 'No routing rule in force.'
  return `Routing rule in force until ${clock(rule.until)} (${left(rule.until - now)} left), set ${clock(rule.setAt)}: ${rule.text}`
}

/** The line the model reads while a rule is in force. */
export function routingLine(now = Date.now()): string | undefined {
  if (!rule || rule.until <= now) return undefined
  return `[routing rule from the user, temporary: ${left(rule.until - now)} left, ends ${clock(rule.until)}] ${rule.text} ` +
    `(The user set this by hand, knowing what the quota numbers cannot show. Until it ends, it decides the lane wherever the work fits the lane it names, ` +
    `over your standing lane and pace rules; it does not change which work a lane is fit for, or any limit. When this line is gone, route as usual.)`
}

/** What the person sees in the status line while a rule is in force. */
export function routingBadge(now = Date.now()): string | undefined {
  if (!rule || rule.until <= now) return undefined
  return `temp routing rule active until ${clock(rule.until)} (${left(rule.until - now)} left)`
}

/** The rule each loop (the main one, or a subagent by its id) was last told of, by its set time. */
const told = new Map<string, number>()
const ENDED = '[routing rule from the user: ended] The temporary routing rule is over. Route as usual.'

/** The rule's line, noting that this loop has now read it; or, once, that the rule it knew has ended. */
function routingFor(loop: string, now: number): string | undefined {
  const line = routingLine(now)
  if (line && rule) {
    told.set(loop, rule.setAt)
    return line
  }
  return told.delete(loop) ? ENDED : undefined
}

/**
 * What a loop has not been told yet: a rule new to it, or the end of the one it knew.
 * It rides on the loop's next tool call, so a thread that is mid-turn when the rule is
 * set or cleared learns of it without waiting for its next prompt or spawn.
 */
export function routingNews(loop: string, now = Date.now()): string | undefined {
  const live = rule && rule.until > now ? rule : undefined
  return live && told.get(loop) === live.setAt ? undefined : routingFor(loop, now)
}

/** Everything a loop reads about lanes at a prompt or a spawn: the rule in force, then the quota line. */
export function laneContext(loop = 'main'): string[] {
  return [routingFor(loop, Date.now()), quotaLine()].filter((line): line is string => line !== undefined)
}
