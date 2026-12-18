import type {
  ResolvedDeferredObjectivePlanHistoryProgressSample,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import type { TaskEvaluation } from './taskEvaluation';
import type { DeferredObjectiveDiagnostic } from './diagnosticsBridge';

// Two hundred quarter-hours cover about 50 hours. Longer runs use a coarser grid.
export const PROGRESS_SAMPLES_PER_ENTRY_CAP = 200;

// UTC buckets apply across daylight-saving transitions.
const PROGRESS_SAMPLE_INTERVAL_MS = 15 * 60 * 1000;

// Floor a timestamp to its containing 15-minute progress-sample bucket.
export const progressSampleBucketMs = (atMs: number): number => (
  Math.floor(atMs / PROGRESS_SAMPLE_INTERVAL_MS) * PROGRESS_SAMPLE_INTERVAL_MS
);

const buildProgressSample = (
  evaluation: TaskEvaluation,
  atMs: number,
): ResolvedDeferredObjectivePlanHistoryProgressSample | null => (
  evaluation.progress.kind === 'known' ? { atMs, value: evaluation.progress.value } : null
);

export const seedProgressSamples = (
  diag: DeferredObjectiveDiagnostic,
  nowMs: number,
): Map<number, ResolvedDeferredObjectivePlanHistoryProgressSample> => {
  const map = new Map<number, ResolvedDeferredObjectivePlanHistoryProgressSample>();
  const sample = buildProgressSample(diag.evaluation, nowMs);
  if (sample !== null) map.set(progressSampleBucketMs(nowMs), sample);
  return map;
};

// Double the grid until the samples fit, keeping the latest sample in each
// bucket so long runs keep their full shape at a lower resolution.
export const rebucketProgressSamples = (
  samples: ReadonlyMap<number, ResolvedDeferredObjectivePlanHistoryProgressSample>,
  cap: number,
): Map<number, ResolvedDeferredObjectivePlanHistoryProgressSample> => {
  if (samples.size <= cap) return new Map(samples);
  let gridMs = PROGRESS_SAMPLE_INTERVAL_MS;
  for (;;) {
    gridMs *= 2;
    const grouped = new Map<number, ResolvedDeferredObjectivePlanHistoryProgressSample>();
    for (const sample of samples.values()) {
      const key = Math.floor(sample.atMs / gridMs) * gridMs;
      const existing = grouped.get(key);
      if (existing === undefined || sample.atMs > existing.atMs) grouped.set(key, sample);
    }
    if (grouped.size <= cap) return grouped;
  }
};

export const recordProgressSample = (
  current: Map<number, ResolvedDeferredObjectivePlanHistoryProgressSample>,
  evaluation: TaskEvaluation,
  nowMs: number,
): Map<number, ResolvedDeferredObjectivePlanHistoryProgressSample> => {
  const sample = buildProgressSample(evaluation, nowMs);
  if (sample === null) return current;
  const next = new Map(current);
  next.set(progressSampleBucketMs(nowMs), sample);
  if (next.size <= PROGRESS_SAMPLES_PER_ENTRY_CAP) return next;
  return rebucketProgressSamples(next, PROGRESS_SAMPLES_PER_ENTRY_CAP);
};

export const drainProgressSamples = (
  samples: Map<number, ResolvedDeferredObjectivePlanHistoryProgressSample>,
): ResolvedDeferredObjectivePlanHistoryProgressSample[] => {
  const bounded = samples.size <= PROGRESS_SAMPLES_PER_ENTRY_CAP
    ? samples
    : rebucketProgressSamples(samples, PROGRESS_SAMPLES_PER_ENTRY_CAP);
  return [...bounded.values()].sort((a, b) => a.atMs - b.atMs);
};
