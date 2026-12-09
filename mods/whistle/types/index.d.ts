/** How the main conversation's last turn ended since the card's message arrived (`turn.complete`'s `reason`). */
export type TurnEnd = 'answer' | 'aborted' | 'refusal' | 'error'

/** A card whose message asked this thread for a reply, waiting for the end-of-turn check. */
export type PendingCard = {
  /** The card's id, as `[whistle card ID]` named it. */
  id: string
  /** How the last main turn after the message ended; absent until one has. */
  ended?: TurnEnd
}

declare module 'claude-code' {
  interface PluginState {
    whistle: {
      /** Cards whose message asked for a reply, until the check after the turn that got them. */
      pending: PendingCard[]
    }
  }
}
