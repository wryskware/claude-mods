// codex-lane: run worker jobs on Codex, or on Antigravity (Gemini), in the background.
//
// The model calls `dispatch` with a self-contained brief, as it would spawn a
// background Agent. The job runs detached (`setsid`), outside this module, so a
// reload or a restart never kills it; everything it writes lands in
// ~/.cache/codex-lane/<id>/. A 5s timer watches for the DONE marker and, when it
// appears, hands the final report to the model: mid-turn as context on the main
// loop's next tool result, otherwise as a prompt, which wakes an idle session the
// way a finished background agent's notification does. The disk is the source of
// truth: after a reload the timer picks the jobs up again from there.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentRow, DispatchInput, JobView } from '../types'
import { applyClaudeSessions, applyQuotaReport, applyRoutingRule, countSpawn, endQuotaRefresh, laneContext, parseRoute, routingBadge, routingNews, routingStatus, startQuotaRefresh } from './quota'

const PLUGIN = 'codex-lane'
const PANE = 'codex-lane'
const TICK_MS = 5000
const REPORT_LIMIT = 20000

const jobsAtom = atom({ plugin: 'codex-lane', key: 'jobs' } as const, [] as JobView[])
const agentsAtom = atom({ plugin: 'codex-lane', key: 'agents' } as const, [] as AgentRow[])
const nowAtom = atom({ plugin: 'codex-lane', key: 'now' } as const, 0)

type Engine = 'codex' | 'antigravity'
const ENGINES: Engine[] = ['codex', 'antigravity']
const ENGINE_NAME: Record<Engine, string> = { codex: 'Codex', antigravity: 'Antigravity' }

/** Reasoning efforts. Codex takes `model_reasoning_effort`; agy models carry the effort in their id. */
const EFFORTS: Record<Engine, string[]> = {
  codex: ['low', 'medium', 'high', 'xhigh', 'max'],
  antigravity: ['low', 'medium', 'high', 'xhigh'],
}
/** Codex model family used when `model` is omitted; resolved to its newest version. */
const CODEX_DEFAULT_FAMILY = 'sol'
/** Gemini family used when `model` is omitted; resolved to its newest version from `agy models`. */
const AGY_DEFAULT_FAMILY = 'hydrogen'
/** `agy models` takes ~2s and goes to the network; reuse its listing for this long. */
const AGY_MODELS_TTL_MS = 10 * 60_000
/** agy takes the prompt as an argument, and Linux caps one argument at 128 KiB. */
const AGY_BRIEF_LIMIT = 100_000
/** Antigravity's own state, writable inside its sandbox. */
const AGY_STATE_DIRS = ['.gemini', '.cache/antigravity', '.config/Antigravity']

// One job, detached. Its stdio is closed first so `$.process.run` returns at
// once; `setsid` makes it a process group of its own, so cancel kills the tree.
const RUNNER = `exec </dev/null >/dev/null 2>&1
dir=$1; shift
echo $$ > "$dir/pid"
codex exec "$@" - < "$dir/brief.md" > "$dir/events.jsonl" 2> "$dir/stderr.log"
code=$?
[ -e "$dir/exit" ] || echo "$code" > "$dir/exit"
touch "$dir/DONE"`

// The same for Antigravity: "$@" is the whole command (bwrap … agy …), and agy
// takes the brief as -p's argument. Its --output-format json reply lands in
// events.jsonl; the module turns it into last.md when the job ends.
const AGY_RUNNER = `exec </dev/null >/dev/null 2>&1
dir=$1; shift
echo $$ > "$dir/pid"
"$@" -p "$(cat "$dir/brief.md")" > "$dir/events.jsonl" 2> "$dir/stderr.log"
code=$?
[ -e "$dir/exit" ] || echo "$code" > "$dir/exit"
touch "$dir/DONE"`

type Meta = {
  id: string
  /** Absent on jobs from before Antigravity: those are Codex. */
  engine?: Engine
  session: string
  description: string
  effort: string
  model?: string
  cwd: string
  startedAt: number
  args: string[]
}

