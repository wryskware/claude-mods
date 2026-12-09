// whistle under `claude plugin test`. Every `whistle` run is answered by a fake
// below (`process.run`) over a small card table; the real program is never called.

import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const EXE = '/opt/whistle/whistle'
const CARD = '20261208-abcde'
const OTHER = '20261208-fghij'
const SESSION_ENV = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' }

type Message = { at: string; from: 'owner' | 'agent' | 'dispatcher' | 'note'; text: string }
type Shown = { status: 'open' | 'resolved' | 'withdrawn'; card: { id: string; party: string; messages: Message[] } }
type Run = { argv: string[]; env?: Record<string, string>; stdin?: string }

type World = {
  cards: Map<string, Shown>
  runs: Run[]
  /** Prompts that reached the bottom, with where they came from. */
  prompts: { text: string; origin: unknown }[]
  /** 'ok', or the program cannot be started at all. */
  exe: 'ok' | 'missing'
  /** The tools the mod registered, by name. */
  tools: Record<string, { description: string; isDeferred?: boolean }>
}

const asked = (id: string, messages: Message[], status: Shown['status'] = 'open'): Shown => ({
  status,
  card: { id, party: 'thread', messages },
})
const owner = (at: string, text = 'Go with B.'): Message => ({ at, from: 'owner', text })
const agent = (at: string, text = 'Done.'): Message => ({ at, from: 'agent', text })

/** A card's message as Whistle sends it to a thread. */
const cardMessage = (id: string, wantsReply: boolean, words = 'Go with B, and tell me how it reads.') =>
  `[whistle card ${id}] Answer to your question "Which sky?": ${words}\n` +
  (wantsReply
    ? `(Reply on the card, not here: whistle reply ${id} "…")`
    : `(Resolved, no reply needed. To come back on it: whistle reply ${id} "…")`)

