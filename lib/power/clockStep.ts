import type { PowerTrackerState } from './trackerTypes';

/**
 * A correction of the system clock while PELS is running.
 *
 * A Homey can start with a clock that is weeks behind and have it corrected
 * minutes later. A whole-home sample admitted before the correction carries the
 * old clock's time, so its age by the new clock is the size of the correction:
 * a live meter reads as silent for weeks, and the fail-closed pass turns the
 * home off. The process's monotonic clock does not step, so the offset between
 * the two clocks at admission, compared with the offset now, is the correction.
 */

/**
 * The smallest change in offset treated as a correction: far above the jitter
 * between two clock reads, far below the meter-silence timeout.
 */
export const CLOCK_STEP_MIN_MS = 30 * 1000;

/** When a sample was admitted: its stamp, and how far wall time then ran ahead of the monotonic clock. */
export type SampleAdmission = { readonly stampMs: number; readonly wallOffsetMs: number };

export const readWallOffsetMs = (nowMs: number): number => nowMs - performance.now();

/**
 * The tracker with its latched sample moved onto the corrected clock, so the
 * sample keeps its true age. The held reading moves with it, because it
 * describes the same sample. The quarter in progress and the import counter's
 * anchor are dropped: both tie energy to times on the old clock, and both
 * start again from the next sample.
 */
export function withClockStep(state: PowerTrackerState, stampMs: number, stepMs: number): PowerTrackerState {
  const { importCounter: _staleAnchor, ...rest } = state;
  const held = state.heldReading;
  const moved = (atMs: number | null): number | null => (atMs === null ? null : atMs + stepMs);
  return {
    ...rest,
    lastTimestamp: stampMs + stepMs,
    capacityQuarter: undefined,
    ...(held === undefined ? {} : {
      heldReading: {
        ...held,
        sinceMs: held.sinceMs + stepMs,
        atMs: held.atMs + stepMs,
        contradictedAtMs: moved(held.contradictedAtMs),
        longHoldEndedAtMs: moved(held.longHoldEndedAtMs),
        replacedSinceMs: moved(held.replacedSinceMs),
      },
    }),
  };
}
