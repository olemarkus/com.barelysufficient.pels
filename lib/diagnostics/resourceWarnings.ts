import v8 from 'node:v8';
import { resolveSmapsSummary } from '../diagnostics/smapsRollup';
import { getPerfSnapshot } from '../utils/perfCounters';
import { getRecentPlanRebuildTraces, summarizeRecentPlanRebuildTraces } from '../utils/planRebuildTrace';
import { listRecentRuntimeSpans, listRuntimeSpans } from '../utils/runtimeTrace';
import { getDebugEmitter, getLogger } from '../logging/logger';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { reclaimHeapPages } from './heapReclaim';
import { type AppMemoryUsageSampler, captureAppMemorySnapshot } from './appMemoryFootprint';
import { createCallRateLog } from './callRateLog';
import { readSettingsApiSpans } from './settingsApiTrace';
import {
  CPU_USAGE_SAMPLE_INTERVAL_MS, CpuUsageHistory, readProcessCpuUsage,
} from './cpuUsageHistory';

const resourceWarningLogger = getLogger('perf/resource-warnings');
const emitPerfDebug = getDebugEmitter('perf', 'perf');

type HomeyProcessEvent = 'cpuwarn' | 'memwarn' | 'unload';

type HomeyEmitter = {
  on?: (event: HomeyProcessEvent, listener: (payload: unknown) => void) => void;
  off?: (event: HomeyProcessEvent, listener: (payload: unknown) => void) => void;
  removeListener?: (event: HomeyProcessEvent, listener: (payload: unknown) => void) => void;
};

type StartResourceWarningListenersParams = {
  // This listener path consumes only the SDK's event-emitter surface (cpuwarn /
  // memwarn / unload), never settings/clock — so it depends on the local
  // HomeyEmitter shape directly, not the HomeyRuntime port. The full injected
  // instance structurally satisfies it.
  homey: HomeyEmitter;
  // Homey's own reading of this app's memory, which the sandbox cannot read itself.
  memoryUsage: AppMemoryUsageSampler;
};

const summarizeDuration = (
  durations: ReturnType<typeof getPerfSnapshot>['durations'],
  key: string,
): { count: number; avgMs: number; maxMs: number } => {
  const entry = durations[key];
  if (!entry || typeof entry.count !== 'number' || entry.count <= 0) {
    return { count: 0, avgMs: 0, maxMs: 0 };
  }
  return {
    count: entry.count,
    avgMs: Number((entry.totalMs / entry.count).toFixed(2)),
    maxMs: Number(entry.maxMs.toFixed(2)),
  };
};

const MB = 1024 * 1024;

export const resolveMemoryMb = (): Record<string, number | string> => {
  let heap: ReturnType<typeof v8.getHeapStatistics>;
  try {
    heap = v8.getHeapStatistics();
  } catch {
    return { source: 'unavailable' };
  }
  const result: Record<string, number | string> = {
    heapUsedMb: Math.round(heap.used_heap_size / MB * 10) / 10,
    heapTotalMb: Math.round(heap.total_heap_size / MB * 10) / 10,
    heapLimitMb: Math.round(heap.heap_size_limit / MB * 10) / 10,
    externalMb: Math.round(heap.external_memory / MB * 10) / 10,
    mallocMb: Math.round(heap.malloced_memory / MB * 10) / 10,
  };
  // RSS read is best-effort: on Homey runtimes where libuv refuses
  // `/proc/self/stat`, `process.memoryUsage()` throws ENOENT
  // `uv_resident_set_memory`. Keep the heap fields rather than collapsing the
  // whole payload to "unavailable".
  try {
    const mem = process.memoryUsage();
    /* eslint-disable-next-line functional/immutable-data -- Local payload accumulator. */
    Object.assign(result, {
      rssMb: Math.round(mem.rss / MB * 10) / 10,
      arrayBuffersMb: Math.round(mem.arrayBuffers / MB * 10) / 10,
    });
  } catch {
    /* RSS unsupported on this platform; keep heap stats. */
  }
  return result;
};

export const resolveHeapSpaces = (): Record<string, string> => {
  try {
    return Object.fromEntries(
      v8.getHeapSpaceStatistics()
        .filter((s) => s.space_used_size > 0)
        .map((s) => [s.space_name, `${Math.round(s.space_used_size / 1024)}KB/${Math.round(s.space_size / 1024)}KB`]),
    );
  } catch {
    return {};
  }
};