/** Optional per-workspace sandbox exceptions, read from <dir>/.claude/codex-lane.json. */
type WorkspaceConfig = { sandbox?: string; network?: boolean; addDirs?: string[] }

let root: string | undefined
let ticking = false
/** Finished jobs never change again; keep them out of the per-tick reads. */
const finished = new Map<string, JobView>()

async function jobsRoot($: EngineInterface): Promise<string> {
  if (!root) {
    const home = (await $.process.run(['printenv', 'HOME'])).stdout.trim()
    root = `${home}/.cache/codex-lane`
  }
  return root
}

async function readText($: EngineInterface, path: string): Promise<string | undefined> {
  return $.fs.read(path).catch(() => undefined)
}

type CachedModel = { slug: string; visibility?: string; supported_reasoning_levels?: { effort: string }[] }

/** Version of a `gpt-<version>-<family>` slug as numbers, e.g. gpt-6.2-sol → [6, 2]. */
function slugParts(slug: string): { version: number[]; family: string } | undefined {
  const [, version, family] = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(slug) ?? []
  return version && family ? { version: version.split('.').map(Number), family } : undefined
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  }
  return false
}

/**
 * Resolves a Codex `model`: a family name (`sol`, `astra`, …) becomes the newest
 * listed `gpt-<version>-<family>` in Codex's own catalog (~/.codex/models_cache.json,
 * which the CLI refreshes on every run); a full slug passes through. Returns the
 * catalog entry when there is one, so the effort can be checked against it.
 */
async function resolveCodexModel(
  $: EngineInterface,
  requested: string,
): Promise<{ slug: string; entry?: CachedModel } | { error: string }> {
  const home = (await $.process.run(['printenv', 'HOME'])).stdout.trim()
  let models: CachedModel[] = []
  try {
    models = (JSON.parse((await readText($, `${home}/.codex/models_cache.json`)) ?? '{}').models ?? []) as CachedModel[]
  } catch {
    // Unreadable catalog: full slugs still pass through below.
  }
  const exact = models.find(m => m.slug === requested)
  if (exact || requested.includes('-')) return { slug: requested, entry: exact }

  let best: { entry: CachedModel; version: number[] } | undefined
  for (const entry of models) {
    const parts = slugParts(entry.slug)
    if (!parts || parts.family !== requested || entry.visibility === 'hide') continue
    if (!best || newer(parts.version, best.version)) best = { entry, version: parts.version }
  }
  if (best) return { slug: best.entry.slug, entry: best.entry }
  const families = [...new Set(models.flatMap(m => slugParts(m.slug)?.family ?? []))]
  return {
    error: models.length
      ? `No Codex model family "${requested}"; known families: ${families.join(', ')} (or pass a full slug).`
      : `Codex's model catalog (~/.codex/models_cache.json) is missing or unreadable, so "${requested}" can't be resolved; pass a full slug such as gpt-6.2-sol, or run codex once to refresh it.`,
  }
}

let agyModels: { at: number; ids: string[] } | undefined

/** Model ids from `agy models` (`<id>\t<name>` lines), cached; empty when agy can't list them. */
async function listAgyModels($: EngineInterface): Promise<string[]> {
  if (agyModels && Date.now() - agyModels.at < AGY_MODELS_TTL_MS) return agyModels.ids
  const out = await $.process.run(['timeout', '20', 'agy', 'models'])
  const ids = out.exitCode === 0 ? out.stdout.split('\n').flatMap(l => /^(\S+)\t/.exec(l)?.[1] ?? []) : []
  if (ids.length) agyModels = { at: Date.now(), ids }
  return ids
}

/**
 * Resolves an Antigravity model to the id agy takes. agy ids carry the effort as
 * a suffix (`gemini-4-neon-high`). A family name (`hydrogen`, `neon`, `carbon`,
 * `flash`, …) becomes the newest listed `gemini-<version>-<family>`; a full id,
 * with or without its effort suffix, is used as is. The effort is checked against
 * the variants agy lists for that model.
 */
