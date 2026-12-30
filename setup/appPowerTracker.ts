import type Homey from 'homey';
import { hasLiveMeterForControl } from '../lib/power/lastTotalPower';
import { PowerTrackerState } from '../lib/power/tracker';
import type { PowerSampleReading } from '../lib/power/trackerTypes';
import { resolveDailyKwh } from '../lib/power/dailyKwhResolve';
import {
  createHomeTrackerPersistence,
  type HomeTrackerPersistence,
  type HomeTrackerPersistenceDeps,
} from '../lib/power/homeTrackerPersistence';
import { createTrackerStore, type TrackerStore } from '../lib/power/trackerStore';
import { readHomeOperatingMode } from '../lib/app/mainControlMode';
import { SurplusPoolReachability, type MeterlessSurplusRead } from '../lib/power/surplusPoolReachable';
import { DeviceHourlyEnergyHistory } from '../lib/power/deviceHourlyEnergy';
import { TemperatureAdjustedHourlyEnergy } from '../lib/loadForecast/temperatureAdjustedEnergy';
import type { DailyTemperatureSource } from '../lib/ports/dailyTemperature';
import type { SettingsPort } from '../lib/ports/homeyRuntime';
import { MAIN_HOME_ID } from '../lib/utils/settingsKeys';
import {
  createPowerCalibrationRepository,
  PowerCalibrationStore,
} from '../lib/device/devicePowerCalibrationStore';
import {
  createLearnedPowerPeakRepository,
  type LearnedPowerPeakRepository,
} from '../lib/device/learnedPowerPeakStore';
import { emitSettingsUiPowerUpdatedForApp } from './settingsUiAppRuntime';
import { addPerfDuration } from '../lib/utils/perfCounters';
import type { DailyBudgetUpdateStateOptions } from '../lib/dailyBudget/dailyBudgetTypes';
import type { UserdataDatabase } from '../lib/store/userdataDatabase';
import type { TimerRegistry } from '../lib/utils/timerRegistry';

const POWER_CALIBRATION_PRUNE_INITIAL_DELAY_MS = 4 * 60 * 1000;
const POWER_CALIBRATION_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The power trackers' repository on the app's userdata database: the one
 * store every home's tracker persists through.
 *
 * Built here, where the app's power tracking is wired, rather than in a file
 * that opens the database and lists every domain's repository: a domain's
 * wiring owns its own repository (`setup/appInit/planHistoryStore.ts` is the
 * pattern), and a wiring file naming two peers is the cross-peer composition
 * this layer's rules forbid. The composition root holds what comes back, and
 * closes the database it was built on.
 */
export const createTrackerStoreForApp = (database: UserdataDatabase): TrackerStore => (
  createTrackerStore(database)
);

/**
 * The per-device power calibration on the app's userdata database. Built
 * beside the tracker's repository, for the same reasons.
 */
export const createPowerCalibrationStoreForApp = (database: UserdataDatabase): PowerCalibrationStore => (
  new PowerCalibrationStore(createPowerCalibrationRepository(database))
);

/**
 * The learned measured peaks on the app's userdata database. Built beside the
 * calibration store: both are what the device layer learns from measured power.
 */
export const createLearnedPowerPeakStoreForApp = (database: UserdataDatabase): LearnedPowerPeakRepository => (
  createLearnedPowerPeakRepository(database)
);

/**
 * Dependencies for {@link AppPowerTracker}. The Main home's tracker is a
 * `lib/power` component the app owns (`getTracker`); this wrapper adds the
 * Main-only reactions to a tracker change — the daily budget, the settings
 * UI push, and the per-device calibration store — around that component.
 */
export type AppPowerTrackerDeps = {
  homey: Homey.App['homey'];
  timers: TimerRegistry;
  getTracker: () => HomeTrackerPersistence;
  readDeviceProfiles: (nowMs: number) => PowerTrackerState | undefined;
  getPowerCalibrationStore: () => PowerCalibrationStore;
  error: (...args: unknown[]) => void;
  updateDailyBudgetAndRecordCap: (options?: DailyBudgetUpdateStateOptions) => void;
}

export class AppPowerTracker {
  /**
   * The Main home's tracker: the same persistence component every meter area
   * runs, on the main home id and unbound from any one meter — the Main-meter
   * authority governs which meter its samples come from.
   */
  static createMainTracker(deps: HomeTrackerPersistenceDeps): HomeTrackerPersistence {
    return createHomeTrackerPersistence({
      deps,
      homeId: MAIN_HOME_ID,
      initialState: {},
      meterBinding: { kind: 'unbound' },
      timerKey: (suffix) => suffix,
    });
  }

