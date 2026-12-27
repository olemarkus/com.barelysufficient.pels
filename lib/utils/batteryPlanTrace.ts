import { createRuntimeTrace } from './runtimeTrace';

// Only actual solves enter this history. A burst of cached reads or other
// runtime work must not evict them before Homey reports a CPU warning.
const MAX_RECENT_SOLVES = 8;
const trace = createRuntimeTrace(MAX_RECENT_SOLVES);

export function timeBatterySolve<T>(pass: 'household' | 'export' | 'active_value', solve: () => T): T {
  const end = trace.startRuntimeSpan(pass);
  try {
    return solve();
  } finally {
    end();
  }
}

export function recentBatterySolves(nowMs: number) {
  const recent = trace.listRecentRuntimeSpans(MAX_RECENT_SOLVES, 30_000, nowMs);
  return recent.length ? recent : undefined;
}