async function resolveAgyModel(
  $: EngineInterface,
  requested: string,
  effort: string,
): Promise<{ model: string } | { error: string }> {
  const ids = await listAgyModels($)
  const variants = new Map<string, string[]>()
  for (const id of ids) {
    const [, base, level] = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id) ?? []
    if (base && level) variants.set(base, [...(variants.get(base) ?? []), level])
  }

  let base = requested.replace(/-(low|medium|high|xhigh|max)$/, '')
  if (!requested.includes('-')) {
    let best: { base: string; version: number[] } | undefined
    for (const b of variants.keys()) {
      const [, version, family] = /^gemini-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(b) ?? []
      if (!version || family !== requested) continue
      const v = version.split('.').map(Number)
      if (!best || newer(v, best.version)) best = { base: b, version: v }
    }
    if (!best) {
      const families = [...new Set([...variants.keys()].flatMap(b => /^gemini-[\d.]+-([a-z]+)$/.exec(b)?.[1] ?? []))]
      return {
        error: ids.length
          ? `No Gemini model family "${requested}" in \`agy models\`; known families: ${families.join(', ')} (or pass a full id).`
          : `\`agy models\` failed, so "${requested}" can't be resolved; pass a full id such as gemini-4-hydrogen.`,
      }
    }
    base = best.base
  }

  const levels = variants.get(base)
  if (levels && !levels.includes(effort)) return { error: `${base} doesn't take effort "${effort}"; it takes ${levels.join(', ')}.` }
  return { model: `${base}-${effort}` }
}

function engineOf(meta: Meta): Engine {
  return meta.engine ?? 'codex'
}

/** Writes an Antigravity job's last.md from its JSON reply, once. */
async function writeAgyReport($: EngineInterface, dir: string) {
  if (await $.fs.exists(`${dir}/last.md`)) return
  const text = (await readText($, `${dir}/events.jsonl`))?.trim()
  if (!text) return
  try {
    const out = JSON.parse(text) as { status?: string; response?: string }
    const head = out.status && out.status !== 'SUCCESS' ? `(Antigravity status ${out.status})\n\n` : ''
    await $.fs.write(`${dir}/last.md`, `${head}${out.response ?? ''}`)
  } catch {
    // Not JSON (agy failed before replying): the report falls back to stderr.
  }
}

async function workspaceConfig($: EngineInterface, cwd: string): Promise<WorkspaceConfig> {
  for (let dir = cwd.replace(/\/+$/, ''); ; dir = dir.slice(0, dir.lastIndexOf('/'))) {
    const text = await readText($, `${dir}/.claude/codex-lane.json`)
    if (text !== undefined) return JSON.parse(text) as WorkspaceConfig
    if (!dir) return {}
  }
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}

function statusOf(exit: string): JobView['status'] {
  if (exit === 'cancelled') return 'cancelled'
  return exit === '0' ? 'done' : 'failed'
}

/**
 * Finished jobs' reports not yet handed to the model, by job id. A plugin's
 * `$.prompt.submit` only runs once the session is idle, so a report submitted
 * mid-turn would sit queued until the turn ends. Instead, while the main loop
 * is in a turn, reports ride as context on its next tool result; when it's idle
 * (or the turn ends with reports still waiting) they're submitted as a prompt.
 * The `notified` marker is written only on delivery, so after a reload the tick
 * re-queues anything that hadn't reached the model.
 */
const pending = new Map<string, string>()
/** True between the main loop's `turn.start` and `turn.complete`. */
let turnRunning = false

/** Empties the queue (synchronously, so two callers never deliver one report twice) and marks each delivered. */
async function takePending($: EngineInterface): Promise<string[]> {
  const taken = [...pending]
  pending.clear()
  const base = await jobsRoot($)
  for (const [id] of taken) await $.fs.write(`${base}/${id}/notified`, '')
  return taken.map(([, text]) => text)
}

async function submitPending($: EngineInterface) {
  const texts = await takePending($)
  if (texts.length) void $.prompt.submit({ text: texts.join('\n\n---\n\n') })
}

async function queueReport($: EngineInterface, meta: Meta, dir: string, view: JobView) {
  if (pending.has(meta.id)) return
  pending.set(meta.id, await reportText($, meta, dir, view))
  if (!turnRunning) await submitPending($)
}

