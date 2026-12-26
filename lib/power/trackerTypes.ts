import type {
  PowerTrackerMeterIdentity,
  PowerTrackerState as SharedPowerTrackerState,
} from '../../packages/contracts/src/powerTrackerTypes';

import type { MeterImportCounter } from '../ports/homeMeterReadings';

export type { PowerTrackerMeterIdentity };

/** Longest interval for which one held whole-home sample remains accounting evidence. */
export const MAX_POWER_SAMPLE_GAP_MS = 48 * 60 * 60 * 1000;

/** Maximum completed sustainable-heating windows in a persisted device profile. */
export const SUSTAINABLE_HEATING_POWER_SAMPLE_LIMIT = 8;

export type CapacityQuarter = {
  startMs: number;
  energyKWh: number;
  trackedMs: number;
  /** Part of the energy is a reading held while the meter was silent, so the quarter cannot set the month's peak. */
  spansSilentGap?: true;
};

export type CapacityMonthlyPeak = {
  monthKey: string;
  peakKw: number;
};

/**
 * The home's measured load at one sample, and which loads it sums: every
 * device whose reading is a live figure of its draw, and none at all while a
 * battery or a producing PV inverter may be covering a load's move and holding
 * the grid reading still (`resolveManagedLoadDraw`, `sampleIngest.ts`).
 * Unclamped by the whole-home total, so a meter frozen at 1.1 kW cannot hide a
 * 3 kW heater.
 */
export type ManagedLoadDraw = {
  /** W; `0` when no load is measured. */
  totalW: number;
  /**
   * A key over the summed loads' ids, equal exactly when the set is: two draws
   * are comparable only over the same loads, so a device joining the sum (the
   * snapshot loading after a restart, say) is not read as load moving.
   */
  loadKey: number;
};

/** See `PowerTrackerState.heldReading` and `lib/power/heldReading.ts`. */
export type HeldReading = {
  /** The watts held: the latch's `lastPowerW`. */
  powerW: number;
  /** When the reading took this value. */
  sinceMs: number;
  /** The sample this hold describes: the latch's `lastTimestamp` when it was written. */
  atMs: number;
  /**
   * The measured load the reading is held against. It follows the load
   * through the settle window after the reading took its value, while the
   * meter is one seen to hold values of its own accord, and whenever the
   * loads summed change.
   */
  baseline: ManagedLoadDraw;
  /**
   * The first of the unbroken run of samples, up to `atMs`, whose load sat far
   * enough from the baseline that the reading should have followed; `null`
   * while the latest did not. Once the run has lasted long enough to freeze
   * the reading it no longer ends: the hold carries until the watts change.
   */
  contradictedAtMs: number | null;
  /**
   * When one of this meter's holds last ended clean after lasting as long as
   * it takes to freeze a reading, or `null` if none has: a meter seen holding
   * a value that long, and moving on, reports only on change, and for a day
   * its holds are not judged.
   */
  longHoldEndedAtMs: number | null;
  /**
   * When the value this one replaced was first taken, or `null` when the hold
   * began from no value: the first sample, a reset of sampling, or a row stored
   * before this was kept. A meter's later report reaches PELS only after its
   * earlier one did, so this value was measured after that time
   * (`resolveReadingMeasuredAfterMs`).
   */
  replacedSinceMs: number | null;
};

/** The import counter the tracker last accepted, and what it has booked since (`lib/power/importCounter.ts`). */
export type ImportCounterAnchor = MeterImportCounter & {
  /** Import kWh the tracker has booked since `observedAtMs`. */
  readonly bookedSinceKWh: number;
  /**
   * Whether the counter's steps last agreed with the import the tracker booked
   * over them. A counter read for the first time, and one whose steps went
   * backwards or disagreed, is not: a gap is never filled from it.
   */
  readonly verified: boolean;
  /** The counter's steps not yet compared with the bookings, kWh. */
  readonly pendingStepKWh: number;
  /** The import booked over those steps, kWh. */
  readonly pendingBookedKWh: number;
};

/** A held device reading can be exempt only while this authority is active. */
export type TaskExemptPowerWindow = {
  startsAtMs: number;
  endsAtMs: number;
  powerW: number;
  uncontrolled: boolean;
};

