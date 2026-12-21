import { describe, expect, it } from "vitest";
import { createBackground } from "../src/jobs/background.js";
import { IntervalScheduler, type Job, NoopScheduler, type Timers } from "../src/jobs/scheduler.js";
import { FakeMqttTransport, RecordingLogger, createTestApp, testConfig } from "./helpers.js";

/** Manual timers: `fire()` runs every timer due at the current fake time. */
class FakeTimers implements Timers {
  now = 0;
  private next = 1;
  readonly pending = new Map<number, { at: number; fn: () => void }>();

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.pending.set(id, { at: this.now + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  /** Advances time and runs what became due, then lets the job promises settle. */
  async advance(ms: number): Promise<void> {
    this.now += ms;
    for (const [id, t] of [...this.pending]) {
      if (t.at <= this.now) {
        this.pending.delete(id);
        t.fn();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("IntervalScheduler", () => {
  it("runs a job after its first delay, then every interval", async () => {
    const timers = new FakeTimers();
    const scheduler = new IntervalScheduler(new RecordingLogger(), timers);
    let runs = 0;
    scheduler.start([
      {
        name: "count",
        intervalMs: 1000,
        firstRunAfterMs: 100,
        run: async () => {
          runs += 1;
        },
      },
    ]);
    await timers.advance(99);
    expect(runs).toBe(0);
    await timers.advance(1);
    expect(runs).toBe(1);
    await timers.advance(1000);
    expect(runs).toBe(2);
    await timers.advance(1000);
    expect(runs).toBe(3);
    await scheduler.stop();
    await timers.advance(10_000);
    expect(runs).toBe(3);
    expect(timers.pending.size).toBe(0);
  });

  it("never overlaps a run with itself and waits for it on stop", async () => {
    const timers = new FakeTimers();
    const scheduler = new IntervalScheduler(new RecordingLogger(), timers);
    let release: () => void = () => undefined;
    let started = 0;
    const job: Job = {
      name: "slow",
      intervalMs: 10,
      run: () => {
        started += 1;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    };
    scheduler.start([job]);
    await timers.advance(10);
    await timers.advance(100);
    expect(started).toBe(1); // still running: nothing new was scheduled
    const stopped = scheduler.stop();
    let done = false;
    void stopped.then(() => {
      done = true;
    });
    await timers.advance(0);
    expect(done).toBe(false);
    release();
    await stopped;
    expect(done).toBe(true);
    expect(timers.pending.size).toBe(0);
  });

  it("logs a failing run by job and error name only and tries again next interval", async () => {
    const timers = new FakeTimers();
    const logger = new RecordingLogger();
    const scheduler = new IntervalScheduler(logger, timers);
    let runs = 0;
    scheduler.start([
      {
        name: "flaky",
        intervalMs: 50,
        run: async () => {
          runs += 1;
          throw new RangeError("secret detail postgres://u:p@db");
        },
      },
    ]);
    await timers.advance(50);
    await timers.advance(50);
    expect(runs).toBe(2);
    expect(logger.entries.filter((e) => e.level === "error")[0]?.fields).toEqual({
      job: "flaky",
      error: "RangeError",
    });
    expect(logger.text()).not.toContain("postgres://");
    await scheduler.stop();
  });

  it("the none scheduler runs nothing", async () => {
    const scheduler = new NoopScheduler();
    let runs = 0;
    scheduler.start([{ name: "x", intervalMs: 1, run: async () => (runs += 1) }]);
    await scheduler.stop();
    expect(runs).toBe(0);
  });
});

describe("background wiring", () => {
  it("defaults to no bridge and no scheduler in tests, with the offline and retention jobs", () => {
    expect(testConfig().jobs.scheduler).toBe("none");
    const app = createTestApp();
    const bg = createBackground(app.services);
    expect(bg.bridge).toBeNull();
    expect(bg.scheduler.name).toBe("none");
    expect(bg.jobs.map((j) => j.name)).toEqual([
      "offline-sweep",
      "retention-purge",
      "command-expiry",
      "access-expiry",
    ]);
    expect(bg.jobs[0]?.intervalMs).toBe(5 * 60_000);
    expect(bg.jobs[1]?.intervalMs).toBe(24 * 60 * 60_000);
    expect(bg.jobs[1]?.firstRunAfterMs).toBe(60_000);
  });

  it("takes intervals from the configuration", () => {
    const app = createTestApp({
      SCHEDULER: "interval",
      OFFLINE_SWEEP_INTERVAL_SECONDS: "120",
      RETENTION_PURGE_INTERVAL_SECONDS: "7200",
      COMMAND_EXPIRY_INTERVAL_SECONDS: "30",
    });
    const bg = createBackground(app.services);
    expect(bg.scheduler.name).toBe("interval");
    expect(bg.jobs.map((j) => [j.name, j.intervalMs])).toEqual([
      ["offline-sweep", 120_000],
      ["retention-purge", 7_200_000],
      ["command-expiry", 30_000],
      ["access-expiry", 30_000],
    ]);
  });

  it("the jobs call the offline sweep and the retention purge", async () => {
    const app = createTestApp();
    const bg = createBackground(app.services);
    for (const job of bg.jobs) await job.run();
    expect(app.logger.entries.some((e) => e.message === "telemetry retention")).toBe(true);
    expect(app.logger.entries.some((e) => e.message === "command retention")).toBe(true);
  });

  it("starts the bridge before the jobs and stops both", async () => {
    const app = createTestApp();
    const transport = new FakeMqttTransport();
    const bg = createBackground(app.services, { transport });
    expect(bg.bridge).not.toBeNull();
    expect(bg.jobs.map((j) => j.name)).toContain("mqtt-bridge-stats");
    await bg.start();
    expect(transport.started).toBe(true);
    await bg.stop();
    expect(transport.started).toBe(false);
  });

  it("does not start the jobs when the broker refuses the bridge", async () => {
    const app = createTestApp();
    const transport = new FakeMqttTransport();
    transport.failStart = new Error("refused");
    const started: string[] = [];
    const bg = createBackground(app.services, {
      transport,
      scheduler: {
        name: "spy",
        start: (jobs) => {
          started.push(...jobs.map((j) => j.name));
        },
        stop: async () => undefined,
      },
    });
    await expect(bg.start()).rejects.toThrow("refused");
    expect(started).toEqual([]);
  });
});
