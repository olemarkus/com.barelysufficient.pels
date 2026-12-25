import type {
  CapacityScalarSettings,
  MainFuse,
  PowerLimitCeiling,
  PowerLimitSettings,
} from '../../packages/contracts/src/capacitySettings';
import type { PlanningCeilingSchedule } from '../ports/planningCeilingSchedule';
import { resolveCurrentMonthCapacityPeak, type CapacityMonthPeak } from './capacityPeak';
import type { CapacitySettingsStore } from './capacitySettingsStore';
import {
  configuredPlanningPowerCeilingOver,
  planningCeilingSchedule,
  resolveHeldPowerLimits,
  resolveScheduledPowerLimits,
  type HeldPowerLimitSettings,
  type ScheduledPowerLimits,
} from './heldCapacityLimit';
import type { MeterMonthlyPeak } from './meterMonthlyPeak';
import type { NorwayCapacityChoice } from './norwayCapacityChoice';
import type { PowerTrackerState } from './trackerTypes';

/**
 * Which resolution of a home's capacity scalars a reader wants: as configured,
 * with an accepted Norwegian monthly capacity choice kept as a dated window
 * (`planning`), or with that choice applied to the cap now (`live`).
 */
export type CapacityScalarPurpose = 'configuration' | 'planning' | 'live';

/**
 * One home's capacity state as its consumers read it. Main and each meter area
 * answer the same questions; every read is live, so a settings install or a
 * completed quarter is in the next call. Members are plain functions and may be
 * handed on detached.
 */
export type HomeCapacity = {
  scalars: (purpose?: CapacityScalarPurpose) => CapacityScalarSettings;
  /** The limits live control holds now (`heldCapacityLimit.ts`). */
  heldLimits: () => HeldPowerLimitSettings;
  /** This month's capacity peak: the home's tracker against its meter's own peak. */
  monthPeak: (nowMs?: number) => CapacityMonthPeak;
  /** Main fuse protection; a meter area has none and answers off. */
  mainFuse: () => MainFuse;
  /**
   * The owner's Simulation setting, for presentation and the owner-level
   * switches. Not the effective execution fence, which also folds in a home's
   * readiness gates and stays with the home's runtime.
   */
  isSimulationOn: () => boolean;
  tracker: () => PowerTrackerState;
};

/**
 * Main's capacity state, its dated limits, and the one write its settings
 * reload makes. Only Main plans ahead against its limits (smart tasks, daily
 * budget, weather advice, battery horizon), so the dated reads are Main's.
 */
export type MainHomeCapacity = HomeCapacity & {
  /** Install a resolved settings read; the next read of every member sees it. */
  install: (scalars: CapacityScalarSettings) => void;
  /**
   * The limits as a schedule from `nowMs`: the selected tariff calendar, the
   * Norwegian monthly choice as a dated window, or the held month peak until
   * the month ends (`resolveScheduledPowerLimits`).
   */
  scheduledLimits: (nowMs: number) => ScheduledPowerLimits;
  /** The planning ceiling over the schedule from `nowMs` (`planningCeilingSchedule`). */
  planningCeilingSchedule: (nowMs: number) => PlanningCeilingSchedule;
  /** The configured ceiling over an interval, without a held month peak (`configuredPlanningPowerCeilingOver`). */
  configuredPlanningCeilingOver: (nowMs: number, startMs: number, endMs: number) => PowerLimitCeiling | null;
};

/**
 * The Main home's capacity state, held here from boot. Until the first settings
 * read installs, it answers the boot defaults: Simulation on, so nothing
 * actuates before the owner's settings are known.
 */
export class MainCapacity implements MainHomeCapacity {
  private settings: PowerLimitSettings = {
    limitKw: 10, marginKw: 0.2, periodMinutes: 60, capacityEnabled: true, gridImportLimitKw: null,
    gridImportCeiling: { kind: 'off' },
  };

  private dryRun = true;

  /** Main's `capacity_follow_month_peak`, as the store last resolved it. */
  private followMonthPeak = false;

  constructor(
    private readonly store: Pick<CapacitySettingsStore, 'tariffSchedule' | 'mainFuse'>,
    private readonly norwayCapacityChoice: Pick<NorwayCapacityChoice, 'applyTo' | 'forPlanning'>,
    private readonly readTracker: () => PowerTrackerState,
    private readonly readMeterPeak: () => MeterMonthlyPeak | null,
    private readonly readTimeZone: () => string,
  ) {}

  readonly install = (scalars: CapacityScalarSettings): void => {
    const { dryRun, followMonthPeak, ...settings } = scalars;
    this.settings = settings;
    this.dryRun = dryRun;
    this.followMonthPeak = followMonthPeak;
  };

  readonly scalars = (purpose: CapacityScalarPurpose = 'configuration'): CapacityScalarSettings => {
    const scalars = { ...this.settings, dryRun: this.dryRun, followMonthPeak: this.followMonthPeak };
    if (purpose === 'live') return this.norwayCapacityChoice.applyTo(scalars, Date.now());
    return purpose === 'planning' ? this.norwayCapacityChoice.forPlanning(scalars, Date.now()) : scalars;
  };

  readonly heldLimits = (): HeldPowerLimitSettings => resolveHeldPowerLimits(
    this.scalars('live'), this.monthPeak(), this.store.tariffSchedule(this.scalars()),
  );

  readonly monthPeak = (nowMs = Date.now()): CapacityMonthPeak => resolveCurrentMonthCapacityPeak(
    this.readTracker(), this.readMeterPeak(), this.readTimeZone(), nowMs,
  );

  readonly scheduledLimits = (nowMs: number): ScheduledPowerLimits => resolveScheduledPowerLimits(
    this.scalars('planning'), this.monthPeak, this.readTimeZone(), nowMs, this.store.tariffSchedule(this.scalars()),
  );

  readonly planningCeilingSchedule = (nowMs: number): PlanningCeilingSchedule => (
    planningCeilingSchedule(this.scheduledLimits(nowMs))
  );

  readonly configuredPlanningCeilingOver = (
    nowMs: number, startMs: number, endMs: number,
  ): PowerLimitCeiling | null => configuredPlanningPowerCeilingOver(this.scheduledLimits(nowMs), startMs, endMs);

  readonly mainFuse = (): MainFuse => this.store.mainFuse();

  readonly isSimulationOn = (): boolean => this.dryRun;

  readonly tracker = (): PowerTrackerState => this.readTracker();
}

const NO_MAIN_FUSE: MainFuse = { kind: 'off' };

/**
 * A meter area's capacity state over the area's own scalars (held by its
 * runtime), its own tracker and its own meter's month peak. An area has no
 * Norwegian monthly choice, no tariff calendar and no main fuse, so every
 * purpose reads the same scalars and the fuse is off.
 */
export const createMeterAreaCapacity = (
  readScalars: () => CapacityScalarSettings,
  readTracker: () => PowerTrackerState,
  readMeterPeak: () => MeterMonthlyPeak | null,
  readTimeZone: () => string,
): HomeCapacity => {
  const monthPeak = (nowMs = Date.now()): CapacityMonthPeak => resolveCurrentMonthCapacityPeak(
    readTracker(), readMeterPeak(), readTimeZone(), nowMs,
  );
  return {
    scalars: () => readScalars(),
    heldLimits: () => resolveHeldPowerLimits(readScalars(), monthPeak()),
    monthPeak,
    mainFuse: () => NO_MAIN_FUSE,
    isSimulationOn: () => readScalars().dryRun,
    tracker: readTracker,
  };
};
