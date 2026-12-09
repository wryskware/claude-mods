// What the whistle mod knows about Whistle: the tools' descriptions and input
// schemas, how each tool's input becomes a `whistle` command line, how a card's
// message is recognised in a prompt, and whether a card still waits on this
// thread. Everything here runs the program through `host`, so the same code runs
// in the engine and, for a check by hand, outside it.

import type { EngineInterface } from 'claude-code'

/** What the helpers need of `$`: running a program and reading the environment. */
export type Host = {
  process: Pick<EngineInterface['process'], 'run' | 'hookEnv'>
  env: Pick<EngineInterface['env'], 'get'>
}

/** A `whistle` run: its standard output, or an error the agent can act on. */
export type Ran = { ok: true; out: string } | { ok: false; error: string; isMissing?: boolean }

/** `ask` looks Corgi up (5 s at most); anything past this is cut. */
const RUN_TIMEOUT_MS = 20_000

const KINDS = ['look', 'direction', 'approval', 'chore'] as const
const PRIORITIES = ['low', 'normal', 'high'] as const

// ---- the tools ----

export const ASK_DESCRIPTION = `File a question for the user as a card in Whistle, the user's inbox, and get the card's id. A question for the user is filed here, not asked in your reply: the user reads questions in the inbox, not in each thread. The answer comes back as a message beginning [whistle card ID].

kind:
- look: a taste call: how something looks, sounds or reads
- direction: what to build, scope, a design choice
- approval: a go for something that cannot easily be undone
- chore: something only the user's hands can do (the one kind that may have no options)

question: one plain sentence, readable with no other context.
options: at most 9, each "LABEL: what the user would see or get", e.g. "A: dark blue, reads as night".
pick and why: your own recommendation (one option's label) and one line of why; needed whenever there are options.
priority: low, or normal (the default). high only with blocks, saying what cannot go on until the user answers. An approval is always high: leave priority out.
ships_unless: A look call is shipped and filed with ships_unless only when one revert undoes it, nothing else will be built on it before the user looks, and it is not a first impression or a style other work will copy; every other question waits. With it you have already gone ahead with your pick, and the user only needs to object.

One topic, one card: a follow-up on a topic that already has a card is a whistle_reply on that card; a new subject is a new ask. Who is asking is taken from this session; never type it.`

export const REPLY_DESCRIPTION = `Put your words on a Whistle card: your answer to the user there, or a follow-up on the same topic. A message beginning [whistle card ID] came from that card. When its last line asks for a reply ("(Reply on the card, not here: ...)"), answer with this tool on that card, not in your reply text: the user reads the card, not this thread. When the message says no reply is needed, reply only to come back on it; that reopens the card with its history.

A follow-up on the same topic is a reply on that card; a new subject is a new whistle_ask. Only the thread a card is with can reply on it.
text: at most 4000 characters, line breaks kept; put long detail in a file and give its path.
options, pick, why: a new set of choices, written as for whistle_ask.
pictures: absolute paths of images.`

export const MINE_DESCRIPTION =
  "List this thread's open Whistle cards and whose turn each is. \"your turn\" means the user is waiting on your whistle_reply on that card."

export const WITHDRAW_DESCRIPTION =
  'Take back an open Whistle card this thread filed, once the question no longer matters or the user has answered it in this thread.'

const OPTION_ITEMS = { type: 'string', description: '"LABEL: what the user would see or get"' }

export const ASK_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: KINDS },
    question: { type: 'string', description: 'One plain sentence, readable with no other context.' },
    options: { type: 'array', items: OPTION_ITEMS, maxItems: 9 },
    pick: { type: 'string', description: "Your recommendation: one option's label." },
    why: { type: 'string', description: 'One line of why you pick it.' },
    priority: { type: 'string', enum: PRIORITIES, description: 'low or normal (default); high only with blocks.' },
    blocks: { type: 'string', description: 'What cannot go on until this is answered, in a few words.' },
    pictures: { type: 'array', items: { type: 'string', description: 'An absolute path to an image.' } },
    ships_unless: { type: 'boolean', description: 'Only for a look call that may ship (see the rule above).' },
  },
  required: ['kind', 'question'],
} as const

export const REPLY_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: "The card's id, as in [whistle card ID]." },
    text: { type: 'string', description: 'Your words, at most 4000 characters.' },
    options: { type: 'array', items: OPTION_ITEMS, maxItems: 9 },
    pick: { type: 'string' },
    why: { type: 'string' },
    pictures: { type: 'array', items: { type: 'string' } },
  },
  required: ['id', 'text'],
} as const

export const MINE_SCHEMA = { type: 'object', properties: {} } as const

export const WITHDRAW_SCHEMA = {
  type: 'object',
  properties: { id: { type: 'string', description: "The card's id." } },
  required: ['id'],
} as const

export type AskInput = {
  kind?: unknown
  question?: unknown
  options?: unknown
  pick?: unknown
  why?: unknown
  priority?: unknown
  blocks?: unknown
  pictures?: unknown
  ships_unless?: unknown
}

export type ReplyInput = { id?: unknown; text?: unknown; options?: unknown; pick?: unknown; why?: unknown; pictures?: unknown }

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const strs = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])

/** `--name=value`, so a value that starts with a dash is never read as a flag. */
const flag = (name: string, value: string) => `--${name}=${value}`

