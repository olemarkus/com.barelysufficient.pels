import type { MeterImportCounter } from '../ports/homeMeterReadings';
import { CLOCK_STEP_MIN_MS } from './clockStep';
import { bookPowerSample } from './tracker';
import type { PowerSampleBooking, PowerSampleReading, PowerTrackerState } from './trackerTypes';

/**
 * The samples of a run whose clock is behind the history it restored.
 *
 * A Homey can start on a clock that is weeks behind. PELS then samples at times
 * before the last sample it stored, which no right clock can do. Booked as they
 * come, those samples put today's energy into an old day, and can replace this
 * month's peak with one from another month.
 *
 * Control runs on them as usual. The history is what waits: the run keeps the
 * restored state aside, nothing is written to the store, and once the clock is
 * corrected the samples are booked again onto that state, at the times they
 * were really taken. The time before the first of them is an ordinary restart
 * gap. A process that ends before the correction leaves the stored history as
 * it was, and the next run books the gap.
 */

/**
 * How long the history may wait. A stored sample can also be ahead of a clock
 * that is right, if an earlier run's clock was fast, and then no correction
 * comes; past this the clock is taken as it is.
 */
export const BACKDATED_RUN_MAX_MS = 2 * 60 * 60 * 1000;

/**
 * Samples kept, so a meter reporting every second costs neither memory nor a
 * long rebooking. A full list drops every second sample: the ones left are each
 * held until the next, over twice the time.
 */
export const BACKDATED_RUN_MAX_SAMPLES = 120;

/**
 * `takenAtMs` is on the process's monotonic clock, which no correction moves;
 * `stampMs` is the uncorrected wall time.
 */
type TakenSample = { readonly takenAtMs: number; readonly stampMs: number; readonly reading: PowerSampleReading };

/** Whether a sample stamped `stampMs` can only come from a clock behind the one that stamped `restored`. */
export const isBehindRestored = (restored: PowerTrackerState, stampMs: number): boolean => (
  restored.lastTimestamp !== undefined && restored.lastTimestamp - stampMs >= CLOCK_STEP_MIN_MS
);

/**
 * A time the sample carries, on the corrected clock. One later than the sample
 * was not stamped by the uncorrected clock: it dates from before the restart.
 */
const corrected = (atMs: number, sample: TakenSample, stepMs: number): number => (
  atMs <= sample.stampMs ? atMs + stepMs : atMs
);

/** The sample as booked onto `state` at `nowMs`, the corrected time it was taken. */
const correctedBooking = (sample: TakenSample, state: PowerTrackerState, nowMs: number): PowerSampleBooking => {
  const { reading } = sample;
  const stepMs = nowMs - sample.stampMs;
  const counter: MeterImportCounter | undefined = reading.importCounter;
  return {
    ...reading,
    state,
    nowMs,
    generationSegments: reading.generationSegments.map((segment) => ({
      ...segment,
      startMs: corrected(segment.startMs, sample, stepMs),
      endMs: corrected(segment.endMs, sample, stepMs),
    })),
    ...(counter === undefined ? {} : {
      importCounter: { ...counter, observedAtMs: corrected(counter.observedAtMs, sample, stepMs) },
    }),
  };
};

export class BackdatedRun {
  private samples: readonly TakenSample[] = [];

  private readonly startedAtMs = performance.now();

  constructor(private readonly restored: PowerTrackerState) {}

  /** The history the run restored, as the store still holds it. */
  get history(): PowerTrackerState { return this.restored; }

  /** Keep one sample. The same sample handed over again replaces the first. */
  take(stampMs: number, wallOffsetMs: number, reading: PowerSampleReading): void {
    const kept = this.samples.filter((sample) => sample.stampMs !== stampMs);
    const room = kept.length < BACKDATED_RUN_MAX_SAMPLES ? kept : kept.filter((_, index) => index % 2 === 0);
    this.samples = [...room, { takenAtMs: stampMs - wallOffsetMs, stampMs, reading }];
  }

  /** Whether wall time still has to be corrected before it can be past the restored history. */
  isBehind(nowMs: number): boolean { return isBehindRestored(this.restored, nowMs); }

  isExpired(): boolean { return performance.now() - this.startedAtMs >= BACKDATED_RUN_MAX_MS; }

  /** The restored history with every sample of the run booked at the time it was really taken. */
  rebook(wallOffsetMs: number): PowerTrackerState {
    let state = this.restored;
    for (const sample of this.samples) {
      state = bookPowerSample(correctedBooking(sample, state, Math.round(sample.takenAtMs + wallOffsetMs)));
    }
    return state;
  }
}