// Compiled code is about half of PELS's heap, so the perf line splits it out:
// bytecode and machine code with their metadata, plus the source V8 keeps for
// lazy compilation. Growth here is newly compiled code, not retained data.
// V8 walks the code-bearing spaces on the main thread for this (~8 ms on a
// laptop with a 77 MB heap), so callers sample it rather than read it per line.
export const resolveHeapCodeMb = (): Record<string, number> => {
  try {
    const code = v8.getHeapCodeStatistics();
    return {
      codeMb: Math.round(code.code_and_metadata_size / MB * 10) / 10,
      bytecodeMb: Math.round(code.bytecode_and_metadata_size / MB * 10) / 10,
      scriptSourceMb: Math.round(code.external_script_source_size / MB * 10) / 10,
    };
  } catch {
    return {};
  }
};

const buildWarningPerfPayload = (nowMs: number) => {
  const snapshot = getPerfSnapshot();
  return {
    memory: resolveMemoryMb(),
    heapSpaces: resolveHeapSpaces(),
    smaps: resolveSmapsSummary(),
    uptimeSec: Math.round((nowMs - snapshot.startedAt) / 1000),
    counts: {
      powerSampleRequested: snapshot.counts.power_sample_requested_total || 0,
      planRebuildRequested: snapshot.counts.plan_rebuild_requested_total || 0,
      planRebuild: snapshot.counts.plan_rebuild_total || 0,
      planRebuildFailed: snapshot.counts.plan_rebuild_failed_total || 0,
      powerSampleRerunRequested: snapshot.counts.power_sample_rerun_requested_total || 0,
      powerSampleRerunCoalesced: snapshot.counts.power_sample_rerun_coalesced_total || 0,
      powerSampleRerunExecuted: snapshot.counts.power_sample_rerun_executed_total || 0,
      dailyBudgetUpdate: snapshot.counts.daily_budget_update_total || 0,
      powerSample: snapshot.counts.power_sample_total || 0,
    },
    durations: {
      planBuild: summarizeDuration(snapshot.durations, 'plan_build_ms'),
      planRebuild: summarizeDuration(snapshot.durations, 'plan_rebuild_ms'),
      planRebuildBuild: summarizeDuration(snapshot.durations, 'plan_rebuild_build_ms'),
      planRebuildChange: summarizeDuration(snapshot.durations, 'plan_rebuild_change_ms'),
      planRebuildSnapshot: summarizeDuration(snapshot.durations, 'plan_rebuild_snapshot_ms'),
      planRebuildStatus: summarizeDuration(snapshot.durations, 'plan_rebuild_status_ms'),
      planRebuildStatusWrite: summarizeDuration(snapshot.durations, 'plan_rebuild_status_write_ms'),
      planRebuildApply: summarizeDuration(snapshot.durations, 'plan_rebuild_apply_ms'),
      deviceRefresh: summarizeDuration(snapshot.durations, 'device_refresh_ms'),
      deviceFetch: summarizeDuration(snapshot.durations, 'device_fetch_ms'),
      dailyBudgetUpdate: summarizeDuration(snapshot.durations, 'daily_budget_update_ms'),
      powerSampleBookkeeping: summarizeDuration(snapshot.durations, 'power_sample_bookkeeping_ms'),
      powerSampleCapacityGuard: summarizeDuration(snapshot.durations, 'power_sample_capacity_guard_ms'),
      powerSampleBudget: summarizeDuration(snapshot.durations, 'power_sample_budget_ms'),
      powerSampleRebuild: summarizeDuration(snapshot.durations, 'power_sample_rebuild_ms'),
      powerSampleRebuildWait: summarizeDuration(snapshot.durations, 'power_sample_rebuild_wait_ms'),
      powerSampleSnapshot: summarizeDuration(snapshot.durations, 'power_sample_snapshot_ms'),
      powerSampleState: summarizeDuration(snapshot.durations, 'power_sample_state_ms'),
      powerSampleUi: summarizeDuration(snapshot.durations, 'power_sample_ui_ms'),
    },
    rebuilds: {
      window: summarizeRecentPlanRebuildTraces(120_000, nowMs),
      recent: getRecentPlanRebuildTraces(6, nowMs),
    },
    active: listRuntimeSpans(8, nowMs),
    recent: listRecentRuntimeSpans(16, 30_000, nowMs),
  };
};

