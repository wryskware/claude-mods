// labd-watch under `claude plugin test`. Every `lab` call is answered by a fake
// below (`process.run`); the real daemon is never called. Times are the mocked clock's.

import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const T0 = 1_796_680_000_000 // ms
const MIN = 60_000
const ID = '1207-134200-slot-BUNCH-TESTS-0a27'
const SESSION = 'S1'

type Row = Record<string, unknown> & { id: string; state: string }

function row(id: string, state: string, more: Record<string, unknown> = {}, spec: Record<string, unknown> = {}): Row {
  return {
    id,
    kind: 'command',
    name: 'x',
    state,
    spec: JSON.stringify({ kind: 'command', ...spec }),
    out: null,
    submitted: T0 / 1000,
    started: null,
    finished: null,
    reason: null,
    ...more,
  }
}

type World = {
  /** Rows `lab status --json` (active only) prints. */
  active: Row[]
  /** Extra rows `lab status --json --all` prints. */
  ended: Row[]
  /** 'ok', a non-zero exit, or a call that is cut (timeout). */
  lab: 'ok' | 'exit-1' | 'timeout'
  labCalls: string[][]
  prompts: string[]
  notified: string[]
  status: (string | undefined)[]
  idle: boolean
  agents: { id: string; status: string }[]
  /** labd's events.jsonl, one JSON line each; undefined: no such file. */
  events?: string[]
}

const EVENTS = '/home/u/.local/state/labd/events.jsonl'
const eventsText = (w: World) => (w.events ?? []).map(line => `${line}\n`).join('')