async function reportText($: EngineInterface, meta: Meta, dir: string, view: JobView): Promise<string> {
  const report = (await readText($, `${dir}/last.md`))?.trim() ?? ''
  const parts = [
    `[codex-lane] ${ENGINE_NAME[engineOf(meta)]} job ${meta.id} (${meta.description}) ${view.status} after ${duration(
      (view.endedAt ?? meta.startedAt) - meta.startedAt,
    )}.`,
  ]
  if (report) {
    parts.push(report.length > REPORT_LIMIT
      ? `${report.slice(0, REPORT_LIMIT)}\n\n…(report cut; call result("${meta.id}") for the rest)`
      : report)
  } else {
    const stderr = (await readText($, `${dir}/stderr.log`))?.trim() ?? ''
    parts.push(`No final report. stderr tail:\n${stderr.slice(-4000) || '(empty)'}`)
  }
  parts.push(`Logs: ${dir}/ (events.jsonl, stderr.log, last.md)`)
  return parts.join('\n\n')
}

/** Asks ai-usagebar for a new quota sample when the last one is stale. */
async function refreshQuota($: EngineInterface) {
  if (!startQuotaRefresh()) return
  try {
    const ran = await $.process.run(['ai-usagebar', 'usage', '--json'], { timeoutMs: 60_000 })
    if (ran.exitCode === 0) applyQuotaReport(ran.stdout)
  } catch {
    // Not installed or timed out: keep the last sample and try again later.
  } finally {
    endQuotaRefresh()
  }
}

/** The routing rule is one file for every session on the machine (see quota.ts). */
async function rulePath($: EngineInterface): Promise<string> {
  return `${await jobsRoot($)}/routing-rule.json`
}

async function tick($: EngineInterface) {
  void refreshQuota($)
  void rulePath($).then(async path => applyRoutingRule(await readText($, path))).catch(() => {})
  void jobsRoot($).then(async base => {
    const dir = `${base}/../cc-usage/claude-sessions`
    const files = (await $.fs.list(dir).catch(() => [])).filter(e => e.kind !== 'dir' && e.name.endsWith('.json'))
    applyClaudeSessions(await Promise.all(files.map(e => readText($, `${dir}/${e.name}`))))
  }).catch(() => {})
  if (ticking) return
  ticking = true
  try {
    const base = await jobsRoot($)
    const session = await $.session.id()
    const now = Date.now()
    const views: JobView[] = []

    for (const entry of await $.fs.list(base).catch(() => [])) {
      if (entry.kind !== 'dir') continue
      const known = finished.get(entry.name)
      if (known) {
        views.push(known)
        continue
      }
      const dir = `${base}/${entry.name}`
      const metaText = await readText($, `${dir}/meta.json`)
      if (!metaText) continue
      const meta = JSON.parse(metaText) as Meta
      if (meta.session !== session) continue

      let isDone = await $.fs.exists(`${dir}/DONE`)
      if (!isDone) {
        // A runner that died without its marker (a reboot, a kill -9) is lost.
        const pid = (await readText($, `${dir}/pid`))?.trim()
        const alive = pid ? (await $.process.run(['kill', '-0', pid])).exitCode === 0 : true
        if (!alive && !(await $.fs.exists(`${dir}/DONE`))) {
          await $.fs.write(`${dir}/exit`, 'lost\n')
          await $.fs.write(`${dir}/DONE`, '')
        }
        isDone = await $.fs.exists(`${dir}/DONE`)
      }

      const view: JobView = {
        id: meta.id,
        engine: engineOf(meta),
        description: meta.description,
        effort: meta.effort,
        cwd: meta.cwd,
        startedAt: meta.startedAt,
        status: 'running',
      }
      if (isDone) {
        view.status = statusOf(((await readText($, `${dir}/exit`)) ?? '').trim())
        view.endedAt = (await $.fs.stat(`${dir}/DONE`)).mtimeMs
        finished.set(meta.id, view)
        if (view.engine === 'antigravity') await writeAgyReport($, dir)
        if (!(await $.fs.exists(`${dir}/notified`))) await queueReport($, meta, dir, view)
      }
      views.push(view)
    }

    views.sort((a, b) => a.startedAt - b.startedAt)
    const running = ENGINES.map(engine => {
      const n = views.filter(v => v.engine === engine && v.status === 'running').length
      return n ? `${engine === 'codex' ? 'codex' : 'agy'} ▸ ${n} running` : undefined
    }).filter(Boolean)
    const status = [routingBadge(), ...running].filter(Boolean)
    $.ui.status(status.length ? status.join(' · ') : undefined)

    const agents = (await $.agent.list()).map(a => ({
      id: a.id,
      description: a.description,
      type: a.type,
      status: a.status,
    }))
    await update($, jobsAtom, () => views)
    await update($, agentsAtom, () => agents)
    await update($, nowAtom, () => now)
  } finally {
    ticking = false
  }
}