  /**
   * The home's solar-surplus reachability, whose export latch the Main tracker
   * observes into. Built beside the Main tracker because the two are wired
   * together.
   */
  static createSurplusPoolReachability(
    settings: SettingsPort,
    canContributeCurtailment: () => boolean,
    meterless: Omit<MeterlessSurplusRead, 'isPriceOnly'>,
  ): SurplusPoolReachability {
    return new SurplusPoolReachability(settings, canContributeCurtailment, {
      ...meterless, isPriceOnly: () => readHomeOperatingMode(settings)?.mode === 'price_only',
    });
  }

  constructor(private readonly deps: AppPowerTrackerDeps) {}

  /**
   * The Main tracker's per-device energy by local hour, adjusted for outdoor
   * temperature: what the battery plan and Smart tasks expect managed devices to draw.
   */
  createDeviceHourlyEnergy(
    getTimeZone: () => string, temperatures: DailyTemperatureSource,
  ): TemperatureAdjustedHourlyEnergy {
    return new TemperatureAdjustedHourlyEnergy(
      new DeviceHourlyEnergyHistory(this.deps.getTracker(), getTimeZone), temperatures,
    );
  }

  readDailyKwh(dateKey: string, timeZone: string): ReturnType<typeof resolveDailyKwh> {
    return resolveDailyKwh(this.deps.getTracker().getState(), dateKey, timeZone);
  }

  hasLiveMeterForControl(): boolean {
    const tracker = this.deps.getTracker();
    return hasLiveMeterForControl(tracker.getState(), tracker.hasRestoredMeterReading(), Date.now());
  }

  hasRestoredMeterReading = (): boolean => this.deps.getTracker().hasRestoredMeterReading();

  /** Whether the Main tracker's stored usage history has been read. */
  isHistoryRead = (): boolean => this.deps.getTracker().isHistoryRead();

  /**
   * Prune the calibration store on the tracker's cadence so it never grows
   * unbounded across device lifecycles.
   */
  prunePowerCalibration(): void {
    this.deps.getPowerCalibrationStore().prune(Date.now());
  }

  startPowerTrackerPruning(): void {
    this.deps.getTracker().startPruning();
    this.deps.timers.clear('powerCalibrationPruneInterval');
    this.deps.timers.registerTimeout('powerCalibrationPruneInitial', setTimeout(() => {
      this.deps.timers.clear('powerCalibrationPruneInitial');
      this.deps.timers.registerInterval('powerCalibrationPruneInterval', setInterval(
        () => this.prunePowerCalibration(),
        POWER_CALIBRATION_PRUNE_INTERVAL_MS,
      ));
      this.prunePowerCalibration();
    }, POWER_CALIBRATION_PRUNE_INITIAL_DELAY_MS));
  }

  /** Teardown: flush a pending tracker persist and stop the tracker's timers. */
  stopPowerTracker(): void {
    this.deps.getTracker().stopAndFlush();
  }

  samplePriceOnlyDevices = (nowMs: number): void => {
    const next = this.deps.readDeviceProfiles(nowMs);
    if (next) this.deps.getTracker().saveDeviceProfiles(next);
  };

  savePowerTracker(nextState: PowerTrackerState, reading: PowerSampleReading): void {
    const tracker = this.deps.getTracker();
    const stateStart = Date.now();
    const previous = tracker.getState();
    tracker.adoptAdmittedSample(nextState, reading);
    addPerfDuration('power_sample_state_ms', Date.now() - stateStart);

    // The cap recorder rewrites the tracker it was just handed; the persist
    // for this sample — the forced hour-rollover write included — carries the
    // recorded cap, so it is committed after the recorder, against the state
    // before the sample.
    const budgetStart = Date.now();
    this.deps.updateDailyBudgetAndRecordCap({ nowMs: nextState.lastTimestamp ?? Date.now() });
    addPerfDuration('power_sample_budget_ms', Date.now() - budgetStart);
    tracker.commit(previous);

    const uiStart = Date.now();
    emitSettingsUiPowerUpdatedForApp(
      this.deps.homey,
      this.deps.getTracker().getState(),
      (message, error) => this.deps.error(message, error),
    );
    addPerfDuration('power_sample_ui_ms', Date.now() - uiStart);
  }

  replacePowerTrackerForUi(nextState: PowerTrackerState): void {
    const tracker = this.deps.getTracker();
    tracker.adopt(nextState);
    // The cap recorder rewrites the tracker it was just handed; the persisted
    // reset is the state after it ran, not before.
    this.deps.updateDailyBudgetAndRecordCap({
      nowMs: nextState.lastTimestamp ?? Date.now(),
      forcePlanRebuild: true,
      persistReason: 'manual',
    });
    emitSettingsUiPowerUpdatedForApp(
      this.deps.homey,
      tracker.getState(),
      (message, error) => this.deps.error(message, error),
    );
    if (!tracker.replace(tracker.getState())) {
      throw new Error('the power tracker reset could not be persisted');
    }
  }
}
