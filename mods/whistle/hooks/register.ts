// whistle: Whistle's card commands as native tools for a Claude thread, and a
// check at the end of a turn that a card which asked this thread for a reply got one.
//
// 1. `session.start` registers whistle_ask, whistle_reply, whistle_mine and
//    whistle_withdraw; the rules for using them are in their descriptions. A
//    `tool.call` hook on each runs the `whistle` program (WHISTLE_EXE, else the one
//    on PATH) with the session's environment, so the program still tells who asks.
// 2. `prompt.submit` (the main conversation's prompts) notes each `[whistle card ID]`
//    message whose last line starts `(Reply on the card`, in `$.state`.
// 3. `turn.complete` of the main conversation stamps those cards with how the turn
//    ended. When the session next goes idle (`session.state`), so the turn has ended
//    and nothing queued is left to run, each card stamped `answer` is looked at with
//    `whistle show ID --json`; if it is still open and no agent message is newer than
//    the owner's last, the agent is told once, by a prompt of this mod's. Every
//    stamped card is then forgotten, told or not, so it never loops. An interrupted or
//    failed turn, a resolved or withdrawn card, and a `whistle` that cannot run say
//    nothing.
// No status line, no model call, no pane, no notification; it never answers for the agent.

import type { EngineInterface, Register } from 'claude-code'

import type { PendingCard } from '../types'
import {
  ASK_DESCRIPTION,
  ASK_SCHEMA,
  MINE_DESCRIPTION,
  MINE_SCHEMA,
  REPLY_DESCRIPTION,
  REPLY_SCHEMA,
  WITHDRAW_DESCRIPTION,
  WITHDRAW_SCHEMA,
  askArgs,
  cardsWantingReply,
  isCardId,
  reminder,
  replyArgs,
  runWhistle,
  unanswered,
} from './whistle'
import type { AskInput, ReplyInput } from './whistle'

const PLUGIN = 'whistle'
const pendingRef = { plugin: 'whistle', key: 'pending' } as const

/** One check at a time: a burst of idle states must not tell the agent twice. */
let checking = false

async function pendingOf($: EngineInterface): Promise<PendingCard[]> {
  const { value } = await $.state.get(pendingRef)
  return Array.isArray(value) ? value.filter(card => card && typeof card.id === 'string') : []
}

/** After a turn that got a card's message: tell the agent once about each card left with no reply. */
async function check($: EngineInterface) {
  if (checking) return
  checking = true
  try {
    const pending = await pendingOf($)
    const done = pending.filter(card => card.ended !== undefined)
    if (!done.length) return
    // Forget them first: whatever the check finds, a card is looked at once.
    await $.state.set(
      pendingRef,
      pending.filter(card => card.ended === undefined),
    )
    const ids = done.filter(card => card.ended === 'answer').map(card => card.id)
    if (!ids.length) return
    const waiting = await unanswered($, ids)
    if (waiting.length) void $.prompt.submit({ text: reminder(waiting) }).catch(() => undefined)
  } catch {
    // Best effort: a check that fails says nothing.
  } finally {
    checking = false
  }
}

/** A tool hook that failed inside the mod still answers the call. */
const failed = () => ({ deny: 'The whistle mod failed on this call. Try again, or run the `whistle` program from the shell.' })

const notCard = (id: unknown) => `"${String(id)}" is not a card id: \`whistle_mine\` lists this thread's open cards.`

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'whistle_ask',
      description: ASK_DESCRIPTION,
      inputSchema: ASK_SCHEMA,
      isDeferred: false,
      title: 'Whistle ask',
    })
    await $.tool.register({
      name: 'whistle_reply',
      description: REPLY_DESCRIPTION,
      inputSchema: REPLY_SCHEMA,
      isDeferred: false,
      title: 'Whistle reply',
    })
    await $.tool.register({
      name: 'whistle_mine',
      description: MINE_DESCRIPTION,
      inputSchema: MINE_SCHEMA,
      isReadOnly: true,
      title: 'Whistle mine',
      searchHint: "this thread's open Whistle cards for the user",
    })
    await $.tool.register({
      name: 'whistle_withdraw',
      description: WITHDRAW_DESCRIPTION,
      inputSchema: WITHDRAW_SCHEMA,
      title: 'Whistle withdraw',
      searchHint: 'take back a Whistle card for the user',
    })
    return next(e)
  })

  // 1. The tools. The matcher does not narrow `e` to a tool's input; the schemas hold it.
  on('tool.call', { tool: 'mcp__whistle__whistle_ask' }, async ($, e) => {
    const filed = await runWhistle($, askArgs(e as unknown as AskInput))
    if (!filed.ok) return { deny: filed.error }
    return {
      result: `Filed card ${filed.out}. The user's answer comes as a message beginning [whistle card ${filed.out}]; don't wait for it.`,
    }
  }).catch(failed)

  on('tool.call', { tool: 'mcp__whistle__whistle_reply' }, async ($, e) => {
    const input = e as unknown as ReplyInput
    if (!isCardId(input.id)) return { deny: notCard(input.id) }
    const text = typeof input.text === 'string' ? input.text : ''
    const replied = await runWhistle($, replyArgs(input), text)
    if (!replied.ok) return { deny: replied.error }
    const reopened = replied.out.includes('(reopened)') ? ', which opened it again' : ''
    return {
      result: `Replied on card ${input.id}${reopened}. It is the user's turn; the answer comes as a message beginning [whistle card ${input.id}].`,
    }
  }).catch(failed)

  on('tool.call', { tool: 'mcp__whistle__whistle_mine' }, async $ => {
    const mine = await runWhistle($, ['mine'])
    return mine.ok ? { result: mine.out } : { deny: mine.error }
  }).catch(failed)

  on('tool.call', { tool: 'mcp__whistle__whistle_withdraw' }, async ($, e) => {
    const { id } = e as unknown as { id?: unknown }
    if (!isCardId(id)) return { deny: notCard(id) }
    const withdrawn = await runWhistle($, ['withdraw', id])
    return withdrawn.ok ? { result: withdrawn.out } : { deny: withdrawn.error }
  }).catch(failed)

  // 2. A card's message that wants a reply: remember it until its turn has ended.
  on('prompt.submit', async ($, e, next) => {
    try {
      if (!(e.origin.kind === 'plugin' && e.origin.name === PLUGIN)) {
        const ids = cardsWantingReply(e.text)
        if (ids.length) {
          const pending = await pendingOf($)
          const kept = pending.filter(card => !ids.includes(card.id))
          await $.state.set(pendingRef, [...kept, ...ids.map(id => ({ id }))])
        }
      }
    } catch {
      // Not remembered: no reminder for it, and the prompt goes on.
    }
    return next(e)
  }).catch(($, e, next) => next(e)) // never holds a prompt back

  // 3. The main conversation's turn ended: stamp how, and check once the session is idle.
  on('turn.complete', async ($, e, next) => {
    const ended = await next(e)
    if (e.agentId !== undefined) return ended
    try {
      const pending = await pendingOf($)
      if (pending.length) await $.state.set(pendingRef, pending.map(card => ({ ...card, ended: e.reason })))
    } catch {
      // Unstamped cards wait for the next turn's end.
    }
    return ended
  })

  on('session.state', async ($, e, next) => {
    const state = await next(e)
    if (e.status === 'idle') await check($)
    return state
  })
}