/** The contract's tracker state, plus the runtime's own freshness and capacity state. */
export type PowerTrackerState = SharedPowerTrackerState & {
  /**
   * The whole-home reading as it has held since it last changed, and whether
   * the home's measured load has since said it should have moved. What makes a
   * reading that stopped changing a suspect or dead meter rather than a quiet
   * home is `lib/power/heldReading.ts`'s rule. Written with `lastTimestamp` on
   * every sample and cleared with it on a freshness reset.
   */
  heldReading?: HeldReading;
  /**
   * The whole-home meter's import counter as last accepted, and the import
   * booked since (`lib/power/importCounter.ts`). Absent while no sample has
   * carried a counter: a Flow-reported home, or a meter without one.
   */
  importCounter?: ImportCounterAnchor;
  /** Runtime evidence only. A restart cannot resume task exemption from old watts. */
  lastTaskExemptPowerWindows?: readonly TaskExemptPowerWindow[];
  capacityQuarter?: CapacityQuarter;
  capacityMonthlyPeak?: CapacityMonthlyPeak;
};

/**
 * A stretch of constant gross production (W) that a production reading vouches
 * for. Structural twin of the observer's `GenerationSegment`
 * (`lib/observer/generationFreshness.ts`), which produces it: `lib/power` and
 * `lib/observer` may not import each other (`no-power-to-peer-except-objectives`,
 * `no-observer-to-peer`), so the shape is declared on both sides and the wiring
 * layer passes one into the other.
 */
export type GenerationSegment = {
  readonly startMs: number;
  readonly endMs: number;
  readonly watts: number;
};

export type RecordPowerSampleParams = {
  state: PowerTrackerState;
  currentPowerW: number;
  /**
   * Authoritative whole-home actual consumption (W) = net grid import + gross
   * generation. Feeds ONLY the managed/unmanaged split (controlled/uncontrolled
   * bound + residual); the total energy bucket and the capacity guard stay on
   * `currentPowerW` (net import). Defaults to `currentPowerW` when omitted, so
   * callers without a generation signal keep the prior net-only behaviour.
   */
  grossConsumptionW?: number;
  /**
   * Gross PV generation (W) co-sampled with `currentPowerW`. Producer-resolved:
   * finite and >= 0, absence = no generation signal for this sample (no fresh
   * reading, transient SDK failure). Feeds ONLY the `lastGenerationW` latch —
   * the live "producing now" reading; kWh accrue from `generationSegments`.
   */
  generationW?: number;
  /**
   * Gross production the readings observed, up to this sample. Generation kWh
   * accrue from these stretches, clipped to the sample interval, never from one
   * reading held across it: net can arrive sparsely (a Flow card), and a held
   * reading then mints production that never happened. Empty for a home that
   * reads no production.
   */
  generationSegments: readonly GenerationSegment[];
  controlledPowerW?: number;
  /** Total measured budget-exempt draw, regardless of control authority. */
  exemptPowerW?: number;
  /** Background portion of exemptPowerW. Legacy callers omit it for managed-only exemption. */
  uncontrolledExemptPowerW?: number;
  taskExemptPowerWindows?: readonly TaskExemptPowerWindow[];
  currentDevicePowerWById?: Record<string, number>;
  /** The evidence a held reading is checked against (`lib/power/heldReading.ts`). */
  managedDraw: ManagedLoadDraw;
  /**
   * The meter's import counter read beside `currentPowerW`. Absent when the
   * sample came with none (a Flow-reported sample, a meter without the
   * counter, a failed read): the counter last accepted then stands.
   */
  importCounter?: MeterImportCounter;
  nowMs?: number;
  hourBudgetKWh?: number;
  hourBudgetKWhAt?: (hourStartMs: number) => number;
  /** IANA timezone used to assign completed quarters to their local billing month. */
  timeZone: string;
  rebuildPlanFromCache: () => Promise<void>;
  saveState: (state: PowerTrackerState, reading: PowerSampleReading) => void;
};

/**
 * One resolved sample, without the state it is booked onto or the time it is
 * booked at: what the tracker needs to book the sample again
 * (`lib/power/backdatedRun.ts`).
 */
export type PowerSampleReading = Omit<
  RecordPowerSampleParams, 'state' | 'nowMs' | 'rebuildPlanFromCache' | 'saveState'
>;

/** A sample with the state and the time it is booked onto: the input of the pure accrual. */
export type PowerSampleBooking = PowerSampleReading & { state: PowerTrackerState; nowMs: number };
