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
}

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
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', () => ({ deny: 'ENOENT' }))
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