// One structured record, not the two prose lines this used to write. The first
// of those (`[perf] homey memwarn count=2 limit=5`) was byte-identical across
// all 663 emissions in the sampled production window, and the second wrapped its
// JSON in a prose prefix that made the whole payload unparseable to anything but
// a regex. `.error` keeps them on Homey's error channel — `homeyDestination`
// routes at/above pino's error level there — so the routing is unchanged and only
// the encoding moves.

/**
 * How often the full perf context rides along with a warning.
 *
 * Matched to the window the payload itself summarises
 * (`summarizeRecentPlanRebuildTraces(120_000)`): a second context inside that
 * window is largely a re-dump of the same rows, so the interval is the point
 * below which the extra copy stops telling a reader anything new.
 *
 * It needs an interval at all because the context is the most expensive thing
 * this file does — roughly 4.7 KB of walked rebuild traces and runtime spans,
 * serialised at precisely the moment the runtime has told us memory is tight.
 * Building it per warning is worst-case behaviour: the diagnostic allocates
 * hardest exactly when the condition it reports is at its worst, against a
 * 70 MB heap limit. 299 of the 663 warnings in the sampled window arrived
 * within 60 s of the previous one.
 */
const WARNING_CONTEXT_INTERVAL_MS = 120_000;

/**
 * The context budget, shared by every warning kind.
 *
 * One budget rather than one per kind, because the payload is not per-kind: it
 * summarises the SAME global 120 s window of rebuild traces and runtime spans
 * whichever warning carried it. Two private counters would each treat a
 * combined CPU-and-memory episode as their first and dump ~4.7 KB of
 * substantially the same rows — doubling the allocation in exactly the episode
 * the interval exists to protect.
 *
 * `suppressedContext` is shared for the same reason: it counts warnings of any
 * kind that went without context since the last one carried it, which is the
 * number a reader needs to tell a quiet period from a suppressed burst.
 */
type WarningContextBudget = {
  /** Take the context if it is due, and say how many were skipped waiting. */
  claim(nowMs: number): { withContext: boolean; suppressedContext: number };
};

const createWarningContextBudget = (): WarningContextBudget => {
  let lastContextAtMs: number | null = null;
  let suppressedContextCount = 0;
  return {
    claim(nowMs: number) {
      const withContext = lastContextAtMs === null
        || (nowMs - lastContextAtMs) >= WARNING_CONTEXT_INTERVAL_MS;
      const suppressedContext = suppressedContextCount;
      if (withContext) {
        lastContextAtMs = nowMs;
        suppressedContextCount = 0;
      } else {
        suppressedContextCount += 1;
      }
      return { withContext, suppressedContext };
    },
  };
};

/**
 * Minimum interval between warning-triggered reclaims.
 *
 * Warnings arrive every ~10 s in a storm, and a collection that just ran has
 * nothing more to give back for a while; each one is also a ~10 ms
 * stop-the-world pause. A scheduled reclaim yields to a recent warning
 * reclaim, but it leaves the warning throttle untouched.
 */
const HEAP_RECLAIM_MIN_INTERVAL_MS = 30_000;

/**
 * The backstop cadence, so the plateau never forms between warnings.
 *
 * The pooled pages accumulate over hours: production climbed ~18 MB in two
 * hours and then sat 1–2 MB under the warn line, where a run of consecutive
 * warnings is only a matter of time. Returning them every ten minutes keeps
 * RSS near the post-boot baseline instead of letting it drift up to where the
 * watchdog starts counting. See `heapReclaim.ts` for the measurement.
 */
const HEAP_RECLAIM_INTERVAL_MS = 10 * 60_000;

type HeapReclaimTrigger = 'memwarn' | 'interval';

type HeapReclaimer = {
  /** Reclaim now unless a warning already triggered a recent reclaim. */
  reclaim(trigger: HeapReclaimTrigger, nowMs: number): void;
};