/** Answers every `$` call the mod makes, as the engine and the `whistle` program would. */
function world(on: On, init: Partial<World> = {}) {
  const w: World = { cards: new Map(), runs: [], prompts: [], exe: 'ok', tools: {}, ...init }
  const clock = mock.clock(on, { now: 0 })
  mock.env(on, { WHISTLE_EXE: EXE })
  on('process.hookEnv', () => ({ value: SESSION_ENV }))
  on('process.run', (_, e) => {
    const [exe, cmd, id = '', ...args] = e.argv
    if (exe !== EXE) throw new Error(`unexpected command ${e.argv.join(' ')}`)
    w.runs.push({ argv: [...e.argv], env: e.init?.env, stdin: e.init?.stdin })
    if (w.exe === 'missing') return { deny: `spawn ${EXE} ENOENT` }
    const done = (stdout: string, exitCode = 0, stderr = '') => ({
      value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
    })
    if (cmd === 'ask') {
      if (![id, ...args].some(a => a.startsWith('--question='))) return done('', 2, 'whistle ask: --question is required\n')
      w.cards.set(CARD, asked(CARD, []))
      return done(`${CARD}\n`)
    }
    if (cmd === 'reply') {
      const shown = w.cards.get(id)
      if (!shown) return done('', 1, `whistle reply: no card ${id}: \`whistle mine\` lists this thread's open cards\n`)
      shown.card.messages.push(agent('2026-12-08T12:30:00.000Z', e.init?.stdin ?? ''))
      return done(`${id} turn: owner\n`)
    }
    if (cmd === 'show') {
      const shown = w.cards.get(id)
      return shown ? done(JSON.stringify(shown)) : done('', 1, `whistle show: no card ${id}\n`)
    }
    if (cmd === 'mine') return done(`${CARD}  look        5m  your turn     Which sky?\n`)
    if (cmd === 'withdraw') return done(`withdrawn ${id}\n`)
    return done('', 2, 'usage\n')
  })
  on('tool.register', (_, e) => {
    w.tools[e.name] = e
    return { value: { tool: `mcp__whistle__${e.name}` } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    w.prompts.push({ text: e.text, origin: e.origin })
    return { text: e.text }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.state', (_, e) => ({ status: e.status }))
  return { w, clock }
}

const start = ($: Engine) => $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
const typed = ($: Engine, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
const endTurn = ($: Engine, reason: 'answer' | 'aborted' = 'answer', agentId?: string) =>
  $.turn.complete({
    answer: 'ok',
    durationMs: 1000,
    isAborted: reason === 'aborted',
    turnId: 't1',
    reason,
    ...(agentId ? { agentId } : {}),
  })
const idle = ($: Engine) => $.session.state({ status: 'idle' })
const reminders = (w: World) =>
  w.prompts.filter(p => (p.origin as { kind?: string; name?: string }).name === 'whistle').map(p => p.text)
const shows = (w: World) => w.runs.filter(r => r.argv[1] === 'show')

test('the four tools are registered, ask and reply in the prompt from the start, with the rules in them', async ($, on) => {
  const { w } = world(on)
  await start($)
  const ask = w.tools.whistle_ask?.description ?? ''
  const reply = w.tools.whistle_reply?.description ?? ''

  expect(Object.keys(w.tools).sort()).toEqual(['whistle_ask', 'whistle_mine', 'whistle_reply', 'whistle_withdraw'])
  expect(w.tools.whistle_ask?.isDeferred).toBe(false)
  expect(w.tools.whistle_reply?.isDeferred).toBe(false)
  // The rule, word for word but for the flag's name.
  expect(ask).toContain(
    'A look call is shipped and filed with ships_unless only when one revert undoes it, nothing else will be built on it before the user looks, and it is not a first impression or a style other work will copy; every other question waits.',
  )
  for (const words of ['look', 'direction', 'approval', 'chore', '"LABEL: what the user would see or get"', 'high only with blocks', 'An approval is always high', 'not asked in your reply']) {
    expect(ask).toContain(words)
  }
  expect(reply).toContain('[whistle card ID]')
  expect(reply).toContain('a new subject is a new whistle_ask')
})

test('whistle_ask runs `whistle ask` with the session environment and answers the card id', async ($, on) => {
  const { w } = world(on)
  await start($)

  const ran = await $.tool.call({
    tool: 'mcp__whistle__whistle_ask',
    kind: 'look',
    question: 'Which sky colour should the title screen use?',
    options: ['A: dark blue, reads as night', '-B: starts with a dash'],
    pick: 'A',
    why: 'ties the title to the logo',
    priority: 'normal',
    ships_unless: true,
  })

  expect(ran.deny).toBeUndefined()
  expect(String(ran.result)).toContain(`Filed card ${CARD}`)
  expect(w.runs).toHaveLength(1)
  expect(w.runs[0]?.argv).toEqual([
    EXE,
    'ask',
    '--kind=look',
    '--question=Which sky colour should the title screen use?',
    '--priority=normal',
    '--option=A: dark blue, reads as night',
    '--option=-B: starts with a dash',
    '--pick=A',
    '--why=ties the title to the logo',
    '--ships-unless',
  ])
  expect(w.runs[0]?.env).toMatchObject(SESSION_ENV)
})

test("the program's own error comes back to the agent as the tool's error", async ($, on) => {
  world(on)
  await start($)
  const ran = await $.tool.call({ tool: 'mcp__whistle__whistle_ask', kind: 'look' })
  expect(ran.deny).toBe('whistle ask: --question is required')
})

test('whistle_reply sends the text on standard input, and refuses an id that is no card id', async ($, on) => {
  const { w } = world(on, { cards: new Map([[CARD, asked(CARD, [owner('2026-12-08T12:00:00.000Z')])]]) })
  await start($)

  const text = '--looks fine\nsecond line'
  const ran = await $.tool.call({ tool: 'mcp__whistle__whistle_reply', id: CARD, text })
  expect(ran.deny).toBeUndefined()
  expect(String(ran.result)).toContain(`Replied on card ${CARD}. It is the user's turn`)
  expect(w.runs[0]?.argv).toEqual([EXE, 'reply', CARD, '--stdin'])
  expect(w.runs[0]?.stdin).toBe(text)

  const bad = await $.tool.call({ tool: 'mcp__whistle__whistle_reply', id: '--help', text: 'x' })
  expect(bad.deny).toContain('not a card id')
  expect(w.runs).toHaveLength(1)
})

test('whistle_mine and whistle_withdraw pass the program through', async ($, on) => {
  const { w } = world(on)
  await start($)
  const mine = await $.tool.call({ tool: 'mcp__whistle__whistle_mine' })
  expect(String(mine.result)).toContain('your turn')
  const gone = await $.tool.call({ tool: 'mcp__whistle__whistle_withdraw', id: CARD })
  expect(gone.result).toBe(`withdrawn ${CARD}`)
  expect(w.runs.map(r => r.argv.slice(1))).toEqual([['mine'], ['withdraw', CARD]])
})

test('a program that cannot be run says how to fix it', async ($, on) => {
  world(on, { exe: 'missing' })
  await start($)
  const ran = await $.tool.call({ tool: 'mcp__whistle__whistle_ask', kind: 'look', question: 'Q?' })
  expect(ran.deny).toContain('WHISTLE_EXE')
  expect(ran.deny).toContain('PATH')
})

test('a card left with no reply is named to the agent once, after the turn, and never again', async ($, on) => {
  const { w, clock } = world(on, { cards: new Map([[CARD, asked(CARD, [owner('2026-12-08T12:00:00.000Z')])]]) })
  await start($)

  await typed($, cardMessage(CARD, true))
  await idle($) // the prompt is in, but no turn has ended yet: nothing is looked at
  expect(shows(w)).toHaveLength(0)

  await endTurn($)
  await idle($)
  await clock.settle()
  expect(shows(w).map(r => r.argv.slice(1))).toEqual([['show', CARD, '--json']])
  expect(reminders(w)).toEqual([
    `Card ${CARD} still has no reply from you. The user's last message on it asked for one, and the user reads the card, not this thread: reply with the whistle_reply tool on card ${CARD}. This reminder comes once.`,
  ])

  // The reminder's own turn ends with still no reply: no second reminder, no second look.
  await endTurn($)
  await idle($)
  await idle($)
  await clock.settle()
  expect(reminders(w)).toHaveLength(1)
  expect(shows(w)).toHaveLength(1)
})

test('a card the agent replied to during the turn stays silent', async ($, on) => {
  const { w, clock } = world(on, { cards: new Map([[CARD, asked(CARD, [owner('2026-12-08T12:00:00.000Z')])]]) })
  await start($)

  await typed($, cardMessage(CARD, true))
  await $.tool.call({ tool: 'mcp__whistle__whistle_reply', id: CARD, text: 'It reads well.' })
  await endTurn($)
  await idle($)
  await clock.settle()

  expect(shows(w)).toHaveLength(1)
  expect(reminders(w)).toHaveLength(0)
})

test('an older reply does not count: only an agent message newer than the owner’s last', async ($, on) => {
  const { w, clock } = world(on, {
    cards: new Map([
      [CARD, asked(CARD, [owner('2026-12-08T10:00:00.000Z'), agent('2026-12-08T11:00:00.000Z'), owner('2026-12-08T12:00:00.000Z')])],
    ]),
  })
  await start($)
  await typed($, cardMessage(CARD, true))
  await endTurn($)
  await idle($)
  await clock.settle()
  expect(reminders(w)).toHaveLength(1)
})

test('a card resolved or withdrawn meanwhile, and a message wanting no reply, stay silent', async ($, on) => {
  const { w, clock } = world(on, {
    cards: new Map([
      [CARD, asked(CARD, [owner('2026-12-08T12:00:00.000Z')], 'resolved')],
      [OTHER, asked(OTHER, [owner('2026-12-08T12:00:00.000Z')], 'withdrawn')],
    ]),
  })
  await start($)
  await typed($, `${cardMessage(CARD, true)}\n\n${cardMessage(OTHER, true)}`)
  await typed($, cardMessage('20261208-zzzzz', false))
  await endTurn($)
  await idle($)
  await clock.settle()

  expect(shows(w).map(r => r.argv[2]).sort()).toEqual([CARD, OTHER])
  expect(reminders(w)).toHaveLength(0)
})

test('an interrupted turn, a subagent’s turn and a missing program say nothing', async ($, on) => {
  const { w, clock } = world(on, { cards: new Map([[CARD, asked(CARD, [owner('2026-12-08T12:00:00.000Z')])]]) })
  await start($)

  // A subagent's turn ending does not stamp the main conversation's card.
  await typed($, cardMessage(CARD, true))
  await endTurn($, 'answer', 'a1')
  await idle($)
  expect(shows(w)).toHaveLength(0)

  // The user interrupts the turn: the card is dropped unlooked-at.
  await endTurn($, 'aborted')
  await idle($)
  await clock.settle()
  expect(shows(w)).toHaveLength(0)
  expect(reminders(w)).toHaveLength(0)

  // The program is gone by the time of the check.
  await typed($, cardMessage(CARD, true))
  w.exe = 'missing'
  await endTurn($)
  await idle($)
  await clock.settle()
  expect(shows(w)).toHaveLength(1)
  expect(reminders(w)).toHaveLength(0)
})
