import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { goalRunFor } from './goalRun';
import type { DeferredObjectiveRosterRead } from './objectiveStore';
import type { DeferredObjectivePlanHistoryRecorder } from './planHistory';

// Bound crash-recovery watermark drift without writing settings on every delivery tick.
export const WATERMARK_IDLE_REFRESH_MS = 5 * 60 * 1000;

export type PlanHistoryWatermarkRead =
  | { kind: 'absent' }
  | { kind: 'corrupt' }
  | { kind: 'unavailable' }
  | { kind: 'present'; atMs: number };

export type PlanHistoryWatermarkStore = {
  read(): PlanHistoryWatermarkRead;
  write(atMs: number): boolean;
};

type Recorder = Pick<
  DeferredObjectivePlanHistoryRecorder, 'observe' | 'backfillFromConfig' | 'flushIfDirty' | 'isDirty'
>;
type OfflineRecovery =
  | { kind: 'read_watermark' }
  | { kind: 'read_roster'; fromMs: number }
  | { kind: 'save' }
  | { kind: 'complete' };

/** Owns the initial offline scan and the watermark for one history recorder. */
export function createPlanHistoryObservation(
  recorder: Recorder,
  watermarkStore: PlanHistoryWatermarkStore,
  readFreshRoster: () => DeferredObjectiveRosterRead,
  bootAtMs: number,
): {
  observe: Recorder['observe'];
  canFinalizeDeadline(deadlineAtMs: number): boolean;
  finish(nowMs: number): void;
} {
  let recovery: OfflineRecovery = { kind: 'read_watermark' };
  let committedAtMs: number | undefined;

  const commitWatermark = (atMs: number): boolean => {
    if (committedAtMs !== undefined && atMs <= committedAtMs) return true;
    if (!watermarkStore.write(atMs)) return false;
    committedAtMs = atMs;
    return true;
  };

  const scanOfflineWindow = (): void => {
    if (recovery.kind === 'read_watermark') {
      const watermark = watermarkStore.read();
      if (watermark.kind === 'unavailable') return;
      if (watermark.kind === 'present' && watermark.atMs <= bootAtMs) {
        committedAtMs = watermark.atMs;
        recovery = watermark.atMs === bootAtMs
          ? { kind: 'complete' }
          : { kind: 'read_roster', fromMs: watermark.atMs };
      } else {
        recovery = { kind: 'save' };
      }
    }
    if (recovery.kind === 'read_roster') {
      const roster = readFreshRoster();
      if (roster.status === 'unavailable') return;
      const configs = Object.entries(roster.settings.objectivesByDeviceId).flatMap(([deviceId, entry]) => (
        entry.enabled && entry.preparation === undefined
          ? [{
            deviceId, deadlineAtMs: entry.deadlineAtMs,
            targetValue: resolveObjectiveTargetValue(entry), run: goalRunFor(entry),
          }]
          : []
      ));
      recorder.backfillFromConfig(configs, recovery.fromMs, bootAtMs);
      // The recorder holds the scan result. A failed save retries those entries
      // without re-reading a roster that may have changed since scanning.
      recovery = { kind: 'save' };
    }
  };

  const acknowledgeRecovery = (): boolean => {
    if (recorder.isDirty()) return false;
    if (recovery.kind === 'save' && commitWatermark(bootAtMs)) recovery = { kind: 'complete' };
    return recovery.kind === 'complete';
  };

  const flushObservation = (): boolean => {
    recorder.flushIfDirty();
    return acknowledgeRecovery();
  };

  const recoverOfflineWindow = (): void => {
    scanOfflineWindow();
    if (recovery.kind === 'save') flushObservation();
  };

  const canFinalizeOfflineDeadline = (): boolean => (
    recovery.kind === 'complete' || (recovery.kind === 'save' && !recorder.isDirty())
  );

  recoverOfflineWindow();
  return {
    observe: (...args) => {
      const [, nowMs] = args;
      scanOfflineWindow();
      recorder.observe(...args);
      if (!flushObservation()) return;
      if (committedAtMs !== undefined && nowMs - committedAtMs < WATERMARK_IDLE_REFRESH_MS) return;
      commitWatermark(nowMs);
    },
    canFinalizeDeadline: (deadlineAtMs) => {
      if (recovery.kind === 'complete' || deadlineAtMs > bootAtMs) return true;
      recoverOfflineWindow();
      return canFinalizeOfflineDeadline();
    },
    finish: (nowMs) => {
      scanOfflineWindow();
      if (flushObservation()) commitWatermark(nowMs);
    },
  };
}

export type PlanHistoryObservation = ReturnType<typeof createPlanHistoryObservation>;
