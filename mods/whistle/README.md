# whistle

A Claude Code mod for Whistle, an inbox for agent threads. An agent files a question for the user
as a card, the user answers it in a terminal tab, and the card can hold a back-and-forth. This mod gives
Claude threads native tools for it, so no project needs a paragraph in its agent rules, and checks at
the end of a turn that a card which asked for a reply got one.

- **`whistle_ask`**: files a question as a card and answers its id. Its description carries the
  rules: a question for the user is filed, not asked in chat; the four kinds (look, direction,
  approval, chore); options written `"LABEL: what the user would see or get"`; the pick and its why;
  priority (high only with what it blocks, an approval always high); and the rule on when a look
  call may ship unless the user objects.
- **`whistle_reply`**: puts the agent's words on a card. A message beginning `[whistle card ID]`
  came from that card, and when its last line asks for a reply it is answered here, on that card. A
  follow-up on the same topic is a reply; a new subject is a new ask.
- **`whistle_mine`**: this thread's open cards and whose turn each is.
- **`whistle_withdraw`**: takes back a card that no longer matters.
- **The end-of-turn check**: when a card's message that wants a reply (its last line starts
  `(Reply on the card`) reaches the main conversation, the card is remembered. Once that turn has
  ended and the session is idle, the mod runs `whistle show ID --json`. If the card is still open and
  no agent message is newer than the user's last, the agent is told once, by a prompt from the mod:

  > Card ID still has no reply from you. The user's last message on it asked for one, and the user reads the
  > card, not this thread: reply with the whistle_reply tool on card ID. This reminder comes once.

  The card is then forgotten, so the next turn ends whatever happens. A card resolved or withdrawn
  meanwhile, an interrupted turn, and a `whistle` that cannot run say nothing.

Each tool runs the `whistle` program with the session's own environment (`CORGI_PANE`, the session
id), so who is asking is taken from the environment, as from the shell, and never typed by the
agent. The program's own errors come back as the tool's error. The mod adds no status line, pane or
notification and makes no model call. The command line and the tab work without it.

## Install

```
/plugin install whistle --marketplace wryskware/claude-mods
```

For one session from a clone: `claude --plugin-dir <clone>/mods/whistle`.

It needs the `whistle` program ([wryskware/corgi-whistle](https://github.com/wryskware/corgi-whistle)): on `PATH`, or named by `WHISTLE_EXE` (its full path) in the
environment Claude Code starts in. Without it the tools answer with an error that says so.

## Tools

| Tool | Runs | Input |
| --- | --- | --- |
| `whistle_ask` | `whistle ask` | `kind`, `question`; `options` (at most 9), `pick`, `why`, `priority`, `blocks`, `pictures`, `ships_unless` |
| `whistle_reply` | `whistle reply ID --stdin` | `id`, `text` (sent on standard input); `options`, `pick`, `why`, `pictures` |
| `whistle_mine` | `whistle mine` | none |
| `whistle_withdraw` | `whistle withdraw ID` | `id` |

`whistle_ask` and `whistle_reply` are in the model's tool list from the start, so their rules are
read before the first question; the other two load through tool search. The tools are listed as
`mcp__whistle__<name>`.

## Develop

```
claude plugin validate mods/whistle
claude plugin test mods/whistle
```

The tests answer every `whistle` run with a fake; they never touch Whistle's state.
