import fs from 'node:fs';
import { getDebugEmitter, isDebugTopicEnabled } from '../logging/logger';
import { getPerfSnapshotAndResetWindow, type PerfSnapshot } from '../utils/perfCounters';
import { startCpuSpikeMonitor } from '../utils/cpuSpikeMonitor';
import { resolveHeapCodeMb, resolveHeapSpaces, resolveMemoryMb } from '../diagnostics/resourceWarnings';
import { drainGcWindow, startGcObserver } from '../diagnostics/gcObserver';
import { drainOpRssWindow } from '../utils/opRssTracker';
import { resolveSmapsDetail, resolveSmapsSummary } from '../diagnostics/smapsRollup';

const HEAP_CODE_SAMPLE_EVERY = 10;
let heapCodeCallIndex = 0;
let lastHeapCode: Record<string, number> = {};
// Every 10th perf line (5 min at the 30 s cadence) reads the code statistics;
// the lines between repeat the last reading.
const resolveSampledHeapCodeMb = (): Record<string, number> => {
  if (heapCodeCallIndex % HEAP_CODE_SAMPLE_EVERY === 0) lastHeapCode = resolveHeapCodeMb();
  heapCodeCallIndex += 1;
  return lastHeapCode;
};

const NON_RETRYABLE_FD_PROBE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

let fdCountSupported: boolean | undefined;
export const resolveFdCount = (): number | null => {
  if (fdCountSupported === false) return null;
  try {
    const entries = fs.readdirSync('/proc/self/fd');
    fdCountSupported = true;
    return entries.length;
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String(error.code)
      : '';
    // Only treat platform-level "not supported" as permanently unsupported.
    // Transient pressure (EMFILE, EAGAIN, EIO) is exactly when this metric
    // is most valuable, so leave the probe armed for the next call.
    if (NON_RETRYABLE_FD_PROBE_CODES.has(code)) fdCountSupported = false;
    return null;
  }
};

type PerfDurationEntry = {
  totalMs: number;
  maxMs: number;
  count: number;
  avgMs?: number;
};

type PerfDelta = {
  counts: Record<string, number>;
  durations: Record<string, PerfDeltaDurationEntry>;
};

type PerfDeltaDurationEntry = {
  totalMs: number;
  count: number;
  maxMs: number;
  avgMs: number;
};

type PerfSummary = {
  planRebuilds: number;
  powerSamples: number;
  rebuildSkipRate: number;
  rebuildNoChangeRate: number;
  queueDepthGe2: number;
  queueDepthGe4: number;
  queueWaitAvgMs: number;
  queueWaitMaxMs: number;
  planBuildAvgMs: number;
  planBuildMaxMs: number;
  dailyBudgetAvgMs: number;
};


const VALUE_DURATION_KEYS = new Set([
  'plan_rebuild_ms',
  'plan_rebuild_queue_wait_ms',
  'plan_rebuild_build_ms',
  'plan_rebuild_change_ms',
  'plan_rebuild_snapshot_ms',
  'plan_rebuild_status_ms',
  'plan_rebuild_status_write_ms',
  'plan_rebuild_apply_ms',
  'plan_build_ms',
  'power_sample_ms',
  'power_sample_bookkeeping_ms',
  'power_sample_capacity_guard_ms',
  'power_sample_budget_ms',
  'power_sample_rebuild_ms',
  'power_sample_rebuild_wait_ms',
  'power_sample_snapshot_ms',
  'power_sample_state_ms',
  'power_sample_ui_ms',
  'daily_budget_update_ms',
  'daily_budget_compute_ms',
  'daily_budget_persist_ms',
  'power_tracker_store_write_ms',
  'device_fetch_ms',
  'device_fetch_full_ms',
  'device_fetch_targeted_ms',
  'device_refresh_ms',
  'evaluate_deferred_objectives_ms',
  'sample_sustainable_heating_power_ms',
  'heating_delivery_evidence_read_ms',
  'heating_delivery_evidence_publish_ms',
  // Plan-build sub-stages (recorded by `trackPlanStage`, lib/plan/planStageTiming.ts). Surfaced
  // so the perf log shows which sub-stage dominates plan_build_ms when the
  // total regresses.
  'plan_context_ms',
  'plan_meta_ms',
  'plan_shedding_ms',
  'plan_devices_ms',
  'plan_restore_ms',
  'plan_hold_ms',
  'plan_reasons_ms',
  'plan_finalize_ms',
  'plan_headroom_cooldown_ms',
  // Inside buildInitialPlanDevices, accumulated across the per-device loop.
  'plan_devices_setup_ms',
  'plan_devices_base_ms',
  'plan_devices_offstate_ms',
  // Inside buildPlanSnapshotWithTimings — regions outside the sub-stage list above.
  'plan_deferred_objective_observe_ms',
  'plan_overshoot_ms',
  'plan_observe_diag_ms',
  'plan_emit_deferred_ms',
]);