// Warning-triggered reclaims retain their before/after evidence at info;
// routine maintenance belongs to perf debug. An unavailable collector warns once.
const createHeapReclaimer = (): HeapReclaimer => {
  let lastWarningReclaimAtMs: number | null = null;
  let unavailableLogged = false;
  return {
    reclaim(trigger, nowMs) {
      if (lastWarningReclaimAtMs !== null && nowMs - lastWarningReclaimAtMs < HEAP_RECLAIM_MIN_INTERVAL_MS) return;
      if (trigger === 'memwarn') lastWarningReclaimAtMs = nowMs;
      const outcome = reclaimHeapPages();
      if (outcome.status === 'unavailable') {
        if (unavailableLogged) return;
        unavailableLogged = true;
        resourceWarningLogger.warn({ event: 'heap_reclaim_unavailable', trigger, reason: outcome.reason });
        return;
      }
      const fields = {
        event: 'heap_pages_reclaimed',
        trigger,
        durationMs: outcome.durationMs,
        heapTotalBeforeMb: outcome.before.heapTotalMb,
        heapTotalAfterMb: outcome.after.heapTotalMb,
        rssBeforeMb: outcome.before.rssMb,
        rssAfterMb: outcome.after.rssMb,
      };
      if (trigger === 'memwarn') resourceWarningLogger.info(fields);
      else emitPerfDebug(fields);
    },
  };
};

const readWarningCount = (payload: unknown): number | null => (
  isUnknownRecord(payload) && typeof payload.count === 'number' && Number.isFinite(payload.count)
    ? payload.count
    : null
);

// The WARNING itself is never throttled — every one from the second on is
// logged as an error, because the arrival rate is itself the signal. Only the
// context is rationed, and a record that goes without says how many preceded
// it, so a reader can tell a quiet period from a suppressed burst.
//
// Homey's first warning in a run is usually a passing peak, so it is logged at
// info under its own event, without the context: it still shows when a run
// began and, for CPU, how busy PELS was when it did.
//
// Every CPU warning carries the CPU samples and any recent Settings requests
// even when the full context budget is unavailable.
const createWarnLogger = (
  kind: 'cpuwarn' | 'memwarn',
  budget: WarningContextBudget,
  cpuHistory: CpuUsageHistory,
): ((payload: unknown) => void) => {
  return (payload: unknown): void => {
    const count = readWarningCount(payload);
    const limit = isUnknownRecord(payload) && typeof payload.limit === 'number' && Number.isFinite(payload.limit)
      ? payload.limit
      : null;
    const nowMs = Date.now();
    const cpu = kind === 'cpuwarn' ? {
      cpu: cpuHistory.summarize(readProcessCpuUsage()),
      settingsApi: readSettingsApiSpans(nowMs),
    } : {};
    if (count === 1) {
      resourceWarningLogger.info({ event: 'homey_resource_warning_first', kind, limit, ...cpu });
      return;
    }
    const { withContext, suppressedContext } = budget.claim(nowMs);
    resourceWarningLogger.error({
      event: `homey_${kind}`,
      kind,
      count,
      limit,
      ...cpu,
      ...(withContext
        ? { perf: buildWarningPerfPayload(nowMs) }
        : { perfContextSuppressed: true }),
      ...(withContext && suppressedContext > 0 ? { suppressedContextCount: suppressedContext } : {}),
    });
  };
};

// Capture the early RSS steps more closely, then keep the half-hourly cadence.
const STARTUP_FOOTPRINT_INTERVAL_MS = 5 * 60_000;
const STARTUP_FOOTPRINT_WINDOW_MS = 3 * 60 * 60_000;
const FOOTPRINT_INTERVAL_MS = 30 * 60_000;
/** How often the frequent-call log compares the Homey API and refresh counters (`callRateLog.ts`). */
const CALL_RATE_INTERVAL_MS = 10 * 60_000;

/**
 * How often a memory warning may ask Homey for a fresh reading.
 *
 * Warnings come every 10 s in a run; one reading per run segment is what a
 * reader needs to see how far over the line the app is, and each one is a
 * local HTTP request made while memory is tight.
 */
const FOOTPRINT_WARNING_MIN_INTERVAL_MS = 30_000;

type FootprintTrigger = 'memwarn' | 'interval';

const createFootprintRecorder = (memoryUsage: AppMemoryUsageSampler) => {
  let lastWarningReadAtMs: number | null = null;
  const record = (trigger: FootprintTrigger, warningCount: number | null): void => {
    captureAppMemorySnapshot(memoryUsage).then((snapshot) => {
      resourceWarningLogger.info({
        event: 'app_memory_footprint',
        trigger,
        ...(warningCount === null ? {} : { warningCount }),
        ...snapshot,
      });
    }).catch((error: unknown) => {
      resourceWarningLogger.warn({
        event: 'app_memory_footprint_failed',
        trigger,
        reason: error instanceof Error ? error.message : String(error),
      });
    });
  };
  return {
    onWarning(payload: unknown, nowMs: number): void {
      if (lastWarningReadAtMs !== null && nowMs - lastWarningReadAtMs < FOOTPRINT_WARNING_MIN_INTERVAL_MS) return;
      lastWarningReadAtMs = nowMs;
      record('memwarn', readWarningCount(payload));
    },
    onInterval(): void {
      record('interval', null);
    },
  };
};

