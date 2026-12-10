# codex-lane

A Claude Code mod that runs worker jobs on [Codex](https://github.com/openai/codex), or on
Antigravity's `agy` CLI (Gemini), in the background, the way a background Agent subagent runs
on Claude.

- **`dispatch`**: the model hands Codex a self-contained brief and gets a job id back at once.
  The job runs detached (`setsid codex exec`), so reloading the mod or restarting Claude Code
  doesn't kill it.
- **Completion**: when the job finishes, its final report reaches the model at once. If Claude
  is mid-turn, it rides as context on the next tool result (a plugin's prompt would otherwise
  wait in the queue until the turn ends); if the session is idle, it arrives as a new message
  and wakes it, like a finished background agent's notification. Nothing polls.
- **`result` / `cancel`**: read a job's full report, or kill its whole process tree.
- **`/codex`**: a pane listing this session's Codex jobs next to its Claude subagents. The status
  line shows `codex ▸ N running`.

Each job's files are in `~/.cache/codex-lane/<id>/`: `brief.md`, `meta.json`, `events.jsonl`
(Codex's `--json` stream), `stderr.log`, `last.md` (the final report) and `exit`.

## Install

```
/plugin install codex-lane --marketplace wryskware/claude-mods
```

For one session from a clone: `claude --plugin-dir <clone>/mods/codex-lane`.

It needs the `codex` CLI on `PATH`, logged in, and Linux or macOS (`setsid`, `bash`). The
Antigravity engine also needs `agy` (logged in) and `bwrap` (Linux).

## dispatch

| Field | |
| --- | --- |
| `brief` | The self-contained task. Codex sees none of the conversation. |
| `description` | A 3–5 word label for the pane and the notification. |
| `engine` | `codex` (default) or `antigravity`. |
| `effort` | Codex: `low`, `medium`, `high`, `xhigh`, `max` (checked against the model's supported levels). Antigravity: `low`, `medium`, `high`, `xhigh` (checked against the variants `agy models` lists). |
| `cwd` | Working directory; defaults to the session's. |
| `model` | Codex: a family name — `sol` (default) or `astra`, also `terra`, `luna` — resolved at dispatch to the newest listed `gpt-<version>-<family>` in Codex's own catalog (`~/.codex/models_cache.json`, refreshed by the CLI each run), so new releases are picked up without a mod update; a full slug (`gpt-6.2-sol`) pins one version. Antigravity: a Gemini family — `hydrogen` (default, fast), `neon` (mid) or `carbon` (strongest), also `argon`, `flash` — resolved to the newest listed `gemini-<version>-<family>` from `agy models` (cached 10 minutes); a full id (`gemini-4-neon`) pins one. The effort picks the variant (`gemini-4-neon-high`). |
| `worktree` | Codex only: `true` runs it in a separate git worktree (`codex exec --worktree`). |

Antigravity jobs run `agy -p <brief> --output-format json --dangerously-skip-permissions` and
have `ag-` ids. agy's own `--sandbox` doesn't confine file writes, so the mod runs it under
`bwrap`: the filesystem is read-only except `cwd`, its git dir, agy's state (`~/.gemini`,
`~/.cache/antigravity`, `~/.config/Antigravity`) and any `addDirs`, with a private `/tmp`.
The network stays on, since agy needs it to reach Gemini. The brief is passed as an argument,
so it must be under 100k characters.

Which work goes to Codex, and at what effort, is up to you. Put your routing rules in your
`CLAUDE.md`.

## Quota line

If `ai-usagebar` is installed, the mod adds one line of Claude and Codex
(and Antigravity Gemini, when it reports one) usage that the model reads with each prompt and after each `Agent` or `dispatch` call:

```
[quota, 2m old] claude: 5h 5%, week 30% (+3 vs pace, resets in 5d3h) | codex: week 8% (+5 vs pace, resets in 6d18h) | spawned since: claude 1, codex 2
```

"vs pace" is percentage points above or below an even burn of the week. The usage is sampled at
most every 5 minutes, so the line also counts the spawns made since the sample was taken. The
mod reports the numbers and the model chooses the lane, by your rules. Without `ai-usagebar` the
line is left out.

## Routing rule

The quota numbers cannot show what you know: a reset that is coming, a lane to burn before it, a
lane to spare. `/route` pins a temporary rule above the quota line, in every session on the
machine, until its end time:

```
/route 4h Codex resets at 18:00: send everything that fits Sol or Astra to Codex, whatever its pace
/route until 18:00 Keep Claude spawns to Opus medium or below; the 5h window is nearly spent
/route            shows the rule in force
/route clear      ends it now
```

The time is `90m`, `4h`, `2h30m`, `1d` (7 days at most) or a clock time like `18:00`, and a rule
without one is refused. Each session, running or idle, picks the rule up within seconds. The
model reads it once at its next tool call, then with every prompt and after every `Agent` or
`dispatch` call, as a line that says it is the user's, how long it has left, and that it decides
the lane only where the work fits. Subagents read it the same way. While a rule is in force each
session's status line shows `temp routing rule active until 18:00 (2h55m left)`. When the rule
ends or is cleared, the status goes and each model is told once that it is over. The rule is one file, `~/.cache/codex-lane/routing-rule.json`, so a script can set it
too. Setting a rule replaces the one before.

## Per-workspace sandbox

Codex jobs run under Codex's `workspace-write` sandbox, Antigravity jobs under the `bwrap` one
above. A workspace can change that with
`.claude/codex-lane.json`. The mod uses the nearest one at or above the job's `cwd`:

```json
{ "network": true, "addDirs": ["/home/me/.ssh"] }
```

| Key | Effect |
| --- | --- |
| `sandbox` | `read-only` (Codex only), `workspace-write`, `danger-full-access` (Antigravity: no `bwrap`). |
| `network` | `true` allows network access under Codex's `workspace-write`. |
| `addDirs` | Extra writable directories (`--add-dir`). |
