/** One labd job this mod tracks, as kept in `$.store` under `job:<id>` (it outlives the session). */
export type TrackedJob = {
  id: string
  /** When the submit was seen, ms since the epoch. */
  submittedAt: number
  /** The session that tracks it (the submitter's, or the one that adopted it). */
  session: string
  /** The subagent loop that ran the submit; absent for the main conversation. */
  agentId?: string
  /** The submitting command's first 200 characters. */
  command: string
  cwd: string
  /** The repository's main root (orphans are adopted within one repository). */
  repo: string
  /** Highest waiting threshold already alerted (0: none; 1: 20 min, 2: 1 h, 3: 3 h). */
  waitLevel: number
  /** Highest labd `stuck` level already alerted. */
  labdLevel: number
  /** Passes in a row the job was found nowhere in `lab status`. */
  missing: number
  /** The session it was adopted from, when it was. */
  adoptedFrom?: string
  /**
   * Running-job conditions already alerted, one key per kind and level: `overrun:1`,
   * `overrun:2`, `idle:1`, `idle:2`, `test-failed`. Absent on records of 0.1.0.
   */
  reported?: string[]
  /** The first failed-test line labd gave, once a `test-failed` was alerted. */
  testFailed?: string
}

/** One tracked job as the last pass saw it: what the status line and the turn-end notice draw from. */
export type JobView = {
  id: string
  state: string
  /** Milliseconds it has waited without running, when it is waiting. */
  waitedMs?: number
  reason?: string
  /** Milliseconds it has run, while it runs. */
  ranMs?: number
  /** Its spec's expected run time (`est_h`), ms. */
  expectedMs?: number
  /** Highest overrun level seen or alerted (labd's, or 1 from the mod's est_h check). */
  overrunLevel?: number
  /** What it is idle on now (`cpu` or `gpu`), when idle. */
  idleWhat?: string
  idleMs?: number
  /** The first failed-test line ('' when labd gave none), once a test has failed. */
  testFailed?: string
}

declare module 'claude-code' {
  interface PluginState {
    'labd-watch': {
      /** This session's tracked jobs as the last pass saw them. */
      snapshot: JobView[]
      /** Byte offset read up to in labd's events.jsonl. */
      eventsOffset: number
      /** The outstanding job ids the last turn-end notice named. */
      noticeKey: string
    }
  }
}