function startPeriodicFootprints(record: () => void): () => void {
  const startedAtMs = performance.now();
  let targetMs = STARTUP_FOOTPRINT_INTERVAL_MS;
  const schedule = (): ReturnType<typeof setTimeout> => {
    const delayMs = Math.ceil(targetMs - (performance.now() - startedAtMs));
    return setTimeout(() => {
      // Advance past the assigned slot and any slots missed during a stall.
      const elapsedMs = Math.max(targetMs, performance.now() - startedAtMs);
      const inStartup = elapsedMs < STARTUP_FOOTPRINT_WINDOW_MS;
      const intervalMs = inStartup ? STARTUP_FOOTPRINT_INTERVAL_MS : FOOTPRINT_INTERVAL_MS;
      const phaseStartMs = inStartup ? 0 : STARTUP_FOOTPRINT_WINDOW_MS;
      targetMs = phaseStartMs + (Math.floor((elapsedMs - phaseStartMs) / intervalMs) + 1) * intervalMs;
      timer = schedule();
      record();
    }, delayMs).unref();
  };
  let timer = schedule();
  return () => clearTimeout(timer);
}

export const startResourceWarningListeners = (
  params: StartResourceWarningListenersParams,
): (() => void) | undefined => {
  const { homey: emitter, memoryUsage } = params;
  if (!emitter || typeof emitter.on !== 'function') return undefined;

  // One budget for both listeners — see `WarningContextBudget`. Created per
  // start rather than at module scope so a restart begins with a clean window
  // and tests do not inherit one another's.
  const contextBudget = createWarningContextBudget();
  const cpuHistory = new CpuUsageHistory(readProcessCpuUsage());
  const cpuSampler = setInterval(() => cpuHistory.record(readProcessCpuUsage()), CPU_USAGE_SAMPLE_INTERVAL_MS);
  cpuSampler.unref();
  const cpuwarn = createWarnLogger('cpuwarn', contextBudget, cpuHistory);
  const logMemwarn = createWarnLogger('memwarn', contextBudget, cpuHistory);
  const footprint = createFootprintRecorder(memoryUsage);
  // The warning is logged first, so its perf payload records the state the
  // platform actually objected to; the reclaim then answers it. The first
  // warning of a run (`count === 1`) is answered too — it is the earliest
  // moment the pooled pages can be handed back.
  const reclaimer = createHeapReclaimer();
  const memwarn = (payload: unknown): void => {
    try {
      logMemwarn(payload);
    } finally {
      // The diagnostic walks traces and spans at the moment memory is tightest;
      // if that ever throws, the one lever that answers the warning still runs.
      reclaimer.reclaim('memwarn', Date.now());
      // Asked after the reclaim, so the reading shows what the collection could not give back.
      footprint.onWarning(payload, Date.now());
    }
  };
  const unload = (): void => {
    resourceWarningLogger.info({ event: 'homey_unload' });
  };

  emitter.on('cpuwarn', cpuwarn);
  emitter.on('memwarn', memwarn);
  emitter.on('unload', unload);
  const backstop = setInterval(() => reclaimer.reclaim('interval', Date.now()), HEAP_RECLAIM_INTERVAL_MS);
  backstop.unref();
  const stopFootprints = startPeriodicFootprints(footprint.onInterval);
  const callRates = createCallRateLog(Date.now());
  const callRateTimer = setInterval(() => callRates.onInterval(Date.now()), CALL_RATE_INTERVAL_MS);
  callRateTimer.unref();

  return () => {
    clearInterval(cpuSampler);
    clearInterval(backstop);
    stopFootprints();
    clearInterval(callRateTimer);
    if (typeof emitter.off === 'function') {
      emitter.off('cpuwarn', cpuwarn);
      emitter.off('memwarn', memwarn);
      emitter.off('unload', unload);
      return;
    }
    if (typeof emitter.removeListener === 'function') {
      emitter.removeListener('cpuwarn', cpuwarn);
      emitter.removeListener('memwarn', memwarn);
      emitter.removeListener('unload', unload);
    }
  };
};
