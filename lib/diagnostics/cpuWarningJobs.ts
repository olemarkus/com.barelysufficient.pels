import {
  type ActiveRuntimeSpan, listRecentRuntimeSpans, listRuntimeSpans, type RecentRuntimeSpan,
} from '../utils/runtimeTrace';

/** The same half minute the warning's CPU steps cover (`cpuUsageHistory.ts`). */
const WINDOW_MS = 30_000;
/** Below this a job cannot explain a warning; a power sample alone leaves several such spans. */
const MIN_CPU_MS = 10;
const MAX_RUNNING_JOBS = 8;
const MAX_RECENT_JOBS = 12;

/**
 * What PELS was doing when Homey warned about its CPU use: jobs still running,
 * and the finished ones that used most CPU, costliest first. `endedAgoMs` and
 * `durationMs` place a job on the warning's CPU steps. CPU in a step that no
 * job covers was work PELS does not time.
 */
export function readCpuWarningJobs(
  nowMs: number,
): { running: ActiveRuntimeSpan[]; recent: RecentRuntimeSpan[] } | undefined {
  const running = listRuntimeSpans(MAX_RUNNING_JOBS, nowMs);
  const recent = listRecentRuntimeSpans(Infinity, WINDOW_MS, nowMs)
    .filter((job) => job.cpuMs >= MIN_CPU_MS)
    .sort((left, right) => right.cpuMs - left.cpuMs)
    .slice(0, MAX_RECENT_JOBS);
  return running.length || recent.length ? { running, recent } : undefined;
}