/**
 * Starts an Antigravity job. agy's own --sandbox does not confine files, so
 * workspace-write is bubblewrap: the filesystem read-only except cwd, its git
 * dir, agy's state and any addDirs, with a private /tmp. agy needs the network
 * to reach Gemini, so `network` has no effect here.
 */
async function dispatchAgy(
  $: EngineInterface,
  input: DispatchInput,
  job: { id: string; dir: string; cwd: string; config: WorkspaceConfig },
) {
  const { id, dir, cwd, config } = job
  const resolved = await resolveAgyModel($, input.model ?? AGY_DEFAULT_FAMILY, input.effort)
  if ('error' in resolved) return { deny: resolved.error }
  const { model } = resolved
  const agy =['agy', '--model', model, '--output-format', 'json', '--dangerously-skip-permissions']

  const sandbox = config.sandbox ?? 'workspace-write'
  if (sandbox === 'read-only') return { deny: 'Antigravity has no read-only mode here; use codex for read-only work.' }
  let command: string[]
  if (sandbox === 'danger-full-access') {
    command = ['env', '-C', cwd, ...agy]
  } else {
    const home = (await $.process.run(['printenv', 'HOME'])).stdout.trim()
    const git = await $.process.run(['git', '-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    const writable = [
      cwd,
      ...AGY_STATE_DIRS.map(d => `${home}/${d}`),
      ...(git.exitCode === 0 ? [git.stdout.trim()] : []),
      ...(config.addDirs ?? []),
    ]
    command = [
      'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
      ...writable.flatMap(d => ['--bind-try', d, d]),
      '--die-with-parent', '--chdir', cwd,
      ...agy,
    ]
  }

  const meta: Meta = {
    id,
    engine: 'antigravity',
    session: await $.session.id(),
    description: input.description,
    effort: input.effort,
    model,
    cwd,
    startedAt: Date.now(),
    args: command,
  }
  await $.fs.write(`${dir}/brief.md`, input.brief)
  await $.fs.write(`${dir}/meta.json`, JSON.stringify(meta, null, 2))

  const started = await $.process.run(['setsid', '-f', 'bash', '-c', AGY_RUNNER, PLUGIN, dir, ...command])
  if (started.exitCode !== 0) {
    return { deny: `Could not start Antigravity: ${started.stderr.trim() || `exit ${started.exitCode}`}` }
  }
  void tick($)

  countSpawn('agy')
  const lanes = laneContext()
  return {
    ...(lanes.length ? { context: lanes } : {}),
    result: `Started Antigravity job ${id} (${model}; ${sandbox === 'danger-full-access' ? sandbox : 'bwrap workspace-write, network on'}) in ${cwd}. Its report arrives as a message when it finishes; don't poll. Logs: ${dir}/`,
  }
}

const DISPATCH_DESCRIPTION = `Start a worker job in the background on Codex (OpenAI; the default) or Antigravity (Google's agy CLI, Gemini models): the equivalent of spawning a background Agent worker.

Returns a job id at once. When the job finishes, its final report arrives as a new message, as a finished background agent's does: do not poll, sleep or wait for it.

\`brief\` must be self-contained, exactly as for an Agent worker: objective, deliverable, relevant files, constraints, decision authority, verification method, return format. Codex sees none of this conversation.

\`engine\`: \`codex\` (default) or \`antigravity\`.
- Codex: \`model\` is a family, resolved to its newest version from Codex's model catalog: \`sol\` (default; fast, go-to coding model) or \`astra\` (most capable, for complex work); \`terra\` and \`luna\` also resolve, and a full slug such as \`gpt-6.2-sol\` pins one. \`effort\` is low, medium, high, xhigh or max. Set \`worktree: true\` to run it in a separate git worktree.
- Antigravity: \`model\` is a Gemini family, resolved to its newest version from \`agy models\`: \`hydrogen\` (default; fast, everyday execution), \`neon\` (mid-tier, complex high-frequency work) or \`carbon\` (strongest, hardest long-horizon jobs); \`argon\` and \`flash\` also resolve, and a full id such as \`gemini-4-neon\` pins one. \`effort\` is low, medium, high or xhigh and picks the model's effort variant (not every model has xhigh). No \`worktree\`. The brief must be under 100k characters.

It runs in \`cwd\` (default: the session's) under a workspace-write sandbox (for Antigravity: bubblewrap, filesystem read-only except \`cwd\`, its git dir and agy's own state; network on), unless that workspace's .claude/codex-lane.json says otherwise.`

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'dispatch',
      description: DISPATCH_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          brief: { type: 'string', description: 'The self-contained task brief.' },
          description: { type: 'string', description: 'A short (3-5 word) label for the job.' },
          engine: { type: 'string', enum: ENGINES, description: 'codex (default) or antigravity.' },
          effort: { type: 'string', enum: EFFORTS.codex },
          cwd: { type: 'string', description: 'Absolute working directory; default the session cwd.' },
          model: {
            type: 'string',
            description: 'Codex: a family (sol, astra) for its newest version, or a full slug; Antigravity: an agy model id. Omit for the engine default.',
          },
          worktree: { type: 'boolean', description: 'Run in a separate git worktree.' },
        },
        required: ['brief', 'description', 'effort'],
      },
    })
    await $.tool.register({
      name: 'result',
      description:
        'Read a Codex or Antigravity job\'s status and its full final report. Only needed when the completion message cut the report short, or to check a job on request; never to poll.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    })
    await $.tool.register({
      name: 'cancel',
      description: 'Cancel a running Codex or Antigravity job (kills its whole process tree).',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    })
    await $.command.register({ name: 'codex', description: 'Show Codex and Antigravity jobs and Claude subagents in a pane' })

    await $.command.register({
      name: 'route',
      description: 'Set a temporary routing rule every session reads beside the quota line',
      argumentHint: '<4h | 18:00> <rule> | clear',
      immediate: true,
    })

    $.clock.every(TICK_MS, () => tick($))
    void tick($)
    return next(e)
  })

  on('tool.call', { tool: 'mcp__codex-lane__dispatch' }, async ($, e) => {
    // The matcher does not narrow `e` to this tool's input; the schema above holds it.
    const input = e as unknown as DispatchInput
    const { effort } = input
    const engine = input.engine ?? 'codex'
    if (!ENGINES.includes(engine)) return { deny: `Unknown engine "${engine}"; use ${ENGINES.join(' or ')}.` }
    if (!EFFORTS[engine].includes(effort)) {
      return { deny: `Unknown ${ENGINE_NAME[engine]} effort "${effort}"; use one of ${EFFORTS[engine].join(', ')}.` }
    }
    if (engine === 'antigravity') {
      if (input.worktree) return { deny: 'Antigravity has no worktree mode; make a worktree and pass it as cwd.' }
      if (input.brief.length > AGY_BRIEF_LIMIT) {
        return { deny: `Antigravity briefs must be under ${AGY_BRIEF_LIMIT} characters; point it at a file instead.` }
      }
    }

    const cwd = input.cwd ?? (await $.process.run(['pwd'])).stdout.trim()
    if (!(await $.fs.exists(cwd))) return { deny: `cwd ${cwd} does not exist.` }
    const config = await workspaceConfig($, cwd)

    const base = await jobsRoot($)
    const id = `${engine === 'codex' ? 'cx' : 'ag'}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const dir = `${base}/${id}`

    if (engine === 'antigravity') return dispatchAgy($, input, { id, dir, cwd, config })

    const resolved = await resolveCodexModel($, input.model ?? CODEX_DEFAULT_FAMILY)
    if ('error' in resolved) return { deny: resolved.error }
    const model = resolved.slug
    const levels = resolved.entry?.supported_reasoning_levels?.map(l => l.effort)
    if (levels && !levels.includes(effort)) {
      return { deny: `${model} doesn't take effort "${effort}"; it takes ${levels.join(', ')}.` }
    }

    const args = [
      '--json',
      '--skip-git-repo-check',
      '-C', cwd,
      '-o', `${dir}/last.md`,
      '-s', config.sandbox ?? 'workspace-write',
      '-c', `model_reasoning_effort="${effort}"`,
    ]
    args.push('-m', model)
    if (config.network) args.push('-c', 'sandbox_workspace_write.network_access=true')
    for (const extra of config.addDirs ?? []) args.push('--add-dir', extra)
    if (input.worktree) args.push('--worktree')

    const meta: Meta = {
      id,
      engine,
      session: await $.session.id(),
      description: input.description,
      effort,
      model,
      cwd,
      startedAt: Date.now(),
      args,
    }
    await $.fs.write(`${dir}/brief.md`, input.brief)
    await $.fs.write(`${dir}/meta.json`, JSON.stringify(meta, null, 2))

    const started = await $.process.run(['setsid', '-f', 'bash', '-c', RUNNER, PLUGIN, dir, ...args])
    if (started.exitCode !== 0) {
      return { deny: `Could not start Codex: ${started.stderr.trim() || `exit ${started.exitCode}`}` }
    }
    void tick($)

    const sandbox = [config.sandbox ?? 'workspace-write', config.network && 'network on'].filter(Boolean).join(', ')
    countSpawn('codex')
    const lanes = laneContext()
    return {
      ...(lanes.length ? { context: lanes } : {}),
      result: `Started Codex job ${id} (${model}, effort ${effort}; ${sandbox}${input.worktree ? ', own worktree' : ''}) in ${cwd}. Its report arrives as a message when it finishes; don't poll. Logs: ${dir}/`,
    }
  })

  on('tool.call', { tool: 'mcp__codex-lane__result' }, async ($, e) => {
    const { id } = e as unknown as { id: string }
    const dir = `${await jobsRoot($)}/${id}`
    if (!(await $.fs.exists(`${dir}/meta.json`))) return { deny: `No job ${id}.` }
    if (!(await $.fs.exists(`${dir}/DONE`))) return { result: `Job ${id} is still running. Logs: ${dir}/` }
    if (id.startsWith('ag-')) await writeAgyReport($, dir)
    const exit = ((await readText($, `${dir}/exit`)) ?? '').trim()
    const report = (await readText($, `${dir}/last.md`))?.trim()
    const stderr = report ? '' : `\n\nstderr tail:\n${((await readText($, `${dir}/stderr.log`)) ?? '').slice(-4000)}`
    return { result: `Job ${id}: ${statusOf(exit)} (exit ${exit}).\n\n${report || '(no final report)'}${stderr}` }
  })

  on('tool.call', { tool: 'mcp__codex-lane__cancel' }, async ($, e) => {
    const { id } = e as unknown as { id: string }
    const dir = `${await jobsRoot($)}/${id}`
    if (!(await $.fs.exists(`${dir}/meta.json`))) return { deny: `No job ${id}.` }
    if (await $.fs.exists(`${dir}/DONE`)) return { result: `Job ${id} already finished.` }
    // The cancel is its own notice: mark it notified so no completion prompt follows.
    await $.fs.write(`${dir}/notified`, '')
    await $.fs.write(`${dir}/exit`, 'cancelled\n')
    const pid = (await readText($, `${dir}/pid`))?.trim()
    if (pid) await $.process.run(['kill', '-s', 'TERM', '--', `-${pid}`])
    await $.fs.write(`${dir}/DONE`, '')
    void tick($)
    return { result: `Cancelled job ${id}.` }
  })

  // The quota line rides beside each prompt and after each spawn, so the model
  // can choose a lane with no call of its own.
  on('prompt.submit', ($, e, next) => {
    const lanes = laneContext()
    return next(lanes.length ? { ...e, context: [...(e.context ?? []), ...lanes] } : e)
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    countSpawn('claude')
    const lanes = laneContext(e.agentId ?? 'main')
    return lanes.length ? { ...ran, context: [...(ran.context ?? []), ...lanes] } : ran
  })

  // Report delivery (see `pending`). A subagent's run raises no turn.start, and
  // its turn.complete and tool calls carry its agentId, so only the main loop counts.
  on('turn.start', ($, e, next) => {
    turnRunning = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const ended = await next(e)
    if (!e.agentId) {
      turnRunning = false
      await submitPending($)
    }
    return ended
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    // A routing rule set or ended since this loop last read it (an Agent call carries it already).
    const news = e.tool === 'Agent' ? undefined : routingNews(e.agentId ?? 'main')
    const reports = !e.agentId && pending.size ? await takePending($) : []
    const extra = [...(news ? [news] : []), ...reports]
    return extra.length ? { ...ran, context: [...(ran.context ?? []), ...extra] } : ran
  })

  // `/route`: sets, shows or ends the routing rule. This session takes it at once;
  // the others read the file on their next tick.
  on('command.run', { command: 'route' }, async ($, e) => {
    const typed = parseRoute(e.args, Date.now())
    if (typed.kind === 'error') return { text: typed.text, isTextDisplayOnly: true }
    if (typed.kind !== 'show') {
      const text = typed.kind === 'set' ? JSON.stringify(typed.rule, null, 2) : '{}'
      await $.fs.write(await rulePath($), text)
      applyRoutingRule(text)
      void tick($)
    }
    const status = routingStatus()
    return {
      text: typed.kind === 'clear' ? 'Routing rule ended. Each session is told at its next tool call or prompt.'
        : typed.kind === 'set' ? `${status}\nEvery session reads it at its next tool call or prompt, and again at each spawn.`
        : status,
      isTextDisplayOnly: true,
    }
  })

  on('command.run', { command: 'codex' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Workers' })
    void tick($)
    return { text: 'Workers pane opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const jobs = await read($, jobsAtom)
    const agents = await read($, agentsAtom)
    const now = await read($, nowAtom)
    const COLOR: Record<JobView['status'], string> = {
      running: 'warning',
      done: 'success',
      failed: 'error',
      cancelled: 'inactive',
    }

    return (
      <Box flexDirection="column">
        {ENGINES.map(engine => {
          const mine = jobs.filter(job => (job.engine ?? 'codex') === engine)
          return (
            <Box flexDirection="column">
              <Text bold>{ENGINE_NAME[engine]}</Text>
              {mine.length === 0 && <Text dimColor>{`  No ${ENGINE_NAME[engine]} jobs this session.`}</Text>}
              {mine.map(job => (
                <Text wrap="truncate-end">
                  <Text color={COLOR[job.status]}>{job.status === 'running' ? '▸' : job.status === 'done' ? '✓' : '✗'}</Text>
                  {` ${job.description}  `}
                  <Text dimColor>
                    {`${job.effort} · ${duration((job.endedAt ?? now) - job.startedAt)} · ${job.id}`}
                  </Text>
                </Text>
              ))}
              <Text> </Text>
            </Box>
          )
        })}
        <Text bold>Claude</Text>
        {agents.length === 0 && <Text dimColor>  No subagents this session.</Text>}
        {agents.map(agent => (
          <Text wrap="truncate-end">
            <Text color={agent.status === 'running' ? 'warning' : agent.status === 'completed' ? 'success' : 'inactive'}>
              {agent.status === 'running' ? '▸' : agent.status === 'completed' ? '✓' : '·'}
            </Text>
            {` ${agent.description}  `}
            <Text dimColor>{`${agent.type} · ${agent.status}`}</Text>
          </Text>
        ))}
      </Box>
    )
  })
}
