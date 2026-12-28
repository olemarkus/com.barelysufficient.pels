import {
  UNAVAILABLE_USER_OBJECTIVES,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import { createInMemoryUserObjectives } from '../helpers/inMemoryUserObjectives';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import type { DeviceTransport } from '../../lib/device/deviceTransport';
import { partialDouble } from '../helpers/partialDouble';
import { noChargerCarReads } from '../helpers/chargerCarReadsDouble';
import { ModePriorityCatalog } from '../../packages/shared-domain/src/settings/modePriorities';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { pelsHostDouble } from '../helpers/pelsHostDouble';
import { observedDeviceReadsDouble } from '../helpers/observedDeviceReadsDouble';
import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import {
  buildSettingsUiBootstrap,
  getSettingsUiDeferredObjectiveSettingsPayload,
  getSettingsUiDeviceDiagnosticsPayload,
  getSettingsUiDeviceLogPayload,
  getSettingsUiDevicesPayload,
  getSettingsUiPlanPayload,
  getSettingsUiPowerPayload,
  getSettingsUiPricesPayload,
  getSettingsUiWeatherAdvisorReadout,
  logSettingsUiMessage,
  applySettingsUiDailyBudgetModel,
  previewSettingsUiDailyBudgetModel,
  refreshSettingsUiDevices,
  refreshSettingsUiGridTariff,
  refreshSettingsUiPrices,
  resetSettingsUiPowerStats,
  NO_PRICE_SOURCE_PAYLOADS,
} from '../../setup/settingsUiApi';
import { settingsUiCoreRoutes } from '../../setup/api/settingsUiCoreRoutes';
import { refreshSettingsUiFlowConflicts } from '../../setup/settingsUiFlowConflictApi';
import { SETTINGS_UI_BOOTSTRAP_KEYS } from '../../lib/utils/settingsUiBootstrapKeys';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import { fixtureDeviceReason } from '../utils/deviceReasonTestUtils';
import { SettingsUiDeviceReads } from '../../lib/device/settingsUiDeviceReads';
import { buildSettingsOverviewReadModel } from '../../lib/plan/settingsOverviewReadModel';
import { buildPlanDevice, buildPlanMeta } from '../utils/planTestUtils';
import { executionStateFixture } from '../utils/deviceStatusFixture';
import { overviewReadModelWiring } from '../utils/settingsOverviewFixture';
import { captureLogger } from '../utils/loggerCapture';
import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { noPlanServiceObservedReads } from '../helpers/observedDeviceReadsDouble';
import type { CapacityMonthPeak } from '../../lib/power/capacityPeak';

/** Replace the fixture app's Main tracker state, as the cap recorder's rewrite does. */
const adoptMainTracker = (app: unknown, state: Record<string, unknown>): void => {
  (app as { mainTracker: { adopt: (value: Record<string, unknown>) => void } }).mainTracker.adopt(state);
};

describe('settingsUiApi', () => {
  const overviewFixture = (
    device: Parameters<typeof executionStateFixture>[0],
    meta = buildPlanMeta(),
  ) => buildSettingsOverviewReadModel({ generatedAtMs: 123456789, meta, devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] }, {
    ...overviewReadModelWiring(),
    nowMs: 123456789,
    dryRun: false,
    getDeviceExecutionState: () => executionStateFixture(device),
    observed: noPlanServiceObservedReads,
    getDeviceControlAdapter: () => undefined,
    getUnusedBuiltInControl: () => 'none' as const,
    isTargetPowerControlRefused: () => false,
    isLastResortAvailable: () => false,
    getHomeBatteryCard: () => ({ kind: 'none' } as const),
  });
  const defaultPlanSnapshot = overviewFixture(buildPlanDevice({ id: 'dev-1', name: 'Heater' }));

  const createHomey = (
    options: {
      capacityDryRun?: boolean;
      capacitySettings?: { limitKw: number; marginKw: number; periodMinutes: 15 | 60 };
      cloudHomeyId?: string;
      latestPlanSnapshot?: Record<string, unknown> | null;
      /** The main home's published status; `null` for a home that has published none this run. */
      planStatus?: Record<string, unknown> | null;
      settings?: Record<string, unknown>;
      userGoals?: Record<string, StoredObjectiveEntry>;
      latestDevicesOverride?: Record<string, unknown>[];
      uiPickerDevices?: Record<string, unknown>[];
      observedStateById?: Record<string, Record<string, unknown>>;
      zoneTree?: Record<string, { id: string; name: string; parent: string | null }>;
    } = {},
  ) => {
    const store = new Map<string, unknown>([
      ['power_tracker_state', { buckets: { '2026-03-03T00:00:00.000Z': 1.2 } }],
      ['price_area', 'NO1'],
      ...Object.entries(options.settings ?? {}),
    ]);

    const log = vi.fn();
    const error = vi.fn();
    // These entries pin the ui_devices wire carriage of the cluster fields the
    // base snapshot type omits: `evChargingState` (EV-observed move),
    // `currentTemperature` (temperature-observed move), `stateOfCharge`
    // (SoC-observed move), `measuredPowerKw` (measured-power-observed move), and —
    // off the descriptor — `steppedLoadProfile` / `targetPowerConfig`
    // (stepped-descriptor move) plus `reportedStepId` (reported-step-observed move).
    // The settings-UI `isEvObserved` / `hasObservedTemperature` /
    // `hasObservedStateOfCharge` / `hasObservedMeasuredPower` / `isSteppedLoadSnapshot`
    // narrowing (and `supportsPowerDevice`) works only
    // if the served objects physically carry these — a producer rebuild that drops
    // any of them must fail here.
    //
    // `stateOfCharge` is the one that is carried RESOLVED rather than verbatim:
    // it is fed in as the transport's bag and must come out as the level alone.
    let latestDevices: Record<string, unknown>[] = options.latestDevicesOverride ?? [
      { id: 'dev-1', name: 'Heater', deviceType: 'temperature', currentTemperature: 18.5, measuredPowerKw: 1.2 },
      {
        id: 'ev-1',
        name: 'Charger',
        deviceClass: 'evcharger',
        evChargingState: 'plugged_in_charging',
        stateOfCharge: stateOfChargeFixture({ percent: 80 }),
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 4140 },
          ],
        },
        reportedStepId: 'low',
      },
    ];
    // Latched by default (production `recordPowerSample` stamps `lastPowerW`
    // and `lastTimestamp` together): the harness home is a MEASURED home, so
    // the classified status read serves the published status as live. Tests
    // for the gated read clear the latch explicitly.
    const planStatuses = createPlanStatusRegistry();
    if (options.planStatus !== null) {
      planStatuses.publish(MAIN_HOME_ID, (options.planStatus ?? { lastPowerUpdate: 123, priceLevel: 'cheap' }) as never);
    }
    let powerTracker: Record<string, unknown> = {
      lastPowerW: 5200,
      lastTimestamp: 123,
      buckets: { '2026-03-03T00:00:00.000Z': 1.2 },
    };
    const refreshTargetDevicesSnapshot = vi.fn().mockImplementation(async () => {
      latestDevices = [{ id: 'dev-2', name: 'Pump' }];
    });
    const refreshFlowConflictsForUi = vi.fn().mockResolvedValue({
      state: 'resolved',
      flowFacts: { writes: new Map(), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} },
    });
    const refreshSpotPrices = vi.fn().mockResolvedValue(undefined);
    const refreshGridTariffData = vi.fn().mockResolvedValue(undefined);
    const updateDailyBudgetAndRecordCap = vi.fn();
    const persistPowerTrackerState = vi.fn();
    const replacePowerTrackerForUi = vi.fn().mockImplementation((nextState: Record<string, unknown>) => {
      powerTracker = nextState;
      updateDailyBudgetAndRecordCap({
        nowMs: Date.now(),
        forcePlanRebuild: true,
        persistReason: 'manual',
      });
      persistPowerTrackerState();
    });
    const getDailyBudgetUiPayload = vi.fn().mockReturnValue({
      kind: 'budget', payload: { days: {}, todayKey: '2026-03-03' },
    });
    const previewDailyBudgetModel = vi.fn().mockImplementation((settings: Record<string, unknown>) => ({
      active: { kind: 'budget', payload: { days: {}, todayKey: '2026-03-03' } },
      candidate: { days: {}, todayKey: '2026-03-03', tomorrowKey: '2026-03-04' },
      settings,
    }));
    const applyDailyBudgetModel = vi.fn().mockReturnValue({
      kind: 'budget', payload: { days: {}, todayKey: '2026-03-03' },
    });
    const getDeviceDiagnosticsUiPayload = vi.fn().mockReturnValue({
      generatedAt: 123456,
      windowDays: 21,
      diagnosticsByDeviceId: {
        'dev-1': {
          currentPenaltyLevel: 2,
          windows: {
            '1d': {
              unmetDemandMs: 1,
              blockedByHeadroomMs: 1,
              blockedByCooldownBackoffMs: 0,
              targetDeficitMs: 1,
              shedCount: 0,
              restoreCount: 0,
              failedActivationCount: 0,
              stableActivationCount: 0,
              penaltyBumpCount: 0,
              maxPenaltyLevelSeen: 2,
              avgShedToRestoreMs: null,
              avgRestoreToSetbackMs: null,
              minRestoreToSetbackMs: null,
              maxRestoreToSetbackMs: null,
            },
            '7d': {
              unmetDemandMs: 1,
              blockedByHeadroomMs: 1,
              blockedByCooldownBackoffMs: 0,
              targetDeficitMs: 1,
              shedCount: 0,
              restoreCount: 0,
              failedActivationCount: 0,
              stableActivationCount: 0,
              penaltyBumpCount: 0,
              maxPenaltyLevelSeen: 2,
              avgShedToRestoreMs: null,
              avgRestoreToSetbackMs: null,
              minRestoreToSetbackMs: null,
              maxRestoreToSetbackMs: null,
            },
            '21d': {
              unmetDemandMs: 1,
              blockedByHeadroomMs: 1,
              blockedByCooldownBackoffMs: 0,
              targetDeficitMs: 1,
              shedCount: 0,
              restoreCount: 0,
              failedActivationCount: 0,
              stableActivationCount: 0,
              penaltyBumpCount: 0,
              maxPenaltyLevelSeen: 2,
              avgShedToRestoreMs: null,
              avgRestoreToSetbackMs: null,
              minRestoreToSetbackMs: null,
              maxRestoreToSetbackMs: null,
            },
          },
        },
      },
    });
    const getDeviceLogUiPayload = vi.fn().mockReturnValue({
      version: 2,
      entries: [
        {
          id: 'session-1:1',
          deviceId: 'dev-1',
          deviceName: 'Heater',
          recordingStartedAtMs: 1699999999000,
          atMs: 1700000000000,
          powerMsg: 'on → off',
          stateMsg: 'Limited',
          usageMsg: 'Measured: 0.00 kW',
          statusMsg: 'Limiting to stay within budget',
          stateKind: 'held',
          stateTone: 'held',
        },
      ],
      retentionDays: 7,
      maxEntriesPerDevice: 100,
      maxEntries: 1000,
      persistence: 'stored',
    });
    const settingsUiDeviceReads = new SettingsUiDeviceReads();
    settingsUiDeviceReads.connect({
      readChargerPhasePresets: () => ({ state: 'resolved', presets: {} }),
      readCarAssociationCandidates: () => ({ state: 'resolved', cars: [] }),
      getUiPickerDevices: () => [],
    });
    const capacitySettings = options.capacitySettings ?? { limitKw: 12, marginKw: 0.5, periodMinutes: 60 as const };
    const userObjectives = createInMemoryUserObjectives();
    for (const [deviceId, entry] of Object.entries(options.userGoals ?? {})) userObjectives.seed(deviceId, entry);
    const app = pelsHostDouble({
      readUserObjectiveStore: () => userObjectives,
      readContinuousBatteryPlan: () => ({ status: 'disabled' as const, config: DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG }),
      readBatteryEfficiencyMeasurement: () => ({ status: 'measuring' as const, cycles: 1, cyclesNeeded: 3 }),
      getModePrioritiesForUi: createFixturePriorityQuery(),
      // The price caches live in the userdata store, which the app serves;
      // they are not settings keys.
      getCombinedPricesForUi: () => ({ prices: [{ startsAt: '2026-03-03T00:00:00.000Z', total: 10 }] }),
      getCapacityScalars: () => ({
        ...capacitySettings, dryRun: options.capacityDryRun ?? false, followMonthPeak: false,
      }),
      readHardCapConfiguration: () => ({
        state: 'resolved' as const,
        configured: store.has('capacity_limit_kw'),
      }),
      planStatuses,
      // The Main home's battery control owner: every battery drivable and
      // none taken over unless a test says otherwise; like the real owner it
      // answers `not_battery` for any other device.
      batteryControl: {
        readControlCapability: (deviceId: string) => (deviceId.startsWith('batt') ? 'drivable' : 'not_battery'),
        wasTakenOver: () => false,
        readReportedOwnMode: () => undefined,
        usesHomeyApiKey: () => false,
      },
      log,
      error,
      refreshTargetDevicesSnapshot,
      refreshFlowConflictsForUi,
      priceCoordinator: {
        refreshSpotPrices,
        refreshGridTariffData,
        // The price caches live in the userdata store, which the coordinator
        // serves; they are not settings keys.
        getTaskPricePeriodsForUi: () => [],
        getPriceSourcePayloadsForUi: () => ({
          flowToday: { dateKey: '2026-03-03', pricesByHour: { '0': 1 }, updatedAt: '2026-03-03T00:00:00.000Z' },
          flowTomorrow: { dateKey: '2026-03-04', pricesByHour: { '0': 2 }, updatedAt: '2026-03-03T12:00:00.000Z' },
          homeyCurrency: 'NOK',
          homeyToday: { dateKey: '2026-03-03', pricesByHour: { '0': 1 }, updatedAt: '2026-03-03T00:00:00.000Z' },
          homeyTomorrow: { dateKey: '2026-03-04', pricesByHour: { '0': 2 }, updatedAt: '2026-03-03T12:00:00.000Z' },
          powerhourCurrency: null,
          powerhourToday: null,
          powerhourTomorrow: null,
        }),
        getHomeyPriceFormulaUiStatus: () => ({ kind: 'unknown' as const }),
        getPowerhourSourceUiStatus: () => ({ kind: 'unknown' as const }),
      },
      replacePowerTrackerForUi,
      getDailyBudgetUiPayload,
      previewDailyBudgetModel,
      applyDailyBudgetModel,
      getDeviceDiagnosticsUiPayload,
      getDeviceLogUiPayload,
      settingsUiDeviceReads,
      get latestTargetSnapshot() {
        return latestDevices;
      },
      deviceManager: partialDouble<DeviceTransport>({
        readDevicePowerSetup: () => undefined,
        ...noChargerCarReads, hasInventoryAnswer: () => true, homeyHasNoDevices: () => false, readInverterControlOptions: () => [],
        getZoneTree: () => options.zoneTree ?? null,
      }),
      controlContests: { contestedControl: () => undefined },
      steppedCommandStore: { isLevelUnconfirmed: () => false },
      getSettingsUiManagedDevices: () => latestDevices,
      getUiPickerDevices: () => options.uiPickerDevices ?? [],
      // The payload refresh reads the whole observed record through its own
      // accessor, separate from the general `getObservedState` the control paths
      // use — same backing store, different question.
      observer: observedDeviceReadsDouble((deviceId) => (
        options.observedStateById?.[deviceId] as ProjectedObservedDeviceState | undefined
      )),
      mainTracker: {
        getState: () => powerTracker,
        adopt: (value: Record<string, unknown>) => { powerTracker = value; },
        resetFreshness: vi.fn(() => true),
        hydrate: vi.fn(),
      },
      getLatestPlanSnapshotForUi: () => (
        Object.prototype.hasOwnProperty.call(options, 'latestPlanSnapshot')
          ? options.latestPlanSnapshot ?? null
          : defaultPlanSnapshot
      ),
    });
    return {
      settings: {
        get: (key: string) => store.get(key),
        getKeys: () => [...store.keys()],
      },
      cloud: {
        getHomeyId: vi.fn().mockResolvedValue(options.cloudHomeyId ?? 'unlisted-homey-id'),
      },
      app,
      log,
      error,
      refreshTargetDevicesSnapshot,
      refreshFlowConflictsForUi,
      refreshSpotPrices,
      refreshGridTariffData,
      replacePowerTrackerForUi,
      updateDailyBudgetAndRecordCap,
      persistPowerTrackerState,
      getDailyBudgetUiPayload,
      previewDailyBudgetModel,
      applyDailyBudgetModel,
      getDeviceDiagnosticsUiPayload,
      getDeviceLogUiPayload,
    };
  };

  it('builds bootstrap payload from current settings and daily budget data', async () => {
    const homey = createHomey();

    const result = await buildSettingsUiBootstrap({ homey: homey as never });

    expect(Object.keys(result.settings)).toEqual([...SETTINGS_UI_BOOTSTRAP_KEYS]);
    // These keys are no longer part of the bootstrap settings union; assert they
    // are absent by reading them through an index view.
    expect((result.settings as Record<string, unknown>).target_devices_snapshot).toBeUndefined();
    expect((result.settings as Record<string, unknown>).combined_prices).toBeUndefined();
    expect(result.dailyBudget).toEqual({ kind: 'budget', payload: { days: {}, todayKey: '2026-03-03' } });
    expect((result as unknown as Record<string, unknown>).devices).toBeUndefined();
    expect(result.plan).toEqual(defaultPlanSnapshot);
    expect(result.power).toEqual({
      tracker: { lastPowerW: 5200, lastTimestamp: 123, buckets: { '2026-03-03T00:00:00.000Z': 1.2 } },
      readings: { state: 'received', lastPowerUpdateMs: 123 },
      status: { state: 'live', status: { lastPowerUpdate: 123, priceLevel: 'cheap' } },
      // The fixture app has recorded no completed quarter this month.
      phaseLoad: { state: 'none' },
      phasePeaks: [],
      hardCapShortfalls: [],
      capacityPeak: { state: 'no_completed_quarter' },
      norwayMonthlyCapacity: { state: 'hidden' },
      powerHistoryRecovery: { state: 'idle' },
      norwayMonthlyCapacityChoice: { state: 'normal' },
      norwayMonthlyCapacityOutcome: { state: 'idle' },
      capacityScalars: {
        state: 'resolved',
        scalars: { limitKw: 12, marginKw: 0.5, periodMinutes: 60, dryRun: false, followMonthPeak: false },
      },
      capacityTariff: { kind: 'none' },
      hardCapConfiguration: { state: 'resolved', configured: false },
      // No solarpanel-class device in the fixture candidates.
      hasManagedSolarDevice: false,
    });
    expect(result.prices.combinedPrices).toEqual({ prices: [{ startsAt: '2026-03-03T00:00:00.000Z', total: 10 }] });
    expect(result.prices.homeyCurrency).toBe('NOK');
  });

  it('resolves never-written inverter settings at the owner, refusing a missing or malformed existing value', async () => {
    const key = 'inverter_curtailment_devices';
    const absent = await buildSettingsUiBootstrap({ homey: createHomey() as never });
    expect(absent.settings.inverter_curtailment_devices).toEqual({});
    for (const value of [null, { pv: 'yes' }]) {
      const invalid = await buildSettingsUiBootstrap({ homey: createHomey({ settings: { [key]: value } }) as never });
      expect(invalid.settings.inverter_curtailment_devices).toBeNull();
    }
    const valid = await buildSettingsUiBootstrap({
      homey: createHomey({ settings: { [key]: { pv: true, invisible: false } } }) as never,
    });
    expect(valid.settings.inverter_curtailment_devices).toEqual({ pv: true, invisible: false });
  });

  it('bootstraps authoritative battery maps, several enabled included, and refuses malformed settings', async () => {
    const key = 'continuous_battery_plan';
    const absent = await buildSettingsUiBootstrap({ homey: createHomey() as never });
    expect(absent.settings.continuous_battery_plan).toEqual({});
    const config = { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, enabled: true, priceUnit: 'EUR' };
    for (const value of [null, { battery: { enabled: true } }]) {
      const invalid = await buildSettingsUiBootstrap({ homey: createHomey({ settings: { [key]: value } }) as never });
      expect(invalid.settings.continuous_battery_plan).toBeNull();
    }
    const valid = await buildSettingsUiBootstrap({
      homey: createHomey({ settings: { [key]: { battery: config, invisible: { ...config, enabled: false } } } }) as never,
    });
    expect(valid.settings.continuous_battery_plan).toEqual({ battery: config, invisible: { ...config, enabled: false } });
    const several = await buildSettingsUiBootstrap({
      homey: createHomey({ settings: { [key]: { first: config, second: config } } }) as never,
    });
    expect(several.settings.continuous_battery_plan).toEqual({ first: config, second: config });
  });

  it('carries Main inverter controls on ui_devices without adding solar devices to the managed list', () => {
    const homey = createHomey();
    Object.assign(homey.app, {
      deviceManager: partialDouble<DeviceTransport>({
        readDevicePowerSetup: () => undefined,
        ...noChargerCarReads, hasInventoryAnswer: () => true, homeyHasNoDevices: () => false,
        getZoneTree: () => null,
        readInverterControlOptions: () => [
          { id: 'pv-main', name: 'Roof', usesHomeyApiKey: true, setupNeed: 'homey_api_key' },
          { id: 'pv-area', name: 'Garage', usesHomeyApiKey: false, setupNeed: 'none' },
        ],
      }),
      homeMembership: {
        filterDevicesForHome: (devices: { id: string }[]) => devices.filter((device) => device.id === 'pv-main'),
        getHomeIdForDevice: () => MAIN_HOME_ID, isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => false, isDeviceZoneUnknown: () => false,
      },
    });
    expect(getSettingsUiDevicesPayload({ homey: homey as never }).inverterDevices)
      .toEqual([{ id: 'pv-main', name: 'Roof', usesHomeyApiKey: true, setupNeed: 'homey_api_key' }]);
  });

  it('carries the appliance owner read on ui_devices only once the owner runs', () => {
    const homey = createHomey();
    expect(getSettingsUiDevicesPayload({ homey: homey as never }).appliances).toBeUndefined();
    const appliance = {
      id: 'dw', name: 'Dishwasher', canPause: true, need: 'none' as const,
      status: { kind: 'armed' as const, readyByMs: 2, start: { kind: 'planned' as const, atMs: 1 } },
    };
    const readAppliancesForUi = vi.fn(() => [appliance]);
    Object.assign(homey.app, { readAppliancesForUi });
    expect(getSettingsUiDevicesPayload({ homey: homey as never }).appliances).toEqual([appliance]);
    expect(readAppliancesForUi).toHaveBeenCalledTimes(1);
    // A scoped read never carries it.
    expect(getSettingsUiDevicesPayload({ homey: homey as never, query: { homeId: 'garage' } }).appliances)
      .toBeUndefined();
  });

  it('carries missing phase readings before a charger can be admitted for phase control', () => {
    const homey = createHomey({ latestDevicesOverride: [
      { id: 'phase-charger', name: 'Charger', isEvCharger: true },
      { id: 'other-charger', name: 'Other charger', isEvCharger: true },
    ] });
    Object.assign(homey.app.deviceManager!, {
      readMissingChargingPhaseReadings: (deviceId: string) => deviceId === 'phase-charger' ? ['phase_power'] : [],
    });

    const { devices } = getSettingsUiDevicesPayload({ homey: homey as never });
    expect(devices.find(({ id }) => id === 'phase-charger')?.missingChargingPhaseReadings).toEqual(['phase_power']);
    expect(devices.find(({ id }) => id === 'other-charger')?.missingChargingPhaseReadings).toBeUndefined();
  });

  it('serves the running Main simulation posture even when its setting is absent', () => {
    const homey = createHomey({
      capacityDryRun: false,
      capacitySettings: { limitKw: 12, marginKw: 0.4, periodMinutes: 15 },
      settings: { capacity_dry_run: undefined },
    });

    expect(getSettingsUiPowerPayload({ homey: homey as never }).capacityScalars).toEqual({
      state: 'resolved',
      scalars: { limitKw: 12, marginKw: 0.4, periodMinutes: 15, dryRun: false, followMonthPeak: false },
    });
    expect(getSettingsUiPowerPayload({ homey: homey as never }).hardCapConfiguration).toEqual({
      state: 'resolved', configured: false,
    });
  });

  it('serves the owner\'s grid import limit beside the ceiling Main fuse sets', () => {
    const homey = createHomey();
    // A 3×25 A fuse binds with Grid import limit off: the planner holds 17.25 kW.
    const gridImportCeiling = { kind: 'on', limitKw: 17.25, source: 'main_fuse' } as const;
    Object.assign(homey.app, {
      getCapacityScalars: () => ({
        capacityEnabled: false, gridImportLimitKw: null, gridImportCeiling, limitKw: 10, marginKw: 0.2,
        periodMinutes: 60, dryRun: true, followMonthPeak: false,
      }),
    });
    const { capacityScalars } = getSettingsUiPowerPayload({ homey: homey as never });
    expect(capacityScalars).toMatchObject({ state: 'resolved', scalars: { gridImportLimitKw: null, gridImportCeiling } });
  });

  it('requests tariff options only through the exact unscoped Main power query', async () => {
    const homey = createHomey();
    const readTariffOptions = vi.fn().mockResolvedValue({ kind: 'directory', companies: [] });
    homey.app.gridTariffOwner.readOptions = readTariffOptions;
    for (const query of [undefined, {}, { capacityTariffs: ['options'] }, { capacityTariffs: 'options', companyOrgNo: ['123'] },
      { homeId: 'main', capacityTariffs: 'options' }, { homeId: 'h_area1', capacityTariffs: 'options' }]) {
      const payload = await settingsUiCoreRoutes.ui_power({ homey: homey as never, query });
      expect(payload).not.toHaveProperty('capacityTariffCatalogue');
    }
    expect(readTariffOptions).not.toHaveBeenCalled();
    const directory = await settingsUiCoreRoutes.ui_power({ homey: homey as never, query: { capacityTariffs: 'options' } });
    expect(readTariffOptions).toHaveBeenLastCalledWith(undefined);
    expect(directory.capacityTariffCatalogue).toEqual({ kind: 'directory', companies: [] });
    const companyOrgNo = '556379-2729';
    readTariffOptions.mockResolvedValueOnce({ kind: 'company', companyOrgNo, tariffs: [{ tariffName: 'Synthetic', hasPeakHours: true }] });
    const company = await settingsUiCoreRoutes.ui_power({ homey: homey as never, query: { capacityTariffs: 'options', companyOrgNo } });
    expect(readTariffOptions).toHaveBeenLastCalledWith(companyOrgNo);
    expect(company.capacityTariffCatalogue).toEqual({ kind: 'company', companyOrgNo, tariffs: [{ tariffName: 'Synthetic', hasPeakHours: true }] });
  });

  it('serves authoritative Main hard-cap provenance independently of the running scalars', () => {
    const homey = createHomey({
      capacityDryRun: false,
      capacitySettings: { limitKw: 12, marginKw: 0.4, periodMinutes: 15 },
      settings: { capacity_limit_kw: 8 },
    });

    expect(getSettingsUiPowerPayload({ homey: homey as never }).hardCapConfiguration).toEqual({
      state: 'resolved', configured: true,
    });
  });

  it('projects the monthly peak without exposing internal quarter state', () => {
    const homey = createHomey();
    adoptMainTracker(homey.app, {
      lastPowerW: 5200,
      lastTimestamp: 123,
      capacityQuarter: { startMs: 0, energyKWh: 0.5, trackedMs: 900_000 },
      capacityMonthlyPeak: { monthKey: '2026-03', peakKw: 6.25 },
    });
    (homey.app as unknown as { getCurrentMonthCapacityPeak: () => CapacityMonthPeak }).getCurrentMonthCapacityPeak = (
      () => ({ state: 'recorded', peakKw: 6.25, source: 'meter' })
    );

    const payload = getSettingsUiPowerPayload({ homey: homey as never });

    expect(payload.capacityPeak).toEqual({ state: 'recorded', peakKw: 6.25, source: 'meter' });
    expect((payload.tracker as Record<string, unknown>).capacityQuarter).toBeUndefined();
    expect((payload.tracker as Record<string, unknown>).capacityMonthlyPeak).toBeUndefined();
  });

  // The read boundary classifies the published status against the same
  // predicate the plan-build gate asks of the same live tracker
  // (`hasPowerMeasurement`). A gated boot — no meter reading THIS run — must
  // not serve a status as live.
  it('answers no_measurement while the live tracker holds no measurement', () => {
    const homey = createHomey();
    // A gated boot: the live tracker restored no latch (never sampled this
    // run / corrupt restore / in-place meter swap cleared it).
    adoptMainTracker(homey.app, { buckets: { '2026-03-03T00:00:00.000Z': 1.2 } });

    const payload = getSettingsUiPowerPayload({ homey: homey as never });
    expect(payload.status).toEqual({ state: 'unavailable', reason: 'no_measurement' });
    // Usage HISTORY still serves — the tracker field is accounting, not a
    // liveness claim; its consumers age it themselves.
    expect(payload.tracker).toEqual({ buckets: { '2026-03-03T00:00:00.000Z': 1.2 } });
  });

  it('answers no_status_recorded when the home is measured but has published no status yet', () => {
    const homey = createHomey({ planStatus: null });
    expect(getSettingsUiPowerPayload({ homey: homey as never }).status)
      .toEqual({ state: 'unavailable', reason: 'no_status_recorded' });
  });

  it('serves the user tasks from the user goal repository on bootstrap and reload', async () => {
    const objective = {
      enabled: true, kind: 'temperature', enforcement: 'soft',
      targetTemperatureC: 21, deadlineAtMs: Date.UTC(2026, 0, 1, 7),
    } as const;
    const homey = createHomey({ userGoals: { 'heater-1': objective } });

    const context = { homey: homey as never };
    const roster = {
      objectivesByDeviceId: { 'heater-1': objective },
      goalRevisionsByDeviceId: { 'heater-1': expect.stringMatching(/^[a-f0-9]{64}$/) },
    };
    expect((await buildSettingsUiBootstrap(context)).deferredObjectives).toEqual(roster);
    expect(getSettingsUiDeferredObjectiveSettingsPayload(context)).toEqual(roster);
  });

  it('keeps the rest of the bootstrap available while the accepted task roster is unreadable', async () => {
    const homey = createHomey({ settings: { capacity_limit_kw: 10 } });
    Object.assign(homey.app, { readUserObjectiveStore: () => UNAVAILABLE_USER_OBJECTIVES });
    const context = { homey: homey as never };
    const bootstrap = await buildSettingsUiBootstrap(context);
    expect(bootstrap).toMatchObject({
      settings: { capacity_limit_kw: 10 },
      dailyBudget: { kind: 'budget' },
      deferredObjectives: null,
    });
    expect(() => getSettingsUiDeferredObjectiveSettingsPayload(context)).toThrow('Current Smart tasks are unavailable');
  });

  it('returns refreshed devices from the app wrapper', async () => {
    const homey = createHomey();

    const result = await refreshSettingsUiDevices({ homey: homey as never });

    expect(homey.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(1);
    // `priority` is resolved over the payload's own device set — see
    // `withResolvedPriorities`.
    expect(result.devices).toEqual([{ id: 'dev-2', name: 'Pump', priority: 1, phaseFootprintRead: { source: 'none' }, batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false }]);
  });

  it('rechecks Flow conflicts and returns only the current conflict-gated control facts', async () => {
    const homey = createHomey({
      latestDevicesOverride: [{
        id: 'dev-1',
        name: 'Charger',
        flowConflict: { conflictingCapabilities: ['target_charger_current'], flowName: 'Elbillader' },
        controlAdapter: {
          activationAvailable: true,
          activationEnabled: false,
        },
      }],
    });

    const result = await refreshSettingsUiFlowConflicts({ homey: homey as never });

    expect(homey.refreshFlowConflictsForUi).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      devices: [{
        id: 'dev-1',
        flowConflict: { conflictingCapabilities: ['target_charger_current'], flowName: 'Elbillader' },
        controlAdapter: {
          activationAvailable: true,
          activationEnabled: false,
        },
      }],
      evSocReporters: [],
      ignoredPowerUsageFlows: { state: 'none' },
    });
  });

  it('does not present the previous device model when the Flow check is unavailable', async () => {
    const homey = createHomey();
    homey.refreshFlowConflictsForUi.mockResolvedValueOnce({ state: 'unavailable' });

    await expect(refreshSettingsUiFlowConflicts({ homey: homey as never }))
      .rejects.toThrow('Homey Flows could not be checked right now');
  });

  it('returns refreshed prices from the app wrapper', async () => {
    const homey = createHomey();

    const result = await refreshSettingsUiPrices({ homey: homey as never });

    expect(homey.refreshSpotPrices).toHaveBeenCalledWith(true);
    expect(result.combinedPrices).toEqual({ prices: [{ startsAt: '2026-03-03T00:00:00.000Z', total: 10 }] });
  });

  it('refreshes the grid tariff through the app wrapper and returns the prices payload', async () => {
    const homey = createHomey();

    const result = await refreshSettingsUiGridTariff({ homey: homey as never });

    expect(homey.refreshGridTariffData).toHaveBeenCalledWith(true);
    expect(result.combinedPrices).toEqual({ prices: [{ startsAt: '2026-03-03T00:00:00.000Z', total: 10 }] });
  });

  it('returns reset power state and refreshed daily budget payload', async () => {
    const homey = createHomey();

    const result = await resetSettingsUiPowerStats({ homey: homey as never });

    expect(homey.updateDailyBudgetAndRecordCap).toHaveBeenCalledWith({
      nowMs: expect.any(Number),
      forcePlanRebuild: true,
      persistReason: 'manual',
    });
    expect(homey.persistPowerTrackerState).toHaveBeenCalledTimes(1);
    expect(result.power.tracker).toEqual({
      // Reset clears STATS, not the measurement latch: `...currentState`
      // carries `lastPowerW`/`lastTimestamp` forward, so the home stays
      // measured and the classified status read stays live across a reset.
      // The payload is the WebView's projection: the exempt, daily-split,
      // budget-cap and split-average families the page never reads are absent.
      lastPowerW: 5200,
      lastTimestamp: 123,
      buckets: {},
      controlledBuckets: {},
      uncontrolledBuckets: {},
      hourlySampleCounts: {},
      dailyTotals: {},
      hourlyAverages: {},
      generationBuckets: {},
      exportBuckets: {},
      exportDailyTotals: {},
      unreliablePeriods: [],
    });
    expect(result.dailyBudget).toEqual({ kind: 'budget', payload: { days: {}, todayKey: '2026-03-03' } });
  });

  it('routes daily budget model preview and apply requests through the app', () => {
    const homey = createHomey();
    const body = {
      enabled: true,
      dailyBudgetKWh: 12,
      priceShapingEnabled: false,
      controlledUsageWeight: 0.7,
      priceShapingFlexShare: 0.4,
    };

    const preview = previewSettingsUiDailyBudgetModel({ homey: homey as never, body });
    const applied = applySettingsUiDailyBudgetModel({ homey: homey as never, body });

    expect(homey.previewDailyBudgetModel).toHaveBeenCalledWith(body);
    expect(homey.applyDailyBudgetModel).toHaveBeenCalledWith(body);
    expect(preview.candidate.tomorrowKey).toBe('2026-03-04');
    expect(applied).toMatchObject({ kind: 'budget', payload: { todayKey: '2026-03-03' } });
  });

  it('answers the named absence — and refuses budget writes — while the app is unwired', async () => {
    // The restart window: the Homey handle exists and `homey.app` is undefined.
    // Reads degrade to their named member; the two user-initiated writes fail
    // loudly rather than reporting a success they did not perform.
    const homey = { ...createHomey(), app: undefined };

    const bootstrap = await buildSettingsUiBootstrap({ homey: homey as never });
    expect(bootstrap.dailyBudget).toEqual({ kind: 'unavailable' });
    expect(bootstrap.deferredObjectives).toBeNull();
    await expect(getSettingsUiWeatherAdvisorReadout({ homey: homey as never }))
      .resolves.toEqual({ kind: 'inactive' });
    expect(() => previewSettingsUiDailyBudgetModel({ homey: homey as never, body: {} })).toThrow();
    expect(() => applySettingsUiDailyBudgetModel({ homey: homey as never, body: {} })).toThrow();
  });

  it('uses the app priority owner for newly discovered devices without saved ranks', () => {
    const homey = createHomey();
    const catalog = new ModePriorityCatalog({ Home: { 'ev-1': 100 } });
    homey.app.getModePrioritiesForUi = (deviceIds) => catalog.getOrder('Home', deviceIds, () => false);

    const payload = getSettingsUiDevicesPayload({ homey: homey as never });

    expect(payload.devices.map(({ id, priority }) => ({ id, priority }))).toEqual([
      { id: 'dev-1', priority: 2 },
      { id: 'ev-1', priority: 1 },
    ]);
  });

  it('pairs each thermostat’s governing mode target with its observed demand direction', () => {
    const homey = createHomey({
      latestDevicesOverride: [
        { id: 'heater', name: 'Heater', deviceType: 'temperature' },
        { id: 'ac', name: 'AC', deviceType: 'temperature' },
        { id: 'pump', name: 'Pump', deviceType: 'onoff' },
      ],
      observedStateById: { ac: { thermostatMode: 'cool' } },
    });
    homey.app.createModeTargetReadForUi = () => (id) => (id === 'ac' ? 23 : 19);

    const { devices } = getSettingsUiDevicesPayload({ homey: homey as never });

    expect(devices.map((device) => device.activeModeTemperature)).toEqual([
      { direction: 'heating', targetC: 19 }, { direction: 'cooling', targetC: 23 }, undefined,
    ]);
  });

  it('builds dedicated read payloads for the remaining volatile UI models', () => {
    const homey = createHomey();

    expect(getSettingsUiDevicesPayload({ homey: homey as never })).toEqual({
      devices: [
        {
          id: 'dev-1',
          name: 'Heater',
          deviceType: 'temperature',
          activeModeTemperature: { direction: 'heating' },
          currentTemperature: 18.5,
          measuredPowerKw: 1.2,
          // Ranked over this payload's own device set, strictly: with nothing
          // stored the owner breaks the tie by device id.
          priority: 1,
          // Not a home battery: the owner is never asked.
          phaseFootprintRead: { source: 'none' }, batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
        },
        {
          id: 'ev-1',
          name: 'Charger',
          priority: 2,
          deviceClass: 'evcharger',
          evChargingState: 'plugged_in_charging',
          // RESOLVED, not the bag that was fed in: `buildSettingsUiDeviceList`
          // projects to the level before serving, so the transport's `report`,
          // `capabilityId`, session pair and `source` never reach the WebView.
          // Asserted with `toEqual`, so a regression that starts forwarding the
          // whole bag again fails here rather than silently re-opening the seam.
          stateOfCharge: { level: stateOfChargeFixture({ percent: 80 }).level },
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'low', planningPowerW: 4140 },
            ],
          },
          reportedStepId: 'low',
          phaseFootprintRead: { source: 'none' }, batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
        },
      ],
      homeyHasNoDevices: false,
      // The fixture's trusted app seam reports a warm snapshot with no charger wiring.
      inverterDevices: [], continuousBatteryPlans: {}, batteryEfficiencyMeasurements: {}, schedules: { ok: false, error: 'Schedules are unavailable for this home.' },
      chargerPhasePresets: { state: 'resolved', presets: {} },
      hasManagedSolarDevice: false,
      hasExhibitedExport: false,
      // No export history and no curtailment seam wired: the surplus engine has
      // nothing to allocate, so the toggle is not offered.
      surplusPoolReachable: false,
    });
    expect(getSettingsUiPlanPayload({ homey: homey as never })).toEqual({
      plan: defaultPlanSnapshot,
    });
    expect(getSettingsUiPowerPayload({ homey: homey as never })).toEqual({
      tracker: { lastPowerW: 5200, lastTimestamp: 123, buckets: { '2026-03-03T00:00:00.000Z': 1.2 } },
      readings: { state: 'received', lastPowerUpdateMs: 123 },
      status: { state: 'live', status: { lastPowerUpdate: 123, priceLevel: 'cheap' } },
      // The fixture app has recorded no completed quarter this month.
      phaseLoad: { state: 'none' },
      phasePeaks: [],
      hardCapShortfalls: [],
      capacityPeak: { state: 'no_completed_quarter' },
      norwayMonthlyCapacity: { state: 'hidden' },
      powerHistoryRecovery: { state: 'idle' },
      norwayMonthlyCapacityChoice: { state: 'normal' },
      norwayMonthlyCapacityOutcome: { state: 'idle' },
      capacityScalars: {
        state: 'resolved',
        scalars: { limitKw: 12, marginKw: 0.5, periodMinutes: 60, dryRun: false, followMonthPeak: false },
      },
      capacityTariff: { kind: 'none' },
      hardCapConfiguration: { state: 'resolved', configured: false },
      // No solarpanel-class device in the fixture candidates.
      hasManagedSolarDevice: false,
    });
    expect(getSettingsUiPricesPayload({ homey: homey as never })).toEqual({
      combinedPrices: { prices: [{ startsAt: '2026-03-03T00:00:00.000Z', total: 10 }] },
      taskPricePeriods: [],
      priceArea: 'NO1',
      // No app on this fixture homey ⇒ the status seams are absent (boot
      // window), and each answers with its own "nothing to report yet" member.
      pvForecastSource: { kind: 'unknown' },
      homeyPriceFormula: { kind: 'unknown' },
      flowToday: { dateKey: '2026-03-03', pricesByHour: { '0': 1 }, updatedAt: '2026-03-03T00:00:00.000Z' },
      flowTomorrow: { dateKey: '2026-03-04', pricesByHour: { '0': 2 }, updatedAt: '2026-03-03T12:00:00.000Z' },
      homeyCurrency: 'NOK',
      homeyToday: { dateKey: '2026-03-03', pricesByHour: { '0': 1 }, updatedAt: '2026-03-03T00:00:00.000Z' },
      homeyTomorrow: { dateKey: '2026-03-04', pricesByHour: { '0': 2 }, updatedAt: '2026-03-03T12:00:00.000Z' },
      powerhourCurrency: null,
      powerhourToday: null,
      powerhourTomorrow: null,
      powerhourSource: { kind: 'unknown' },
      priceOptimizationSetup: { state: 'unavailable' },
      priceSetup: { state: 'unavailable' },
      priceLevelSummary: { state: 'unavailable' },
      priceTimeline: { state: 'unavailable', reason: 'no_prices' },
    });
    expect(getSettingsUiDeviceDiagnosticsPayload({ homey: homey as never })).toEqual({
      generatedAt: 123456,
      windowDays: 21,
      diagnosticsByDeviceId: expect.objectContaining({
        'dev-1': expect.objectContaining({ currentPenaltyLevel: 2 }),
      }),
    });
  });

  it('forwards native price periods without averaging them into hours', () => {
    const homey = createHomey();
    const priceTimeline = {
      state: 'ready', priceUnit: 'EUR', hasExportPrice: false,
      periods: [
        { startsAt: '2026-10-24T10:00:00Z', durationMinutes: 15, importPrice: 0.1, level: 'cheap' },
        { startsAt: '2026-10-24T10:15:00Z', durationMinutes: 15, importPrice: 0.3, level: 'expensive' },
      ],
      lines: { average: 0.2, cheapAtOrBelow: 0.1, expensiveFrom: 0.3 },
    };
    Object.assign(homey.app, { getPriceTimelineForUi: () => priceTimeline });

    expect(getSettingsUiPricesPayload({ homey: homey as never }).priceTimeline).toEqual(priceTimeline);
  });

  it('carries the price owner\'s classified setup facts without re-reading settings', () => {
    const homey = createHomey();
    const readPriceOptimizationSetup = vi.fn(() => ({
      state: 'resolved' as const,
      setup: {
        enabled: false,
        configuredDeviceIds: ['heater-disabled'],
        solarSurplusDeviceIds: ['water-heater'],
      },
    }));
    Object.assign(homey.app, { readPriceOptimizationSetup });

    expect(getSettingsUiPricesPayload({ homey: homey as never }).priceOptimizationSetup).toEqual({
      state: 'resolved',
      setup: {
        enabled: false,
        configuredDeviceIds: ['heater-disabled'],
        solarSurplusDeviceIds: ['water-heater'],
      },
    });
    expect(readPriceOptimizationSetup).toHaveBeenCalledTimes(1);
  });

  it('carries the solar tracker families through the ui_power payload whole', () => {
    // PR-5 solar visibility: the Usage-tab Solar card and the Overview
    // "Solar now" subline read these fields straight off the tracker payload.
    // The projection cuts other families to a recent window; a cut that
    // reaches the solar families or re-shapes them must fail here.
    const trackerWithSolar = {
      buckets: { '2026-03-03T00:00:00.000Z': 1.2 },
      generationBuckets: { '2026-03-03T10:00:00.000Z': 2.4 },
      exportBuckets: { '2026-03-03T10:00:00.000Z': 0.8 },
      generationDailyTotals: { '2026-02-01': 5.5 },
      exportDailyTotals: { '2026-02-01': 1.5 },
      lastGenerationW: 3200,
      lastPowerW: -1500,
      lastTimestamp: 123,
    };
    const homey = createHomey({
      settings: { power_source: 'homey_energy' },
      latestDevicesOverride: [
        { id: 'heater-1', name: 'Heater', deviceType: 'temperature' },
        { id: 'pv-1', name: 'Solar Roof', deviceClass: 'solarpanel', isBatteryOrSolar: true },
      ],
    });
    // The producer prefers the LIVE app tracker over the persisted settings
    // read — set it there, mirroring a running solar home.
    adoptMainTracker(homey.app, trackerWithSolar);
    const payload = getSettingsUiPowerPayload({ homey: homey as never });
    // The hourly solar families and the export daily totals reach the page
    // whole; the generation daily totals do not (nothing on the page reads
    // them), and the families absent from the tracker stay absent.
    const { generationDailyTotals: _unread, ...solarForUi } = trackerWithSolar;
    expect(JSON.parse(JSON.stringify(payload.tracker))).toEqual(solarForUi);
    // The home-level solar flag rides the power payload (the device list is
    // lazy-loaded, so the Usage Solar card gates on this copy of the signal).
    expect(payload.hasManagedSolarDevice).toBe(true);
  });

  it('raises the power payload solar flag on EITHER power source when a PV device exists', () => {
    // Production is read from the Homey Energy report on both sources — directly
    // on the homey_energy poll, and via the companion poll on flow — so a solar
    // home's generation buckets fill either way. The flag used to be gated on
    // the source because the flow path had no production reader at all; that is
    // no longer a configuration that exists.
    const solarDevices = [
      { id: 'heater-1', name: 'Heater', deviceType: 'temperature' },
      { id: 'pv-1', name: 'Solar Roof', deviceClass: 'solarpanel', isBatteryOrSolar: true },
    ];
    const flowHomey = createHomey({
      settings: { power_source: 'flow' },
      latestDevicesOverride: solarDevices,
    });
    expect(getSettingsUiPowerPayload({ homey: flowHomey as never }).hasManagedSolarDevice).toBe(true);
    // Unset power_source normalizes to flow (the historical read semantics).
    const unsetHomey = createHomey({ latestDevicesOverride: solarDevices });
    expect(getSettingsUiPowerPayload({ homey: unsetHomey as never }).hasManagedSolarDevice).toBe(true);
    // Still false without a PV device: the flag is device presence, not source.
    const noPvHomey = createHomey({
      settings: { power_source: 'flow' },
      latestDevicesOverride: [{ id: 'heater-1', name: 'Heater', deviceType: 'temperature' }],
    });
    expect(getSettingsUiPowerPayload({ homey: noPvHomey as never }).hasManagedSolarDevice).toBe(false);
  });

  it('hides a meter area battery from the whole-home device list and flags a taken-over battery', () => {
    const homey = createHomey({
      latestDevicesOverride: [
        { id: 'batt-main', name: 'Main Battery', deviceClass: 'battery', isBatteryOrSolar: true },
        { id: 'batt-area', name: 'Garage Battery', deviceClass: 'battery', isBatteryOrSolar: true },
      ],
    });
    Object.assign(homey.app, {
      homeMembership: {
        getHomeIdForDevice: (deviceId: string) => (deviceId === 'batt-area' ? 'garage' : MAIN_HOME_ID),
        isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => false,
        isDeviceZoneUnknown: () => false,
      },
      batteryControl: {
        readControlCapability: (deviceId: string) => (deviceId.startsWith('batt') ? 'drivable' : 'not_battery'),
        wasTakenOver: (deviceId: string) => deviceId === 'batt-main',
        readReportedOwnMode: (deviceId: string) => deviceId === 'batt-main' ? 'auto' : undefined,
        usesHomeyApiKey: () => false,
      },
    });

    const payload = getSettingsUiDevicesPayload({ homey: homey as never });
    const { devices } = payload;
    expect(Object.keys(payload.continuousBatteryPlans)).toEqual(['batt-main']);
    expect(payload.batteryEfficiencyMeasurements).toEqual({ 'batt-main': { status: 'measuring', cycles: 1, cyclesNeeded: 3 } });

    expect(devices.map((device) => device.id)).toEqual(['batt-main']);
    expect(devices[0]?.batteryMode).toBe('auto');
    expect(devices[0]).toMatchObject({ batteryTakenOver: true, batteryControl: 'drivable' });
  });

  it('says for every listed device whether PELS can drive it as a home battery', () => {
    const homey = createHomey({
      latestDevicesOverride: [
        { id: 'heater-1', name: 'Heater', deviceType: 'temperature' },
        { id: 'batt-drive', name: 'Marstek', deviceClass: 'battery', isBatteryOrSolar: true },
        { id: 'batt-watch', name: 'Sessy', deviceClass: 'battery', isBatteryOrSolar: true },
        { id: 'batt-mode', name: 'Mode-only', deviceClass: 'battery', isBatteryOrSolar: true },
      ],
    });
    Object.assign(homey.app, {
      homeMembership: {
        getHomeIdForDevice: () => MAIN_HOME_ID,
        isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => false,
        isDeviceZoneUnknown: () => false,
      },
      batteryControl: {
        readControlCapability: (deviceId: string) => (
          ({ 'batt-drive': 'drivable', 'batt-watch': 'watch_only', 'batt-mode': 'observe_only' })[deviceId] ?? 'not_battery'
        ),
        wasTakenOver: () => false,
        readReportedOwnMode: () => undefined,
        usesHomeyApiKey: () => false,
      },
    });

    const { devices } = getSettingsUiDevicesPayload({ homey: homey as never });

    expect(Object.fromEntries(devices.map((device) => [device.id, device.batteryControl]))).toEqual({
      'heater-1': 'not_battery',
      'batt-drive': 'drivable',
      'batt-watch': 'watch_only',
      'batt-mode': 'observe_only',
    });
    expect(devices.every((device) => device.batteryTakenOver === false)).toBe(true);
  });

  it('lists a Main-home battery as a managed device and hides PV from the settings-UI device list', () => {
    // A home battery (class-key 'battery') is an ordinary managed device the
    // owner sees and switches. PV (class-key 'solarpanel') rides the backend
    // snapshot (`latestTargetSnapshot`) for telemetry only and must NOT leak into
    // the user-facing device list with a no-op "Manage" toggle.
    const homey = createHomey({
      latestDevicesOverride: [
        { id: 'heater-1', name: 'Heater', deviceType: 'temperature' },
        { id: 'batt-1', name: 'Home Battery', deviceClass: 'battery', isBatteryOrSolar: true },
        { id: 'pv-1', name: 'Solar Roof', deviceClass: 'solarpanel', isBatteryOrSolar: true },
      ],
      uiPickerDevices: [
        { id: 'pump-1', name: 'Pump', deviceType: 'onoff' },
        { id: 'batt-2', name: 'Other Battery', deviceClass: 'battery', isBatteryOrSolar: true },
      ],
    });
    // Before membership is wired no battery is listed: it could be a meter
    // area's, and the owner could switch it as Main's.
    expect(getSettingsUiDevicesPayload({ homey: homey as never }).devices.map((device) => device.id))
      .toEqual(['heater-1', 'pump-1']);
    Object.assign(homey.app, {
      homeMembership: {
        getHomeIdForDevice: () => MAIN_HOME_ID,
        isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => false,
        isDeviceZoneUnknown: () => false,
      },
    });

    const { devices } = getSettingsUiDevicesPayload({ homey: homey as never });
    const ids = devices.map((device) => device.id);

    expect(ids).toContain('heater-1');
    expect(ids).toContain('pump-1');
    expect(ids).toContain('batt-1');
    expect(ids).toContain('batt-2');
    expect(ids).not.toContain('pv-1');
    // The BACKEND snapshot is untouched — the PV device is still tracked there
    // for telemetry; only this UI payload excludes it.
    const backendSnapshot = homey.app.latestTargetSnapshot as Record<string, unknown>[];
    expect(backendSnapshot.map((device) => device.id)).toEqual(['heater-1', 'batt-1', 'pv-1']);
    // Although the PV device is excluded from `devices`, its presence is still reported as
    // the home-level solar flag so the UI can gate the per-device "Use solar surplus" control.
    expect(getSettingsUiDevicesPayload({ homey: homey as never }).hasManagedSolarDevice).toBe(true);
  });

  it('carries the executor\'s contest for each device that does not keep PELS\'s settings', () => {
    const contest = { setting: 'temperature', commanded: 4.5, observed: 5, count: 5, sinceMs: 1_000, lastAtMs: 2_000 } as const;
    const homey = createHomey({
      latestDevicesOverride: [
        { id: 'mill', name: 'Gang nede ovn', deviceType: 'temperature', available: true, managed: true },
        { id: 'calm', name: 'Bad nede', deviceType: 'temperature', available: true, managed: true },
        { id: 'let-go', name: 'Kjeller', deviceType: 'temperature', available: true, managed: false },
      ],
    });
    Object.assign(homey.app, {
      controlContests: { contestedControl: (id: string) => (id === 'calm' ? undefined : contest) },
    });
    const devices = getSettingsUiDevicesPayload({ homey: homey as never }).devices;
    expect(devices.find(({ id }) => id === 'mill')?.controlContest).toEqual(contest);
    expect(devices.find(({ id }) => id === 'calm')).not.toHaveProperty('controlContest');
    // The settings UI, not the route, leaves out a device the owner let go.
    expect(devices.find(({ id }) => id === 'let-go')?.controlContest).toEqual(contest);
  });

  it('names each device\'s zone from the zone tree, and no zone the tree does not hold', () => {
    const homey = createHomey({
      latestDevicesOverride: [
        { id: 'hall', name: 'Element hall', deviceType: 'temperature', available: true, managed: true, zone: 'z-hall', zoneId: 'z-hall' },
        { id: 'new', name: 'Laddbox', deviceType: 'onoff', available: true, managed: false, zone: 'z-new', zoneId: 'z-new' },
      ],
      zoneTree: { 'z-hall': { id: 'z-hall', name: 'Hall', parent: null } },
    });
    const devices = getSettingsUiDevicesPayload({ homey: homey as never }).devices;
    expect(devices.find(({ id }) => id === 'hall')?.zoneName).toBe('Hall');
    expect(devices.find(({ id }) => id === 'new')).not.toHaveProperty('zoneName');
  });

  it('marks a stepped device whose level changes draw no level report back', () => {
    const homey = createHomey({
      latestDevicesOverride: [
        { id: 'floor', name: 'Varmekabler', deviceType: 'temperature', available: true, managed: true },
        { id: 'answered', name: 'Gang', deviceType: 'temperature', available: true, managed: true },
      ],
    });
    Object.assign(homey.app, { steppedCommandStore: { isLevelUnconfirmed: (id: string) => id === 'floor' } });
    const devices = getSettingsUiDevicesPayload({ homey: homey as never }).devices;
    expect(devices.find(({ id }) => id === 'floor')?.levelUnconfirmed).toBe(true);
    expect(devices.find(({ id }) => id === 'answered')).not.toHaveProperty('levelUnconfirmed');
  });

  it('serves the observer projection\'s observed state, not the stored snapshot\'s', () => {
    // `latestTargetSnapshot` is rebuilt only at :25/:55, so the observed half it
    // carries goes up to half an hour stale. The projection is the observer's
    // current answer, and `/ui_devices` is read continuously — so the payload
    // must reflect the projection.
    const homey = createHomey({
      latestDevicesOverride: [{
        id: 'heater-1',
        name: 'Heater',
        deviceType: 'temperature',
        capabilities: ['onoff', 'target_temperature'],
        available: true,
        measuredPowerKw: 0.4,
        binaryControl: { on: true },
      }],
      observedStateById: {
        'heater-1': {
          id: 'heater-1',
          name: 'Heater',
          available: false,
          measuredPowerKw: 2.7,
          binaryControl: { on: false },
        },
      },
    });

    // One structural assertion covers both halves: the raw-observed fields are
    // the projection's, and every descriptor field is still the stored one.
    // `binaryControl` IS refreshed here — this device is not a stepped load, so
    // nothing resolved it and the stored value is just an older observation.
    expect(getSettingsUiDevicesPayload({ homey: homey as never }).devices).toEqual([{
      id: 'heater-1',
      name: 'Heater',
      deviceType: 'temperature',
      activeModeTemperature: { direction: 'heating' },
      capabilities: ['onoff', 'target_temperature'],
      available: false,
      measuredPowerKw: 2.7,
      binaryControl: { on: false },
      priority: 1,
      phaseFootprintRead: { source: 'none' }, batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
    }]);
  });


  // The sibling of the fallback case asserted in "builds dedicated read payloads":
  // there the observer has no entry and the stored parse is projected, here it has
  // one and the LIVE read is projected. Both arms have to emit the level alone, or
  // the two paths hand the WebView different shapes for the same fact.
  // The fallback arm of the one-pass build. A device the observer has no entry for
  // keeps its stored parse — permanent for an unmanaged picker row, since the
  // projection is fed from the committed runtime snapshot and that drops
  // unmanaged devices — and its state of charge is projected to the level on that
  // path too, so the live path and the fallback cannot hand the WebView different
  // shapes for the same fact. Neither absence is a reading PELS took, so neither
  // is written as one.
  it('keeps a device the observer has no entry for on its stored parse', () => {
    const homey = createHomey({
      latestDevicesOverride: [{
        id: 'ev-1',
        name: 'Charger',
        deviceClass: 'evcharger',
        available: false,
        lastUpdated: 1_000,
        stateOfCharge: stateOfChargeFixture({ percent: 55, observedAtMs: 1_000 }),
      }],
      observedStateById: {},
    });

    const [device] = getSettingsUiDevicesPayload({ homey: homey as never }).devices;
    expect(device?.available).toBe(false);
    expect(device?.lastUpdated).toBe(1_000);
    expect((device as { stateOfCharge?: unknown }).stateOfCharge).toEqual({
      level: { kind: 'known', percent: 55, observedAtMs: 1_000, carId: null },
    });
  });

  it('serves the observed state of charge resolved to the level, not the transport bag', () => {
    const homey = createHomey({
      latestDevicesOverride: [{
        id: 'ev-1',
        name: 'Charger',
        deviceClass: 'evcharger',
        available: true,
        stateOfCharge: stateOfChargeFixture({ percent: 11, observedAtMs: 1_000 }),
      }],
      observedStateById: {
        'ev-1': {
          id: 'ev-1',
          name: 'Charger',
          available: true,
          stateOfCharge: stateOfChargeFixture({ percent: 80, observedAtMs: 2_000 }),
        },
      },
    });

    const [device] = getSettingsUiDevicesPayload({ homey: homey as never }).devices;
    // The observer's reading wins over the stored parse (80, not 11) — and it
    // arrives as the level alone. `toEqual` so a regression that forwards the bag
    // again fails here rather than quietly widening the wire.
    expect((device as { stateOfCharge?: unknown }).stateOfCharge).toEqual({
      level: { kind: 'known', percent: 80, observedAtMs: 2_000, carId: null },
    });
  });

  it('does not let the raw observation overwrite what the control decorator resolved', () => {
    // `decorateSnapshotWithDeviceControl` RESOLVES a stepped load's binary axis
    // from its selected rung, and clears `reportedStepId` for a
    // temperature-control-disabled device. Both look like observations and are
    // not — refreshing them from raw transport state would put the decorator's
    // answer back to the un-resolved one.
    const homey = createHomey({
      latestDevicesOverride: [{
        id: 'heater-1',
        name: 'Heater',
        controlModel: 'stepped_load',
        selectedStepId: 'off',
        binaryControl: { on: false },
        reportedStepId: undefined,
        measuredPowerKw: 0.1,
      }],
      observedStateById: {
        'heater-1': {
          id: 'heater-1',
          name: 'Heater',
          binaryControl: { on: true },
          reportedStepId: 'low',
          measuredPowerKw: 3.3,
        },
      },
    });

    const [device] = getSettingsUiDevicesPayload({ homey: homey as never }).devices;

    expect(device.binaryControl).toEqual({ on: false });
    expect(device.reportedStepId).toBeUndefined();
    // The raw-observed field beside them IS refreshed, so this is a targeted
    // exclusion and not the overlay failing to run. The `binaryControl`
    // exclusion is scoped to `stepped_load` — the test above covers an ordinary
    // binary device, whose on/off IS refreshed.
    expect(device).toMatchObject({ measuredPowerKw: 3.3 });
  });

  it('serves an unmanaged picker device from its cached parse', () => {
    // The projection is fed from the committed runtime snapshot, which drops
    // unmanaged devices — so a picker row has no entry and is NOT refreshed
    // here. Pinned so the absence is a known limit rather than a surprise.
    const homey = createHomey({
      latestDevicesOverride: [],
      uiPickerDevices: [{ id: 'pump-9', name: 'Pump', available: true }],
      observedStateById: {},
    });

    expect(getSettingsUiDevicesPayload({ homey: homey as never }).devices).toEqual([
      { id: 'pump-9', name: 'Pump', available: true, priority: 1, phaseFootprintRead: { source: 'none' }, batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false },
    ]);
  });

  it('keeps the stored snapshot for a device the projection has no entry for', () => {
    // Absence in the projection means "never observed yet", not "observed to be
    // nothing" — blanking the device's observed state on it would invent a
    // reading PELS never took.
    const homey = createHomey({
      latestDevicesOverride: [{
        id: 'heater-1',
        name: 'Heater',
        available: true,
        measuredPowerKw: 0.4,
        binaryControl: { on: true },
      }],
      observedStateById: {},
    });

    expect(getSettingsUiDevicesPayload({ homey: homey as never }).devices).toEqual([{
      id: 'heater-1',
      name: 'Heater',
      available: true,
      measuredPowerKw: 0.4,
      binaryControl: { on: true },
      priority: 1,
      phaseFootprintRead: { source: 'none' }, batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
    }]);
  });

  it('reports hasManagedSolarDevice=false when the home has only a battery and no PV', () => {
    // A home battery is observe-only but is NOT solar — surplus self-consumption requires
    // generation, so a battery alone must not unlock the solar surplus control.
    const homey = createHomey({
      latestDevicesOverride: [
        { id: 'heater-1', name: 'Heater', deviceType: 'temperature' },
        { id: 'batt-1', name: 'Home Battery', deviceClass: 'battery', isBatteryOrSolar: true },
      ],
    });
    expect(getSettingsUiDevicesPayload({ homey: homey as never }).hasManagedSolarDevice).toBe(false);
  });

  it('unlocks the surplus toggle for a meter-only PV home via hasExhibitedExport', () => {
    // Meter-only PV: a string inverter reports export through Homey Energy but no
    // `solarpanel` device exists, so `hasManagedSolarDevice` is false. The stable
    // accumulated export-kWh signal broadens the "Use solar surplus" toggle gate
    // to it — the surplus-absorb engine already works off whole-home net export.
    const homey = createHomey({
      settings: { power_source: 'homey_energy' },
      latestDevicesOverride: [{ id: 'heater-1', name: 'Heater', deviceType: 'temperature' }],
    });
    adoptMainTracker(homey.app, {
      exportDailyTotals: { '2026-02-01': 4.5 },
    });
    const payload = getSettingsUiDevicesPayload({ homey: homey as never });
    expect(payload.hasManagedSolarDevice).toBe(false);
    expect(payload.hasExhibitedExport).toBe(true);
  });

  it('keeps hasExhibitedExport false below the material floor, on either power source', () => {
    // A sub-kWh export blip stays under the material floor on both sources —
    // the floor is what prevents toggle flicker, and it is the ONLY thing
    // holding the flag down.
    const tinyHomey = createHomey({
      settings: { power_source: 'homey_energy' },
      latestDevicesOverride: [{ id: 'heater-1', name: 'Heater', deviceType: 'temperature' }],
    });
    adoptMainTracker(tinyHomey.app, {
      exportBuckets: { '2026-03-03T10:00:00.000Z': 0.2 },
    });
    expect(getSettingsUiDevicesPayload({ homey: tinyHomey as never }).hasExhibitedExport).toBe(false);

    const tinyFlowHomey = createHomey({
      settings: { power_source: 'flow' },
      latestDevicesOverride: [{ id: 'heater-1', name: 'Heater', deviceType: 'temperature' }],
    });
    adoptMainTracker(tinyFlowHomey.app, {
      exportBuckets: { '2026-03-03T10:00:00.000Z': 0.2 },
    });
    expect(getSettingsUiDevicesPayload({ homey: tinyFlowHomey as never }).hasExhibitedExport).toBe(false);
  });

  it('reports hasExhibitedExport on the flow source too — export is source-blind', () => {
    // The flow card accepts signed watts, so a flow home's export families fill
    // on exactly the same evidence as a Homey Energy one. The flag must read the
    // accrued export, never the source name.
    const flowHomey = createHomey({
      settings: { power_source: 'flow' },
      latestDevicesOverride: [{ id: 'heater-1', name: 'Heater', deviceType: 'temperature' }],
    });
    adoptMainTracker(flowHomey.app, {
      exportDailyTotals: { '2026-02-01': 9.9 },
    });
    expect(getSettingsUiDevicesPayload({ homey: flowHomey as never }).hasExhibitedExport).toBe(true);
  });

  it('returns an empty diagnostics payload while the app is not wired', () => {
    const homey = createHomey();
    homey.app = undefined as never;

    expect(getSettingsUiDeviceDiagnosticsPayload({ homey: homey as never })).toEqual({
      generatedAt: expect.any(Number),
      windowDays: 21,
      diagnosticsByDeviceId: {},
    });
  });

  it('serves recorded device-log entries from the app', () => {
    const homey = createHomey();

    expect(getSettingsUiDeviceLogPayload({ homey: homey as never })).toEqual({
      version: 2,
      entries: [
        expect.objectContaining({
          deviceId: 'dev-1',
          stateMsg: 'Limited',
          statusMsg: 'Limiting to stay within budget',
        }),
      ],
      retentionDays: 7,
      maxEntriesPerDevice: 100,
      maxEntries: 1000,
      persistence: 'stored',
    });
  });

  it('reports device-log history as unavailable while the app is not wired', () => {
    const homey = createHomey();
    homey.app = undefined as never;

    expect(() => getSettingsUiDeviceLogPayload({ homey: homey as never }))
      .toThrow('Device activity history is not ready');
  });

  it('rethrows device-log API failures so the api wrapper can log them', () => {
    const homey = createHomey();
    homey.getDeviceLogUiPayload.mockImplementation(() => {
      throw new Error('device log not ready');
    });

    expect(() => getSettingsUiDeviceLogPayload({ homey: homey as never })).toThrow('device log not ready');
  });

  it('rethrows diagnostics API failures so the api wrapper can log them', () => {
    // Previously this helper swallowed the throw and returned an empty
    // payload, which silently stripped diagnostics from the device-detail
    // page. Logging + recovery now belongs to the `api.ts` wrapper so the
    // failure reaches the app log and the client sees the real error.
    const homey = createHomey();
    homey.getDeviceDiagnosticsUiPayload.mockImplementation(() => {
      throw new Error('diagnostics not ready');
    });

    expect(() => getSettingsUiDeviceDiagnosticsPayload({ homey: homey as never })).toThrow('diagnostics not ready');
  });

  it('serves the live production overview snapshot through pull and bootstrap reads', async () => {
    const device = buildPlanDevice({ id: 'dev-2', name: 'Pump' });
    const plan = overviewFixture(device);
    const homey = createHomey({ latestPlanSnapshot: plan });

    expect(plan?.devices?.[0]).toHaveProperty('status');
    expect(plan?.devices?.[0]).not.toHaveProperty('reason');
    await expect(buildSettingsUiBootstrap({ homey: homey as never })).resolves.toMatchObject({ plan });
    expect(getSettingsUiPlanPayload({ homey: homey as never })).toEqual({ plan });
  });

  it('returns enriched live plan payloads for redesign consumers', () => {
    const enrichedPlan = overviewFixture(buildPlanDevice({
      id: 'dev-2', name: 'Pump', currentState: 'on', plannedState: 'shed',
      reason: fixtureDeviceReason('shed due to capacity')!,
    }), buildPlanMeta({ totalKw: 6.2, softLimitKw: 5, headroomKw: -1.2,
      hardCapLimitKw: 7, hardCapHeadroomKw: 0.8, dailyBudgetHourKWh: 1.9 }));
    const homey = createHomey({ latestPlanSnapshot: enrichedPlan });

    expect(getSettingsUiPlanPayload({ homey: homey as never })).toEqual({ plan: enrichedPlan });
  });

  it.each([null, undefined])('returns no plan while the app plan port is unavailable (%s)', async (app) => {
    const homey = createHomey();
    homey.app = app as never;

    await expect(buildSettingsUiBootstrap({ homey: homey as never })).resolves.toMatchObject({ plan: null });
    expect(getSettingsUiPlanPayload({ homey: homey as never })).toEqual({ plan: null });
  });

  it('ignores stale legacy persisted plan snapshots when no in-memory plan is available', async () => {
    const stalePersistedPlanKey = ['device', 'plan', 'snapshot'].join('_');
    const homey = createHomey({
      latestPlanSnapshot: null,
      settings: {
        [stalePersistedPlanKey]: {
          devices: [{ id: 'legacy-dev', name: 'Legacy Heater', priority: 1, reason: fixtureDeviceReason('keep')! }],
        },
      },
    });

    await expect(buildSettingsUiBootstrap({ homey: homey as never })).resolves.toMatchObject({
      plan: null,
    });
    expect(getSettingsUiPlanPayload({ homey: homey as never })).toEqual({ plan: null });
  });

  it('throws a PELS_APP_NOT_READY-prefixed error when refresh or reset hits the boot window', async () => {
    const homey = createHomey();
    // The price coordinator is built at its own boot step, after the app exists.
    delete (homey.app as Partial<typeof homey.app>).priceCoordinator;

    // Before it exists the coordinator's answers read nothing stored, nothing asked.
    expect(getSettingsUiPricesPayload({ homey: homey as never })).toMatchObject({
      taskPricePeriods: [],
      ...NO_PRICE_SOURCE_PAYLOADS,
      homeyPriceFormula: { kind: 'unknown' },
      powerhourSource: { kind: 'unknown' },
    });
    await expect(refreshSettingsUiPrices({ homey: homey as never })).rejects.toThrow(
      /^PELS_APP_NOT_READY: Refresh prices unavailable/,
    );
    await expect(refreshSettingsUiGridTariff({ homey: homey as never })).rejects.toThrow(
      /^PELS_APP_NOT_READY: Refresh grid tariff unavailable/,
    );

    // The app itself is not wired yet.
    homey.app = undefined as never;
    await expect(refreshSettingsUiDevices({ homey: homey as never })).rejects.toThrow(
      /^PELS_APP_NOT_READY: Refresh devices unavailable/,
    );
    await expect(refreshSettingsUiFlowConflicts({ homey: homey as never })).rejects.toThrow(
      /^PELS_APP_NOT_READY: Refresh Flow conflicts unavailable/,
    );
    await expect(resetSettingsUiPowerStats({ homey: homey as never })).rejects.toThrow(
      /^PELS_APP_NOT_READY: Reset power stats unavailable/,
    );
  });

  it('logs UI entries as structured events at their own level', () => {
    const homey = createHomey();
    const capture = captureLogger('info', []);

    logSettingsUiMessage({
      homey: homey as never,
      body: { level: 'warn', message: 'Something odd', context: 'boot', timestamp: Date.now() },
    });
    logSettingsUiMessage({
      homey: homey as never,
      body: { level: 'error', message: 'Boom', detail: 'Stack', timestamp: Date.now() },
    });

    expect(capture.findEvents('settings_ui_log')).toEqual([
      expect.objectContaining({ module: 'settings-ui', level: 40, message: 'Something odd', context: 'boot' }),
      expect.objectContaining({ module: 'settings-ui', level: 50, message: 'Boom', detail: 'Stack' }),
    ]);
    capture.restore();
  });

  it('keeps a failed call\'s page facts on the log line and drops malformed ones', () => {
    const homey = createHomey();
    const capture = captureLogger('info', []);
    const failure = {
      method: 'GET',
      uri: '/ui_power',
      attempts: 1,
      elapsedMs: 40,
      lastAttemptMs: 40,
      failedAt: 1_700_000_000_000,
      pageAgeMs: 600_000,
      visibility: 'visible',
      sinceVisibleMs: 1_200,
      online: true,
      sinceApiSuccessMs: 30_000,
    };

    logSettingsUiMessage({
      homey: homey as never,
      body: { level: 'error', message: 'Failed', failure, timestamp: Date.now() },
    });
    logSettingsUiMessage({
      homey: homey as never,
      body: { level: 'error', message: 'Malformed', failure: { ...failure, elapsedMs: 'soon' }, timestamp: Date.now() },
    });

    const [kept, dropped] = capture.findEvents('settings_ui_log');
    expect(kept).toMatchObject({ message: 'Failed', failure });
    expect(dropped).toMatchObject({ message: 'Malformed' });
    expect(dropped).not.toHaveProperty('failure');
    capture.restore();
  });
});
