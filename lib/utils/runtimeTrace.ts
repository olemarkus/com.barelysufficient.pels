type ActiveSpan = {
  name: string;
  startedAtMs: number;
  startedCpuMs: number;
};

type RecentSpan = {
  name: string;
  endedAtMs: number;
  durationMs: number;
  cpuMs: number;
};

const MAX_RECENT_SPANS = 512;

/** PELS's CPU time so far (user + system). */
const readCpuMs = (): number => {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1000;
};

/**
 * `cpuMs` on a span is the CPU time all of PELS used while the span was open.
 * For work that runs in one go it is that work's own cost. A span that waits,
 * or that overlaps another, also counts what ran meanwhile, so spans do not add up.
 */

/** An in-flight span: how long it has been running. */
export type ActiveRuntimeSpan = {
  name: string;
  runningMs: number;
  cpuMs: number;
};

/** A finished span: how long it took, and how long ago it ended. */
export type RecentRuntimeSpan = {
  name: string;
  durationMs: number;
  cpuMs: number;
  endedAgoMs: number;
};

/** Owns active spans and a bounded history for one kind of runtime work. */
export function createRuntimeTrace(maxRecentSpans: number) {
  let nextSpanId = 1;
  const activeSpans = new Map<number, ActiveSpan>();
  let nextRecentSpanId = 1;
  const recentSpans = new Map<number, RecentSpan>();

  const pushRecentSpan = (span: RecentSpan): void => {
    recentSpans.set(nextRecentSpanId, span);
    nextRecentSpanId += 1;
    while (recentSpans.size > maxRecentSpans) {
      const oldestKey = recentSpans.keys().next().value;
      if (typeof oldestKey !== 'number') break;
      recentSpans.delete(oldestKey);
    }
  };

  const startRuntimeSpan = (name: string): (() => void) => {
    const spanId = nextSpanId;
    nextSpanId += 1;
    const startedAtMs = Date.now();
    activeSpans.set(spanId, { name, startedAtMs, startedCpuMs: readCpuMs() });

    let done = false;
    return () => {
      if (done) return;
      done = true;
      const active = activeSpans.get(spanId);
      activeSpans.delete(spanId);
      if (!active) return;
      const endedAtMs = Date.now();
      pushRecentSpan({
        name: active.name,
        endedAtMs,
        durationMs: Math.max(0, endedAtMs - active.startedAtMs),
        cpuMs: Math.round(readCpuMs() - active.startedCpuMs),
      });
    };
  };

  const listRuntimeSpans = (
    limit = 8,
    nowMs = Date.now(),
  ): ActiveRuntimeSpan[] => {
    const cpuMs = readCpuMs();
    return Array.from(activeSpans.values())
      .sort((left, right) => left.startedAtMs - right.startedAtMs)
      .slice(-Math.max(1, limit))
      .map((span) => ({
        name: span.name,
        runningMs: Math.max(0, nowMs - span.startedAtMs),
        cpuMs: Math.round(cpuMs - span.startedCpuMs),
      }));
  };

  const listRecentRuntimeSpans = (
    limit = 16,
    withinMs = 30_000,
    nowMs = Date.now(),
  ): RecentRuntimeSpan[] => (
    Array.from(recentSpans.values())
      .filter((span) => (nowMs - span.endedAtMs) <= withinMs)
      .sort((left, right) => right.endedAtMs - left.endedAtMs)
      .slice(0, Math.max(1, limit))
      .map((span) => ({
        name: span.name,
        durationMs: span.durationMs,
        cpuMs: span.cpuMs,
        endedAgoMs: Math.max(0, nowMs - span.endedAtMs),
      }))
  );

  return { startRuntimeSpan, listRuntimeSpans, listRecentRuntimeSpans };
}

export const { startRuntimeSpan, listRuntimeSpans, listRecentRuntimeSpans } = createRuntimeTrace(MAX_RECENT_SPANS);

/** Runs `work` inside a span, which ends when the work, or the promise it returns, settles. */
export function traceRuntimeWork<T>(name: string, work: () => T): T {
  const stopSpan = startRuntimeSpan(name);
  let pending = false;
  try {
    const result = work();
    if (!(result instanceof Promise)) return result;
    pending = true;
    // The chained promise is returned, so a rejection still reaches the caller.
    return result.finally(stopSpan) as T;
  } finally {
    if (!pending) stopSpan();
  }
}
