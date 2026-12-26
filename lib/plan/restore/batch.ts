import { RESTORE_BATCH_HEADROOM_FRACTION, RESTORE_BATCH_MAX_DEVICES } from '../planConstants';
import type { RestoreTiming } from './timing';
import type { RestoreBatchState } from './types';
import type { ShedDecisions } from '../shedDecisions';

// One-at-a-time admission: the exempt restore lane runs while shedding is
// latched, where batch continuation must stay off even in the hysteresis band
// (activeOvershoot false) — so it gets an explicitly-disabled batch state
// rather than relying on buildRestoreBatchState's overshoot conjunct. Grid
// control also disables continuation but allows the first increase to jump.
export function buildUnbatchedRestoreState(mode: 'disabled' | 'single_jump' = 'disabled'): RestoreBatchState {
  return {
    mode,
    maxDevices: RESTORE_BATCH_MAX_DEVICES,
    maxNeedKw: 0,
    admittedCount: 0,
    admittedNeedKw: 0,
  };
}

export function buildRestoreBatchState(params: {
  timing: RestoreTiming;
  availableHeadroom: number | null;
}): RestoreBatchState {
  const { timing, availableHeadroom } = params;
  // No headroom figure (no limit on): there is nothing to size a batch against,
  // so the pass admits one at a time.
  if (availableHeadroom === null) return buildUnbatchedRestoreState();
  const enabled = availableHeadroom > 0
    && !timing.inCooldown
    && !timing.inRestoreCooldown
    && !timing.inStartupStabilization
    && !timing.activeOvershoot;
  return {
    mode: enabled ? 'batched' : 'disabled',
    maxDevices: RESTORE_BATCH_MAX_DEVICES,
    maxNeedKw: Math.max(0, availableHeadroom * RESTORE_BATCH_HEADROOM_FRACTION),
    admittedCount: 0,
    admittedNeedKw: 0,
  };
}

export function canAttemptBatchContinuation(batchState: RestoreBatchState): boolean {
  return batchState.mode === 'batched'
    && batchState.admittedCount > 0 && batchState.admittedCount < batchState.maxDevices;
}

export function canAdmitWithinBatch(batchState: RestoreBatchState, neededKw: number): boolean {
  return batchState.admittedNeedKw + neededKw <= batchState.maxNeedKw;
}

/** Whether a restore may follow the one already admitted this cycle: the batch is open and has room for it. */
export function canJoinOpenBatch(batchState: RestoreBatchState, neededKw: number): boolean {
  return canAttemptBatchContinuation(batchState) && canAdmitWithinBatch(batchState, neededKw);
}

export function canContinueShedPostureRestoreBatch(
  batchState: RestoreBatchState,
  shedDecisions: ShedDecisions,
  deviceId: string,
  restoredOneThisCycle: boolean,
  neededKw: number,
): boolean {
  return shedDecisions.wasShedOrUnplanned(deviceId)
    && restoredOneThisCycle
    && canJoinOpenBatch(batchState, neededKw);
}

export function recordShedPostureRestoreBatchAdmission(
  batchState: RestoreBatchState,
  shedDecisions: ShedDecisions,
  deviceId: string,
  neededKw: number,
): void {
  if (batchState.mode === 'batched' && shedDecisions.wasShedOrUnplanned(deviceId)) {
    recordBatchAdmission(batchState, neededKw);
  }
}

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function recordBatchAdmission(batchState: RestoreBatchState, neededKw: number): void {
  Object.assign(batchState, {
    admittedCount: batchState.admittedCount + 1,
    admittedNeedKw: batchState.admittedNeedKw + neededKw,
  });
}
/* eslint-enable functional/immutable-data */
