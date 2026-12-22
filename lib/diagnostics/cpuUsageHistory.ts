/**
 * PELS's own CPU use over the last half minute, for a Homey CPU warning.
 *
 * Homey checks an app's CPU use about every 10 s and warns after the checks
 * run over its threshold, without saying by how much. The spans and rebuild
 * traces a warning carries only cover work PELS times, and the spike monitor
 * only logs a second at 85 % or more while the `perf` topic is on. Steady load
 * below that, or untimed work, left a warning with nothing to show whether
 * PELS was busy at all. These readings answer that, in 5 s steps.
 *
 * The history is a ring of cumulative readings; the caller supplies the clock
 * and CPU time, so the arithmetic stays free of timers.
 */

/** How often the owner records a reading. */
export const CPU_USAGE_SAMPLE_INTERVAL_MS = 5_000;

/** The span a warning reports: two of Homey's checks, so the run that warned and the one before it. */
const CPU_USAGE_WINDOW_MS = 30_000;

/** A step shorter than this is timer jitter, not a reading. */
const MIN_STEP_MS = 500;

/** Readings kept: the window plus one, so its first step has a start. */
const RETAINED_READINGS = Math.ceil(CPU_USAGE_WINDOW_MS / CPU_USAGE_SAMPLE_INTERVAL_MS) + 1;

/** Cumulative process and optional app-thread CPU time (user + system). */
export type CpuUsageReading = { atMs: number; cpuMs: number; threadCpuMs?: number };

/** One step of the window, oldest first: when it started, how long it ran, and the CPU share it used. */
export type CpuUsageStep = { fromAgoSec: number; sec: number; pct: number; threadPct?: number };

export type CpuUsageSummary = {
  /** CPU share over the whole window; above 100 % means more than one core. */
  pct: number;
  threadPct?: number;
  sec: number;
  steps: CpuUsageStep[];
};

const percent = (cpuMs: number, wallMs: number): number => Math.round((cpuMs / wallMs) * 1000) / 10;
const seconds = (ms: number): number => Math.round(ms / 100) / 10;

function cpuShares(start: CpuUsageReading, end: CpuUsageReading): { pct: number; threadPct?: number } {
  const wallMs = end.atMs - start.atMs;
  const pct = percent(end.cpuMs - start.cpuMs, wallMs);
  if (start.threadCpuMs === undefined || end.threadCpuMs === undefined) return { pct };
  return { pct, threadPct: percent(end.threadCpuMs - start.threadCpuMs, wallMs) };
}

export class CpuUsageHistory {
  private readings: CpuUsageReading[];

  constructor(start: CpuUsageReading) {
    this.readings = [start];
  }

  record(reading: CpuUsageReading): void {
    this.readings = [...this.readings, reading].slice(-RETAINED_READINGS);
  }

  /** The window ending at `now`, including the part since the last recorded reading. */
  summarize(now: CpuUsageReading): CpuUsageSummary | null {
    const since = now.atMs - CPU_USAGE_WINDOW_MS - MIN_STEP_MS;
    const recorded = this.readings.filter((reading) => reading.atMs >= since);
    // A history younger than the window starts at its first reading.
    const points = recorded.length > 0 ? recorded : this.readings.slice(-1);
    const last = points[points.length - 1]!;
    const ends = now.atMs - last.atMs >= MIN_STEP_MS ? [...points, now] : points;
    const steps = ends.slice(1).map((end, index) => {
      const start = ends[index]!;
      const wallMs = end.atMs - start.atMs;
      return {
        fromAgoSec: seconds(now.atMs - start.atMs),
        sec: seconds(wallMs),
        ...cpuShares(start, end),
      };
    });
    if (steps.length === 0) return null;
    const first = ends[0]!;
    const final = ends[ends.length - 1]!;
    return { ...cpuShares(first, final), sec: seconds(final.atMs - first.atMs), steps };
  }
}

/** Reads on the calling app thread. Some Node versions or sandboxes only expose process CPU. */
export const readProcessCpuUsage = (): CpuUsageReading => {
  const usage = process.cpuUsage();
  const reading = { atMs: performance.now(), cpuMs: (usage.user + usage.system) / 1000 };
  try {
    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Optional on older Node versions.
    const thread = process.threadCpuUsage?.();
    return thread ? { ...reading, threadCpuMs: (thread.user + thread.system) / 1000 } : reading;
  } catch {
    return reading;
  }
};