function choiceArgs(input: { options?: unknown; pick?: unknown; why?: unknown; pictures?: unknown }): string[] {
  const args = strs(input.options).map(option => flag('option', option))
  const pick = str(input.pick)
  const why = str(input.why)
  if (pick !== undefined) args.push(flag('pick', pick))
  if (why !== undefined) args.push(flag('why', why))
  for (const picture of strs(input.pictures)) args.push(flag('picture', picture))
  return args
}

/** `whistle ask …` for the tool's input; the program checks the rules and says what is wrong. */
export function askArgs(input: AskInput): string[] {
  const args = ['ask']
  for (const name of ['kind', 'question', 'priority', 'blocks'] as const) {
    const value = str(input[name])
    if (value !== undefined) args.push(flag(name, value))
  }
  args.push(...choiceArgs(input))
  if (input.ships_unless === true) args.push('--ships-unless')
  return args
}

/** A card id as Whistle makes them (`20261208-abcde`): never a flag, never a path. */
export const isCardId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][\w.-]*$/.test(id)

/** `whistle reply ID --stdin …`; the text goes on standard input, so its length and first character never matter. */
export function replyArgs(input: ReplyInput): string[] {
  return ['reply', String(input.id), '--stdin', ...choiceArgs(input)]
}

/** Runs `whistle ARGS` with the session's environment (CORGI_PANE, the session id), so the program knows who asks. */
export async function runWhistle(host: Host, args: string[], stdin?: string): Promise<Ran> {
  let exe = 'whistle'
  try {
    exe = (await host.env.get('WHISTLE_EXE')) || 'whistle'
  } catch {
    // Unreadable: the one on PATH.
  }
  let env: Record<string, string> = {}
  try {
    env = await host.process.hookEnv()
  } catch {
    // Without the session's variables the program still runs; who asks comes from CORGI_PANE alone.
  }
  try {
    const ran = await host.process.run([exe, ...args], {
      env,
      timeoutMs: RUN_TIMEOUT_MS,
      ...(stdin !== undefined ? { stdin } : {}),
    })
    if (ran.exitCode === 0) return { ok: true, out: ran.stdout.trim() }
    return { ok: false, error: (ran.stderr.trim() || ran.stdout.trim() || `${exe} exited ${ran.exitCode}`) }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      isMissing: true,
      error: `Could not run Whistle (\`${exe}\`: ${why}). Put the \`whistle\` program on PATH, or set WHISTLE_EXE to its full path in the environment Claude Code starts in, then try again. Until then, ask in your reply.`,
    }
  }
}

// ---- a card's message, and whether it still waits on this thread ----

const CARD_MARK = /\[whistle card ([A-Za-z0-9][\w.-]*)\]/g

/**
 * The cards in a prompt whose message wants a reply: each `[whistle card ID]`
 * starts a message that runs to the next one, and wants a reply when its last
 * line starts `(Reply on the card`.
 */
export function cardsWantingReply(text: string): string[] {
  const marks = [...text.matchAll(CARD_MARK)]
  const ids: string[] = []
  marks.forEach((mark, i) => {
    const end = marks[i + 1]?.index ?? text.length
    const lines = text.slice(mark.index ?? 0, end).split('\n').map(line => line.trim()).filter(Boolean)
    const last = lines.at(-1) ?? ''
    const id = mark[1] ?? ''
    if (id && last.startsWith('(Reply on the card') && !ids.includes(id)) ids.push(id)
  })
  return ids
}

type ShownMessage = { at?: unknown; from?: unknown }
type Shown = { status?: unknown; card?: { party?: unknown; messages?: unknown } }

/**
 * Whether `whistle show ID --json` says the card waits on this thread: open, with
 * a thread, and no agent message newer than the owner's last. Anything else
 * (resolved, withdrawn, with the dispatcher, unreadable) is false.
 */
export function waitsOnAgent(json: string): boolean {
  let shown: Shown
  try {
    shown = JSON.parse(json) as Shown
  } catch {
    return false
  }
  if (shown.status !== 'open' || !shown.card || shown.card.party !== 'thread') return false
  const messages = (Array.isArray(shown.card.messages) ? shown.card.messages : []) as ShownMessage[]
  const at = (m: ShownMessage) => (typeof m.at === 'string' ? Date.parse(m.at) : NaN)
  const owner = Math.max(...messages.filter(m => m.from === 'owner').map(at).filter(t => !Number.isNaN(t)))
  if (!Number.isFinite(owner)) return false
  return !messages.some(m => m.from === 'agent' && at(m) > owner)
}

/** The cards of `ids` that still wait on this thread's reply; a card `whistle` cannot show is left out. */
export async function unanswered(host: Host, ids: string[]): Promise<string[]> {
  const waiting: string[] = []
  for (const id of ids) {
    const shown = await runWhistle(host, ['show', id, '--json'])
    if (!shown.ok) {
      if (shown.isMissing) return [] // no program: say nothing at all
      continue
    }
    if (waitsOnAgent(shown.out)) waiting.push(id)
  }
  return waiting
}

/** What the agent is told, once, when a turn ended with these cards unanswered. */
export function reminder(ids: string[]): string {
  if (ids.length === 1) {
    const [id] = ids
    return `Card ${id} still has no reply from you. The user's last message on it asked for one, and the user reads the card, not this thread: reply with the whistle_reply tool on card ${id}. This reminder comes once.`
  }
  const list = `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}`
  return `Cards ${list} still have no reply from you. The user's last message on each asked for one, and the user reads the cards, not this thread: reply with the whistle_reply tool on each. This reminder comes once.`
}
