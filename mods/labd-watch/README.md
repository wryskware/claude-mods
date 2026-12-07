# labd-watch

A Claude Code mod that keeps every labd job a Claude agent submits through the Bash tool
(`lab submit`, `lab quick`, `scripts/merge-checks/submit.py`, `resub.py`; never cargo-slot.sh
builds) tied to the agent that submitted it. Every 2 minutes it reads `lab status --json`
(read-only) and labd's events, with no model call, and tells the submitting subagent, or the
main conversation, when a job has waited 20 minutes, 1 hour or 3 hours, has ended, or was
widened by labd. A stuck or failed job wakes an idle main session. Jobs an ended session left
in the same repository are listed to the next session and adopted.

It also reports a job that is running but has gone wrong, once per job, kind and level (kept
in the job's stored record, so a reload does not repeat it):

- **overrun**: a task passed 2x (level 1) or 5x (level 2) its expected run time. Next step:
  check its log for progress.
- **idle**: a task used almost no CPU, or held a graphics card exclusively while the card
  stayed under 5 % busy, for 15 minutes (level 1) or an hour (level 2). Next step: check it is
  not hung; cancel or fix it.
- **test-failed**: a test job's log showed a failed test; the alert quotes the first failed
  line. Next step: read the log now; cancel the job if the rest of the run no longer matters.

These come from labd's `overrun`, `idle` and `test-failed` events, or from the `ran_s`,
`overrun_level`, `idle_s`, `idle_what` and `test_failed` fields of the task rows in
`lab status --json`; one condition seen in both alerts once. On a labd without them, the mod
raises one level-1 overrun itself for a running job that has run more than 3 times its spec's
`est_h`, and at least 30 minutes. Idle, test-failed and level-2 overrun wake an idle main
session; idle and overrun at level 2 also raise a native notification.

The status line shows `labd: N jobs · K waiting T` with counts of jobs with a failed test,
idle on a card, idle, and over time (`labd: 3 jobs · 1 waiting 2 h · 1 idle on a card`);
`/labd` lists the session's tracked jobs with their run time against the expected, and any
overrun, idle or failed test. The mod never runs a labd command that changes anything, and
never cancels a job.