/** Answers every `$` call the mod makes, as the engine and the host would. */
function world(on: On, store: Record<string, unknown> = {}, init: Partial<World> = {}) {
  const w: World = {
    active: [],
    ended: [],
    lab: 'ok',
    labCalls: [],
    prompts: [],
    notified: [],
    status: [],
    idle: false,
    agents: [],
    ...init,
  }
  const clock = mock.clock(on, { now: T0 })
  // `$.store` from memory, as the engine keeps a plugin's own (mock.store's semantics, readable here).
  const kept = new Map<string, unknown>(Object.entries(store))
  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => {
    kept.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    kept.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...kept.keys()] }))
  mock.env(on, { HOME: '/home/u' })
  const session = mock.session(on)

  on('process.run', (_, e) => {
    if (e.argv[0] !== 'lab') throw new Error(`unexpected command ${e.argv.join(' ')}`)
    // The mod may only read: nothing but `lab status --json`.
    expect(e.argv.slice(0, 3)).toEqual(['lab', 'status', '--json'])
    w.labCalls.push([...e.argv])
    if (w.lab === 'timeout') return { deny: 'still running after 30000 ms' }
    if (w.lab === 'exit-1') return { value: { exitCode: 1, stdout: '', stderr: 'database is locked', isStdoutTruncated: false, isStderrTruncated: false } }
    const rows = e.argv.includes('--all') ? [...w.active, ...w.ended] : w.active
    return { value: { exitCode: 0, stdout: JSON.stringify(rows), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', () => ({ value: false }))
  on('fs.stat', (_, e) =>
    e.path === EVENTS && w.events
      ? { value: { kind: 'file' as const, size: eventsText(w).length, mtimeMs: 0, isLink: false } as never }
      : { deny: 'ENOENT' },
  )
  on('fs.read', (_, e) => {
    if (e.path !== EVENTS || !w.events) return { deny: 'ENOENT' }
    const text = eventsText(w) // ASCII: bytes and characters agree
    const from = e.offset ?? 0
    return { value: text.slice(from, e.length !== undefined ? from + e.length : undefined) }
  })
  on('session.id', () => ({ value: SESSION }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.repo', () => ({ value: { root: '/repo', remote: null, internal: false, name: null } }))
  on('session.info', () => ({ value: { state: { status: w.idle ? 'idle' : 'busy' } } as never }))
  on('agent.list', () => ({ value: w.agents as never }))
  on('ui.status', (_, e) => {
    w.status.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', (_, e) => {
    w.notified.push(e.text)
    return { value: { isSent: true, channel: 'test' } as never }
  })
  on('command.register', () => ({ value: { command: 'labd' } }))
  on('prompt.submit', (_, e) => {
    w.prompts.push(e.text)
    return { text: e.text }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', () => ({}) as never)
  return { w, clock, session, kept }
}

/** The mod's rows in a conversation (main when agentId is undefined). */
function alerts(session: ReturnType<typeof mock.session>, agentId?: string): string[] {
  return session
    .appended()
    .filter(r => r.agentId === agentId)
    .map(r => r.message.content.map(b => ('text' in b ? String(b.text) : '')).join(''))
    .filter(text => text.includes('labd-watch'))
}

function tracked(job: Record<string, unknown>) {
  return {
    id: ID,
    submittedAt: T0,
    session: SESSION,
    command: 'lab submit jobs/bench.json',
    cwd: '/repo',
    repo: '/repo',
    waitLevel: 0,
    labdLevel: 0,
    missing: 0,
    ...job,
  }
}

const start = ($: Engine) =>
  $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

test('a submit is recorded with its agent and answered with its state', async ($, on) => {
  const { w, kept } = world(on, {}, {
    active: [row(ID, 'pending', { reason: 'host full' }, { _confined: 'can run only on desktop' })],
  })
  on('tool.call', () => ({
    result: { stdout: `${ID}\n`, stderr: 'lab: warning: can run only on desktop\n', interrupted: false },
  }))

  const ran = await $.tool.call({ tool: 'Bash', command: 'lab submit jobs/bench.json', agentId: 'a1' })

  expect(kept.get(`job:${ID}`)).toMatchObject({
    id: ID,
    agentId: 'a1',
    session: SESSION,
    command: 'lab submit jobs/bench.json',
    cwd: '/repo',
    submittedAt: T0,
  })
  const context = (ran.context ?? []).join('\n')
  expect(context).toContain(`labd-watch is tracking ${ID}; you will be told if it is stuck, and when it ends.`)
  expect(context).toContain('pending')
  expect(context).toContain('host full')
  expect(context).toContain('can run only on desktop')
  expect(w.status.at(-1)).toMatch(/^labd: 1 job/)
})

test('a command that only mentions a submit in quoted text, or lists older jobs, records nothing', async ($, on) => {
  const OLD = '1207-120000-view-distance-warm-tip-40f2'
  const { kept } = world(on, {}, {
    active: [row(OLD, 'running', { submitted: T0 / 1000 - 300 }), row(ID, 'running', { submitted: T0 / 1000 - 300 })],
  })
  on('tool.call', () => ({ result: { stdout: `${OLD}\n${ID}\n`, stderr: '', interrupted: false } }))

  // A commit message that says "lab submit", followed by a status listing other sessions' jobs.
  const quoted = await $.tool.call({ tool: 'Bash', command: 'git merge x -m "lab submit refuses a whole suite" && lab status' })
  expect(quoted.context).toBeUndefined()
  // A real submit whose output also names jobs labd already had before the command began.
  const real = await $.tool.call({ tool: 'Bash', command: 'lab submit job.toml; lab status' })
  expect(real.context).toBeUndefined()
  expect(kept.get(`job:${OLD}`)).toBeUndefined()
  expect(kept.get(`job:${ID}`)).toBeUndefined()
})

test('a cargo-slot build and a refused spec are not recorded', async ($, on) => {
  const SLOT = '1207-135653-slot-FINE-MOVE-d02b'
  const slotSpec = { quick: true, argv: ['env', 'bash', '-c', 'cd "$SLOT_HERE"; exec "$@"', 'cargo-slot', 'cargo', 'nextest'] }
  const { w, kept } = world(on, {}, { active: [row(SLOT, 'pending', {}, slotSpec), row(ID, 'pending', {}, { quick: true })] })
  let output = { stdout: `${SLOT}\nout /build/x\n`, stderr: '' }
  on('tool.call', () => ({ result: { ...output, interrupted: false } }))

  const slot = await $.tool.call({ tool: 'Bash', command: '/build/cubarium-tools/cargo-slot.sh FINE nextest run' })
  expect(slot.context).toBeUndefined()
  expect(w.labCalls).toHaveLength(0)

  // A slot build beside a real quick job: only the quick job is watched.
  output = { stdout: `${SLOT}\n${ID}\nout /build/y\n`, stderr: '' }
  const both = await $.tool.call({ tool: 'Bash', command: 'cargo-slot.sh FINE check && lab quick -- ./bench.sh' })
  expect((both.context ?? []).join('\n')).toContain(`labd-watch is tracking ${ID}`)
  expect(kept.get(`job:${SLOT}`)).toBeUndefined()
  expect(kept.get(`job:${ID}`)).toBeDefined()

  // labd refused it: no id printed, nothing added.
  output = { stdout: '', stderr: 'lab: error: confine = "refuse" and can run only on desktop\n' }
  const refused = await $.tool.call({ tool: 'Bash', command: 'lab submit bad.json' })
  expect(refused.context).toBeUndefined()
  expect([...kept.keys()]).toEqual([`job:${ID}`])
})

test('a job crossing 20 minutes of waiting alerts its subagent once', async ($, on) => {
  const { w, clock, session, kept } = world(on, { [`job:${ID}`]: tracked({ agentId: 'a1' }) }, {
    active: [row(ID, 'pending', { reason: 'host full' })],
    agents: [{ id: 'a1', status: 'running' }],
  })
  await start($)
  await clock.settle()

  await clock.advance(18 * MIN)
  expect(alerts(session, 'a1')).toHaveLength(0)

  await clock.advance(4 * MIN) // 22 min
  const sent = alerts(session, 'a1')
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain(ID)
  expect(sent[0]).toContain('host full')
  expect(sent[0]).toMatch(/waited 2\d min/)
  expect(sent[0]).toContain("not the user's words")

  await clock.advance(30 * MIN) // 52 min: still below the next level
  expect(alerts(session, 'a1')).toHaveLength(1)
  expect(alerts(session)).toHaveLength(0) // nothing to main
  expect(w.prompts).toHaveLength(0)
})

test('an ended job alerts the main conversation and is dropped', async ($, on) => {
  const { w, clock, session, kept } = world(on, { [`job:${ID}`]: tracked({}) }, {
    ended: [row(ID, 'done', { out: '/runs/lab/x', reason: 'ok: run done rc=0' })],
  })
  await start($)
  await clock.settle()

  const sent = alerts(session)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain(`Job ${ID} ended: done`)
  expect(sent[0]).toContain('read the output in /runs/lab/x')
  expect(kept.get(`job:${ID}`)).toBeUndefined()
  expect(w.prompts).toHaveLength(0) // a done job wakes nobody

  await clock.advance(2 * MIN)
  expect(alerts(session)).toHaveLength(1)
})

test('an aborted job wakes an idle main session with one prompt', async ($, on) => {
  const { w, clock, session, kept } = world(on, { [`job:${ID}`]: tracked({ agentId: 'gone' }) }, {
    ended: [row(ID, 'aborted', { out: '/runs/lab/x', reason: 'aborted: task test failed: exit 101' })],
    idle: true,
  })
  await start($)
  await clock.settle()

  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain(`Job ${ID} ended: aborted`)
  expect(w.prompts[0]).toContain('exit 101')
  expect(alerts(session)).toHaveLength(0)
})

test('an orphan of an ended session in this repository is reported at start and adopted', async ($, on) => {
  const live = '1207-140000-other-1111'
  const { clock, session, kept } = world(
    on,
    {
      [`job:${ID}`]: tracked({ session: 'S0', agentId: 'old' }),
      'session:S0': { beat: T0 - 60 * MIN, ended: true },
      [`job:${live}`]: tracked({ id: live, session: 'S2' }),
      'session:S2': { beat: T0 }, // still running: its jobs stay its own
    },
    { active: [row(ID, 'pending', { reason: 'host full' }), row(live, 'pending')] },
  )
  await start($)
  await clock.settle()

  const sent = alerts(session)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('earlier session')
  expect(sent[0]).toContain(`${ID}: still pending`)
  expect(sent[0]).not.toContain(live)
  expect(kept.get(`job:${ID}`)).toMatchObject({ session: SESSION, adoptedFrom: 'S0' })
  expect(kept.get(`job:${ID}`)).not.toHaveProperty('agentId')
  expect(kept.get(`job:${live}`)).toMatchObject({ session: 'S2' })
})

test('lab status failing or timing out does not throw and alerts nothing', async ($, on) => {
  const { w, clock, session, kept } = world(on, { [`job:${ID}`]: tracked({ submittedAt: T0 - 90 * MIN }) }, {
    lab: 'timeout',
  })
  on('tool.call', () => ({ result: { stdout: `${ID}\n`, stderr: '', interrupted: false } }))
  await start($)
  await clock.advance(4 * MIN)
  w.lab = 'exit-1'
  await clock.advance(4 * MIN)

  expect(w.labCalls.length).toBeGreaterThan(0)
  expect(alerts(session)).toHaveLength(0)
  expect(w.prompts).toHaveLength(0)
  expect(kept.get(`job:${ID}`)).toMatchObject({ waitLevel: 0 })

  const ran = await $.tool.call({ tool: 'Bash', command: 'lab submit jobs/bench.json' })
  expect(ran.context).toBeUndefined()
  expect(await $.command.run({ command: 'labd', args: '' } as never)).toHaveProperty('text')
})

// Running jobs gone wrong: overrun, idle, test-failed (labd's new events and status fields),
// and the mod's own est_h check on a labd without them.

const ev = (o: Record<string, unknown>) => JSON.stringify({ job: ID, task: 'test', host: 'desktop', ...o })
const running = (more: Record<string, unknown> = {}, spec: Record<string, unknown> = {}) =>
  row(ID, 'running', { started: T0 / 1000, out: '/runs/lab/x', ...more }, spec)

test('each running-job event alerts its subagent once per kind and level', async ($, on) => {
  const { w, clock, session, kept } = world(on, { [`job:${ID}`]: tracked({ agentId: 'a1' }) }, {
    active: [running()],
    agents: [{ id: 'a1', status: 'running' }],
    events: [],
  })
  await start($)
  await clock.settle()
  expect(alerts(session, 'a1')).toHaveLength(0)

  w.events!.push(
    ev({ event: 'overrun', ran_s: 7200, expected_s: 3000, level: 1, basis: 'est_h' }),
    ev({ event: 'idle', idle_s: 900, level: 1, what: 'gpu' }),
    ev({ event: 'test-failed', first: 'test sim::tick_order ... FAILED' }),
  )
  await clock.advance(2 * MIN)
  const sent = alerts(session, 'a1')
  expect(sent).toHaveLength(1) // one message for the pass
  const text = sent[0]!
  expect(text).toContain(`Job ${ID} (task test on desktop) has run 2 h against an expected 50 min`)
  expect(text).toContain('it has run 2.4 times its expected time: check its log in /runs/lab/x for progress')
  expect(text).toContain('has been idle for 15 min')
  expect(text).toContain('it holds a graphics card and is not using it: check it is not hung; cancel or fix it')
  expect(text).toContain('test sim::tick_order ... FAILED')
  expect(text).toContain('a test has already failed: read the log in /runs/lab/x now; cancel the job if the rest of the run no longer matters')
  expect(alerts(session)).toHaveLength(0)
  expect(w.prompts).toHaveLength(0)
  expect((kept.get(`job:${ID}`) as { reported: string[] }).reported.sort()).toEqual(['idle:1', 'overrun:1', 'test-failed'])

  // The same events again, and a later pass: nothing new.
  w.events!.push(
    ev({ event: 'overrun', ran_s: 7300, expected_s: 3000, level: 1 }),
    ev({ event: 'idle', idle_s: 1000, level: 1, what: 'gpu' }),
    ev({ event: 'test-failed', first: 'another FAILED' }),
  )
  await clock.advance(4 * MIN)
  expect(alerts(session, 'a1')).toHaveLength(1)

  // A higher level is a new alert.
  w.events!.push(ev({ event: 'overrun', ran_s: 15000, expected_s: 3000, level: 2 }))
  await clock.advance(2 * MIN)
  expect(alerts(session, 'a1')).toHaveLength(2)
  expect(alerts(session, 'a1')[1]).toContain('it has run 5 times its expected time')
  expect(w.notified).toHaveLength(1) // overrun level 2 raises a notification
})

test('a reported condition kept in the stored record is not alerted again after a reload', async ($, on) => {
  const { clock, session } = world(on, { [`job:${ID}`]: tracked({ reported: ['test-failed', 'idle:1'] }) }, {
    active: [running({ tasks: [{ name: 'test', state: 'running', host: 'desktop', test_failed: 'x FAILED', idle_s: 1000, idle_what: 'gpu' }] })],
  })
  await start($)
  await clock.settle()
  await clock.advance(2 * MIN)
  expect(alerts(session)).toHaveLength(0)
})

test('overrun level 1 goes to an idle main without waking it; idle and test-failed wake it', async ($, on) => {
  const { w, clock, session } = world(on, { [`job:${ID}`]: tracked({ agentId: 'gone' }) }, {
    active: [running()],
    idle: true,
    events: [],
  })
  await start($)
  await clock.settle()

  w.events!.push(ev({ event: 'overrun', ran_s: 7200, expected_s: 3600, level: 1 }))
  await clock.advance(2 * MIN)
  expect(w.prompts).toHaveLength(0)
  expect(alerts(session)).toHaveLength(1)
  expect(w.notified).toHaveLength(0)

  w.events!.push(ev({ event: 'idle', idle_s: 3700, level: 2, what: 'gpu' }))
  await clock.advance(2 * MIN)
  expect(w.prompts).toHaveLength(1)
  expect(w.prompts[0]).toContain('idle for 1 h 1 min')
  expect(w.notified).toHaveLength(1) // idle level 2 raises a notification

  w.events!.push(ev({ event: 'test-failed', first: 'FAILED tests/x.rs' }))
  await clock.advance(2 * MIN)
  expect(w.prompts).toHaveLength(2)
  expect(w.prompts[1]).toContain('FAILED tests/x.rs')
  expect(w.notified).toHaveLength(1)
})

test("on a labd without run events, a job past 3x its est_h and 30 minutes raises one overrun", async ($, on) => {
  const SHORT = '1207-134300-short-0b11'
  const { w, clock, session } = world(
    on,
    { [`job:${ID}`]: tracked({}), [`job:${SHORT}`]: tracked({ id: SHORT }) },
    { active: [running({}, { est_h: 0.25 }), row(SHORT, 'running', { started: T0 / 1000 }, { est_h: 0.05 })] },
  )
  await start($)
  await clock.settle()

  await clock.advance(28 * MIN) // SHORT is past 3x its 3 min, but under 30 min; ID at 28 of 45
  expect(alerts(session)).toHaveLength(0)

  await clock.advance(4 * MIN) // 32 min: SHORT alerted at the 30-minute pass
  expect(alerts(session)).toHaveLength(1)
  expect(alerts(session)[0]).toContain(`Job ${SHORT} has run 30 min against an expected 3 min (overrun level 1`)

  await clock.advance(16 * MIN) // 48 min: ID past 45 min
  expect(alerts(session)).toHaveLength(2)
  expect(alerts(session)[1]).toContain(`Job ${ID} has run 46 min against an expected 15 min`)
  expect(alerts(session)[1]).toContain('it has run 3 times its expected time')

  await clock.advance(30 * MIN)
  expect(alerts(session)).toHaveLength(2)
  expect(w.prompts).toHaveLength(0)
  expect(w.status.at(-1)).toBe('labd: 2 jobs · 2 over time')
  const listed = (await $.command.run({ command: 'labd', args: '' } as never)) as { text: string }
  expect(listed.text).toContain(`${ID}: running, ran 1 h 18 min of an expected 15 min, over time (level 1)`)
})

test('the same condition in an event and in the status fields alerts once', async ($, on) => {
  const { w, clock, session } = world(on, { [`job:${ID}`]: tracked({}) }, { active: [running()], events: [] })
  await start($)
  await clock.settle()

  w.active = [running({ tasks: [{ name: 'test', state: 'running', host: 'desktop', ran_s: 1500, idle_s: 1000, idle_what: 'gpu' }] })]
  w.events!.push(ev({ event: 'idle', idle_s: 1000, level: 1, what: 'gpu' }))
  await clock.advance(2 * MIN)
  expect(alerts(session)).toHaveLength(1)
  expect(alerts(session)[0]!.match(/has been idle/g)).toHaveLength(1)
  expect(w.status.at(-1)).toBe('labd: 1 job · 1 idle on a card')

  // The status fields alone (events file gone) still say level 1: nothing new.
  w.events = undefined
  await clock.advance(2 * MIN)
  expect(alerts(session)).toHaveLength(1)
})
