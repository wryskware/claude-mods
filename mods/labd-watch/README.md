# labd-watch

A Claude Code mod that keeps every labd job a Claude agent submits through the Bash tool
(`lab submit`, `lab quick`, `scripts/merge-checks/submit.py`, `resub.py`; never cargo-slot.sh
builds) tied to the agent that submitted it. Every 2 minutes it reads `lab status --json`
(read-only) and labd's events, with no model call, and tells the submitting subagent, or the
main conversation, when a job has waited 20 minutes, 1 hour or 3 hours, has ended, or was
widened by labd. A stuck or failed job wakes an idle main session. Jobs an ended session left
in the same repository are listed to the next session and adopted.

The status line shows `labd: N jobs · K waiting T`; `/labd` lists the session's tracked jobs.
The mod never runs a labd command that changes anything.
