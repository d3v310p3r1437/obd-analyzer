import type { Logger } from "../shared/logger.js";

/** A periodic background task (offline sweep, retention purge, ...). */
export interface Job {
  /** Short stable name for logs, e.g. "offline-sweep". */
  name: string;
  intervalMs: number;
  /** Delay before the first run; default `intervalMs`. Short for daily jobs, so restarts do not skip them. */
  firstRunAfterMs?: number;
  run(): Promise<unknown>;
}

/**
 * Runs jobs periodically. The default (`IntervalScheduler`) runs them in this process; a queue-backed
 * implementation (e.g. BullMQ on Redis, so that only one instance runs each job) can replace it later.
 */
export interface Scheduler {
  readonly name: string;
  start(jobs: readonly Job[]): void;
  /** Stops scheduling and waits for runs in progress. */
  stop(): Promise<void>;
}

/** SCHEDULER=none: never runs anything (tests, or instances other than the one that runs the jobs). */
export class NoopScheduler implements Scheduler {
  readonly name = "none";
  start(_jobs: readonly Job[]): void {
    // Nothing runs.
  }
  async stop(): Promise<void> {
    // Nothing to wait for.
  }
}

/** The timer functions `IntervalScheduler` uses; tests pass fakes. */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const nodeTimers: Timers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    // A pending job must not keep the process alive on shutdown.
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * In-process scheduler on timers. A job never overlaps itself: the next run is scheduled when the
 * previous one has finished. A failing run is logged (job name and error name only) and retried at the
 * next interval. With several backend instances every instance runs every job; the jobs tolerate that
 * (idempotent deletes; at worst a duplicate offline alert), but SCHEDULER=none on all but one avoids it.
 */
export class IntervalScheduler implements Scheduler {
  readonly name = "interval";
  private readonly handles = new Map<string, unknown>();
  private readonly running = new Set<Promise<void>>();
  private stopped = false;

  constructor(
    private readonly logger: Logger,
    private readonly timers: Timers = nodeTimers,
  ) {}

  start(jobs: readonly Job[]): void {
    this.stopped = false;
    for (const job of jobs) this.schedule(job, job.firstRunAfterMs ?? job.intervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const handle of this.handles.values()) this.timers.clearTimeout(handle);
    this.handles.clear();
    await Promise.allSettled([...this.running]);
  }

  private schedule(job: Job, delayMs: number): void {
    if (this.stopped) return;
    const handle = this.timers.setTimeout(() => {
      this.handles.delete(job.name);
      const run: Promise<void> = this.runOnce(job).finally(() => {
        this.running.delete(run);
        this.schedule(job, job.intervalMs);
      });
      this.running.add(run);
    }, delayMs);
    this.handles.set(job.name, handle);
  }

  private async runOnce(job: Job): Promise<void> {
    try {
      await job.run();
    } catch (err) {
      this.logger.error("scheduled job failed", {
        job: job.name,
        error: err instanceof Error ? err.name : typeof err,
      });
    }
  }
}