const buildPerfDelta = (current: PerfSnapshot, previous?: PerfSnapshot | null): PerfDelta => {
  if (!previous) return { counts: {}, durations: {} };
  const countsDelta = Object.keys(current.counts).reduce<Record<string, number>>((acc, key) => {
    const delta = (current.counts[key] || 0) - (previous.counts[key] || 0);
    if (delta === 0) return acc;
    return { ...acc, [key]: delta };
  }, {});
  const durationsDelta = Object.keys(current.durations).reduce<Record<string, PerfDeltaDurationEntry>>((acc, key) => {
    const currentEntry = current.durations[key];
    if (currentEntry === undefined) return acc;
    const previousEntry = previous.durations[key] || { totalMs: 0, count: 0, maxMs: 0 };
    const deltaTotalMs = currentEntry.totalMs - previousEntry.totalMs;
    const deltaCount = currentEntry.count - previousEntry.count;
    if (deltaTotalMs === 0 && deltaCount === 0) return acc;
    const avgMs = deltaCount > 0 ? deltaTotalMs / deltaCount : 0;
    const windowMaxMs = typeof currentEntry.windowMaxMs === 'number'
      ? currentEntry.windowMaxMs
      : currentEntry.maxMs;
    return {
      ...acc,
      [key]: {
        totalMs: deltaTotalMs,
        count: deltaCount,
        maxMs: windowMaxMs,
        avgMs,
      },
    };
  }, {});
  return { counts: countsDelta, durations: durationsDelta };
};

type LoggedDuration = {
  count: number;
  totalMs: number;
  maxMs: number;
};

// One object per op instead of the pre-formatted line this used to emit
// (`plan_build_ms: count=1 totalMs=121.0 avgMs=121.0 maxMs=121.0`). Nothing could
// read `maxMs` out of that without a regex, which is the whole objection to prose
// in a structured log — `resourceWarnings.summarizeDuration` has emitted the
// object shape all along.
//
// `avgMs` is gone rather than converted: it is `totalMs / count`, so it was a
// third of the numbers on every entry restating the other two.
const buildLoggedDurations = (
  durations: Record<string, PerfDurationEntry>,
): Record<string, LoggedDuration> => Object.fromEntries(
  Object.entries(durations).map(([key, value]) => [key, {
    count: value.count,
    totalMs: roundTo(value.totalMs, 1),
    maxMs: roundTo(value.maxMs, 1),
  }]),
);

const filterDeltaDurations = (durations: PerfDelta['durations']): PerfDelta['durations'] => (
  Object.fromEntries(
    Object.entries(durations).filter(([key]) => VALUE_DURATION_KEYS.has(key)),
  )
);

const roundTo = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

const getCounter = (counts: Record<string, number>, key: string): number => counts[key] || 0;

const getDuration = (
  durations: PerfDelta['durations'],
  key: string,
): { totalMs: number; count: number; maxMs: number; avgMs: number } => (
  durations[key] || { totalMs: 0, count: 0, maxMs: 0, avgMs: 0 }
);

const buildPerfSummary = (delta: PerfDelta): PerfSummary => {
  const planRebuilds = getCounter(delta.counts, 'plan_rebuild_total');
  const powerSamples = getCounter(delta.counts, 'power_sample_total');
  const skipped = getCounter(delta.counts, 'plan_rebuild_skipped_total');
  const noChange = getCounter(delta.counts, 'plan_rebuild_no_change_total');
  const queueDepthGe2 = getCounter(delta.counts, 'plan_rebuild_queue_depth_ge_2_total');
  const queueDepthGe4 = getCounter(delta.counts, 'plan_rebuild_queue_depth_ge_4_total');

  const queueWait = getDuration(delta.durations, 'plan_rebuild_queue_wait_ms');
  const planBuild = getDuration(delta.durations, 'plan_build_ms');
  const dailyBudget = getDuration(delta.durations, 'daily_budget_update_ms');

  const rebuildSkipRate = powerSamples > 0 ? skipped / powerSamples : 0;
  const rebuildNoChangeRate = planRebuilds > 0 ? noChange / planRebuilds : 0;

  return {
    planRebuilds,
    powerSamples,
    rebuildSkipRate: roundTo(rebuildSkipRate, 3),
    rebuildNoChangeRate: roundTo(rebuildNoChangeRate, 3),
    queueDepthGe2,
    queueDepthGe4,
    queueWaitAvgMs: roundTo(queueWait.avgMs || 0, 2),
    queueWaitMaxMs: roundTo(queueWait.maxMs || 0, 2),
    planBuildAvgMs: roundTo(planBuild.avgMs || 0, 2),
    planBuildMaxMs: roundTo(planBuild.maxMs || 0, 2),
    dailyBudgetAvgMs: roundTo(dailyBudget.avgMs || 0, 2),
  };
};

const emitPerfDebug = getDebugEmitter('perf', 'perf');
// The `perf` topic gates the counters AND the observers behind them: the GC
// observer and the CPU spike monitor only run while the owner has it on.
const isPerfEnabled = (): boolean => isDebugTopicEnabled('perf');

export const startPerfLogger = (params: {
  error?: (...args: unknown[]) => void;
  intervalMs?: number;
}): (() => void) => {
  const intervalMs = typeof params.intervalMs === 'number' ? params.intervalMs : 30 * 1000;
  let lastSnapshot: PerfSnapshot | null = null;
  let stopCpuMonitor: (() => void) | undefined;
  let stopGcObserver: (() => void) | undefined;
  const syncObservers = (): void => {
    const enabled = isPerfEnabled();
    if (enabled) {
      if (!stopGcObserver) stopGcObserver = startGcObserver();
      if (!stopCpuMonitor) {
        stopCpuMonitor = startCpuSpikeMonitor({
          isEnabled: isPerfEnabled,
        });
      }
      return;
    }
    if (stopGcObserver) {
      stopGcObserver();
      stopGcObserver = undefined;
      drainGcWindow();
    }
    if (stopCpuMonitor) {
      stopCpuMonitor();
      stopCpuMonitor = undefined;
    }
  };
  const logCounters = () => {
    syncObservers();
    if (!isPerfEnabled()) return;
    const snapshot = getPerfSnapshotAndResetWindow();
    const delta = buildPerfDelta(snapshot, lastSnapshot);
    lastSnapshot = snapshot;
    const filteredDeltaDurations = filterDeltaDurations(delta.durations);
    const uptimeSec = Math.round((Date.now() - snapshot.startedAt) / 1000);
    const payload = {
      uptimeSec,
      memory: resolveMemoryMb(),
      heapSpaces: resolveHeapSpaces(),
      heapCode: resolveSampledHeapCodeMb(),
      smaps: resolveSmapsSummary(),
      smapsDetail: resolveSmapsDetail(),
      fdCount: resolveFdCount(),
      gc: drainGcWindow(),
      opRss: drainOpRssWindow(),
      summary: buildPerfSummary(delta),
      delta: {
        counts: delta.counts,
        durations: buildLoggedDurations(filteredDeltaDurations),
      },
    };
    emitPerfDebug({
      ...payload,
      event: 'perf_counters',
    });
  };
  logCounters();
  const timer = setInterval(logCounters, intervalMs);
  return () => {
    clearInterval(timer);
    stopCpuMonitor?.();
    stopGcObserver?.();
  };
};
