import type { SmartTaskAppContext } from '../../setup/appInit/runtimeUserObjectives';
import { createInMemoryUserObjectives, type InMemoryUserObjectives } from './inMemoryUserObjectives';
import { readHomeOperatingMode } from '../../lib/app/mainControlMode';
import { NO_CHARGING_PHASE_OWNER } from '../../lib/ports/chargingPhases';
import { PhaseFootprintLearner } from '../../lib/phaseFootprint/phaseFootprintLearner';
import { createChargingFlowWritesStore } from '../../lib/flowApi/acceptedFlowConflictStore';
import { BatteryManagedSettings } from '../../lib/battery/batteryControlSettings';
import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { withSmartTaskTemperatureIntent } from '../../lib/objectives/deferredObjectives/smartTaskQuickTargetValues';
import { SurplusPoolReachability } from '../../lib/power/surplusPoolReachable';
import { deviceControlSettingsFixture } from './deviceControlSettingsFixture';
import { createDeviceReads, type DeviceReadStore } from '../../lib/device/deviceReads';
import { joinObservedDeviceDescriptors } from '../../lib/device/deviceReadSources';
import { DeviceConfigurationStore, createDeviceConfiguration } from '../../lib/device/deviceConfiguration';
import { SettingsUiDeviceReads } from '../../lib/device/settingsUiDeviceReads';
import { projectObservedState } from '../../lib/device/observedStateProjection';
import { readRuntimeDevices } from '../../lib/planInput/runtimeDeviceRead';
import { ObservedTemperatureModeUpdates } from '../../lib/home/observedTemperatureModeUpdates';
import { createTrackerStore } from '../../lib/power/trackerStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { createLastControlledRepository, createLastControlledStore } from '../../lib/plan/lastControlledStore';
import { NO_PRICE_SOURCE_PAYLOADS } from '../../setup/settingsUiApi';
import type { LearnedPeaksByDeviceId } from '../../lib/device/devicePowerPeak';
import { steppedStoresForTest } from './steppedStores';
import { createInertPlanRebuildThrottle } from './powerRebuildScheduler';
import { vi } from 'vitest';
import {
  requireInitializedAppContext,
  type AppContext,
  type InitializedAppContext,
} from '../../lib/app/appContext';
import type { FlowBackedCapabilityReportOutcome } from '../../lib/device/flowBackedCapabilityReport';
import type { FlowBackedDeviceState } from '../../lib/device/flowBackedDeviceState';
import { partialDouble } from './partialDouble';
import type { BuiltInControlFlowConflicts } from '../../lib/device/builtInControlFlowConflicts';
import { createDeviceControlHelpersForTest } from './deviceControlHelpers';
import { GenerationPollSource } from '../../lib/power/sources/generationPoll';
import { HomeyEnergyPollSource } from '../../lib/power/sources/homeyEnergyPoll';
import { AppSnapshotHelpers } from '../../setup/appSnapshotHelpers';
import { normalizePowerSource } from '../../lib/power/powerSource';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { ShutdownLatch } from '../../lib/utils/shutdownLatch';
import { MeterSilenceMonitor } from '../../lib/power/meterSilence';
import { createCombinedPricesReader } from '../../lib/price/combinedPricesReader';
import { createPriceDataStore } from '../../lib/price/priceDataStore';
import { createPriceCacheStore } from '../../lib/price/priceCacheStore';
import type { PowerTrackerState } from '../../lib/power/tracker';
import type { DailyBudgetUiRead } from '../../lib/dailyBudget/dailyBudgetTypes';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import { SnapshotWarmupGate } from '../../lib/plan/snapshotWarmupGate';
import type { PriceOptimizationSettings } from '../../lib/price/priceOptimizer';
import type { PriceOptimizationConfig } from '../../packages/contracts/src/priceOptimizationSettings';
import type { PriceCoordinator } from '../../lib/price/priceCoordinator';
import { observedDeviceReadsDouble } from './observedDeviceReadsDouble';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import type { FlowCard, FlowHomeyLike } from '../../lib/utils/types';
import type { SettingsUiPlanSnapshot } from '../../packages/contracts/src/settingsUi/plan';
import { createEmptyPowerCalibrationSnapshot } from '../../lib/device/devicePowerCalibration';
import {
  PowerCalibrationStore,
  createPowerCalibrationRepository,
} from '../../lib/device/devicePowerCalibrationStore';
import { PriceLevel } from '../../lib/price/priceLevels';
import type { HeadroomForDeviceDecision } from '../../lib/plan/planHeadroomDevice';
import { createHomeModeCatalog } from '../../lib/home/homeModeCatalog';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import {
  CAPACITY_PRIORITIES,
  MODE_ALIASES,
  MODE_DEVICE_TARGETS,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import type { HomeModeCatalog, HomeModeCatalogSnapshot } from '../../lib/home/homeModeCatalog';
import type { HomeModePriorityDevices } from '../../lib/home/homeModeCatalogTypes';
import { buildMainHomeScope } from '../../setup/homeRuntime/homeScope';
import { buildTaskEvaluationSource } from '../../setup/appInit/taskEvaluationSource';
import { bindTemporaryTemperatureRead } from '../../setup/appInit/temperatureSetpointsSeam';
import { resolveMainMeterRead } from '../../lib/home/homeMeters';
import { testLogger } from '../utils/testLogger';
import { meterSilenceLimitReads } from './meterSilenceLimitReads';

const homeModeCatalogByContext = new WeakMap<AppContext, HomeModeCatalog>();

type MockHomey = FlowHomeyLike & {
  settings: FlowHomeyLike['settings'] & {
    on: (event: string, listener: (...args: unknown[]) => void) => void;
    off: (event: string, listener: (...args: unknown[]) => void) => void;
  };
  clock: {
    getTimezone: () => string;
  };
};

type AppContextMockOptions = Omit<Partial<SmartTaskAppContext>, 'priceOptimizationSettings'> & {
  latestTargetSnapshot?: TransportDeviceSnapshot[];
  priceOptimizationEnabled?: boolean;
  /** Entries as tests write them; the fields the shared reader resolves default as it would. */
  priceOptimizationSettings?: Record<string, PriceOptimizationSettings & Partial<PriceOptimizationConfig>>;
  modeCatalog?: Partial<HomeModeCatalogSnapshot>;
};

type MutableAppContextMock = SmartTaskAppContext & HomeModePriorityDevices & {
  latestTargetSnapshot: TransportDeviceSnapshot[];
  /** The user goals `readUserObjectiveStore` answers with, for seeding and reading Smart tasks. */
  userGoals: InMemoryUserObjectives;
};

export function configureHomeModeCatalog(
  context: AppContext,
  configuration: Partial<HomeModeCatalogSnapshot>,
): void {
  const { settings } = context.homey;
  if (configuration.operatingMode !== undefined) settings.set(OPERATING_MODE_SETTING, configuration.operatingMode);
  if (configuration.aliases !== undefined) settings.set(MODE_ALIASES, configuration.aliases);
  if (configuration.priorities !== undefined) settings.set(CAPACITY_PRIORITIES, configuration.priorities);
  if (configuration.targets !== undefined) settings.set(MODE_DEVICE_TARGETS, configuration.targets);
  getHomeModeCatalogForTest(context).reload();
}

export function getHomeModeCatalogForTest(context: AppContext): HomeModeCatalog {
  const catalog = homeModeCatalogByContext.get(context);
  if (!catalog) throw new Error('No test home mode catalog is registered for this context.');
  return catalog;
}

/** Main's smart-task evaluation source over the test context's mode catalog, as the app builds it. */
export function buildTaskEvaluationSourceForTest(context: SmartTaskAppContext): ReturnType<typeof buildTaskEvaluationSource> {
  return buildTaskEvaluationSource(
    context,
    (deviceIds) => getHomeModeCatalogForTest(context).getPrioritiesForDevices(deviceIds),
    {},
  );
}

export function buildMainHomeScopeForTest(
  context: SmartTaskAppContext,
  isHomeWideFenced: () => boolean,
): ReturnType<typeof buildMainHomeScope> {
  const catalog = getHomeModeCatalogForTest(context);
  return buildMainHomeScope(
    context,
    buildTaskEvaluationSourceForTest(context),
    (deviceIds) => catalog.getPrioritiesForDevices(deviceIds),
    () => catalog.getOperatingMode(),
    () => catalog.getModeDeviceTargets(),
    new ShutdownLatch(),
    isHomeWideFenced,
  );
}

function createFlowCardMock(): FlowCard {
  return {
    registerRunListener: vi.fn(),
    registerArgumentAutocompleteListener: vi.fn(),
  };
}

export function createHomeyMock(): { appHomey: AppContext['homey']; flowHomey: MockHomey } {
  const values = new Map<string, unknown>([['__test_presence', true]]);
  const flowHomey: MockHomey = {
    flow: {
      getTriggerCard: vi.fn(() => createFlowCardMock()),
      getConditionCard: vi.fn(() => createFlowCardMock()),
      getActionCard: vi.fn(() => createFlowCardMock()),
    },
    settings: {
      // Unset keys answer `null`, as the SDK does — see test/mocks/homey.ts.
      get: vi.fn((key: string) => values.get(key) ?? null),
      set: vi.fn((key: string, value: unknown) => { values.set(key, value); }),
      unset: vi.fn((key: string) => { values.delete(key); }),
      getKeys: vi.fn(() => [...values.keys()]),
      on: vi.fn(),
      off: vi.fn(),
    },
    clock: {
      getTimezone: () => 'Europe/Oslo',
    },
  };
  return {
    appHomey: flowHomey as unknown as AppContext['homey'],
    flowHomey,
  };
}

export function createAppContextMock(options: AppContextMockOptions = {}): MutableAppContextMock {
  const {
    latestTargetSnapshot: latestTargetSnapshotOverride,
    priceOptimizationEnabled: priceOptimizationEnabledOverride,
    priceOptimizationSettings: priceOptimizationSettingsOverride,
    homey: homeyOverride,
    timers: timersOverride,
    snapshotHelpers: snapshotHelpersOverride,
    homeyEnergyHelpers: homeyEnergyHelpersOverride,
    deviceControlHelpers: deviceControlHelpersOverride,
    modeCatalog: modeCatalogOverride,
    ...overrides
  } = options;

  const { appHomey } = createHomeyMock();
  const timers = timersOverride ?? new TimerRegistry();
  const homey = homeyOverride ?? appHomey;

  let powerTracker: PowerTrackerState = {};
  let capacitySettings: import('../../packages/contracts/src/capacitySettings').PowerLimitSettings = { capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 12, marginKw: 0.5, periodMinutes: 60 as const };
  let capacityDryRun = false;
  const lastKnownPowerKw: LearnedPeaksByDeviceId = {};
  let lastNotifiedOperatingMode = 'Home';
  const planRebuildThrottle = createInertPlanRebuildThrottle();
  let latestTargetSnapshot = latestTargetSnapshotOverride ?? [];
  const priceOptimizationEnabled = priceOptimizationEnabledOverride ?? false;
  // Filled in place, not copied: tests keep a handle on the map they pass and
  // edit it after the context is built.
  const priceOptimizationSettings = (priceOptimizationSettingsOverride ?? {}) as Record<string, PriceOptimizationConfig>;
  for (const entry of Object.values(priceOptimizationSettings)) {
    entry.priceConfigured ??= entry.enabled;
    entry.gridWhenPanelsStop ??= false;
  }

  // Partial stand-in for the AppSnapshotHelpers deps: the test only wires the
  // subset of dependencies these helpers exercise. Cast to the constructor's
  // deps type so the partial mock satisfies the (wider) real interface.
  const snapshotHelpers = snapshotHelpersOverride ?? new AppSnapshotHelpers({
    getPowerSource: () => normalizePowerSource(homey.settings.get('power_source')),
    timers,
    getDeviceManager: () => undefined,
    getPlanEngine: () => undefined,
    getPlanService: () => undefined,
    getRuntimeControlSnapshot: () => context.getPlanInputSnapshot('runtime_control'),
    resolveManagedState: () => false,
    isCapacityControlEnabled: () => false,
    getStructuredLogger: () => testLogger,
    getNow: () => new Date('2026-04-16T00:00:00.000Z'),
    logPeriodicStatus: vi.fn(),
    getFlowReportedDeviceIds: vi.fn(() => []),
    emitFlowBackedRefreshRequests: vi.fn(async () => undefined),
    recordPowerSample: vi.fn(async () => undefined),
    // Automatic — the fixture has no explicit whole-home meter selection.
    resolveMainMeterSelection: () => ({ state: 'resolved', meterDeviceId: null }),
    readMainMeter: resolveMainMeterRead,
  } as unknown as ConstructorParameters<typeof AppSnapshotHelpers>[0]);
  const homeyEnergyHelpers = homeyEnergyHelpersOverride ?? new HomeyEnergyPollSource({
    getPowerSource: () => normalizePowerSource(homey.settings.get('power_source')),
    onInactive: () => undefined,
    timers,
    requestHomeMeters: () => ({ meterDeviceIds: [], record: async () => undefined }),
    readMeters: async () => null,
    error: vi.fn(),
  });
  const generationPollSource = new GenerationPollSource({
    getPowerSource: () => normalizePowerSource(homey.settings.get('power_source')),
    // No PV device in the default fixture, so the poll never reaches the SDK.
    hasProductionCandidate: () => latestTargetSnapshot.some((d) => d.deviceClass === 'solarpanel'),
    timers,
    readGenerationW: async () => ({ state: 'none' as const }),
    setGenerationW: vi.fn(),
    now: () => Date.now(),
    error: vi.fn(),
  });
  // Journals into the context's own database (opened below, read only once an event comes).
  const steppedStores = steppedStoresForTest(() => userdataDatabase);
  const deviceControlHelpers = deviceControlHelpersOverride ?? createDeviceControlHelpersForTest(
    () => latestTargetSnapshot, steppedStores,
    (deviceId) => context.deviceControlSettings.getDeviceTargetPowerConfig(deviceId),
    () => false, () => {}, () => null, testLogger,
  );

  // The real inventory reads over the fixture go through production projections.
  // The mock's device fixture is `latestTargetSnapshot`, so the reads are backed
  // by THAT rather than by `context.deviceManager` — which most specs never set,
  // and which two helpers set to a partial stub. Without this a spec exercising
  // code that calls `deviceReads.descriptors()` / `.deviceIds()` sees zero
  // devices and passes vacuously while production sees the fixture.
  const deviceReadStore: DeviceReadStore = {
    getSnapshot: () => latestTargetSnapshot as unknown as TransportDeviceSnapshot[],
    getSnapshotByDeviceId: (deviceId) => (
      latestTargetSnapshot as unknown as TransportDeviceSnapshot[]
    ).find((device) => device.id === deviceId),
    // The fixture is Homey's whole list as far as these reads know.
    getHomeyDeviceIds: () => new Set(latestTargetSnapshot.map((device) => device.id)),
  };
  const deviceReads = createDeviceReads(() => deviceReadStore);
  const deviceConfigurationStore = new DeviceConfigurationStore();
  const getDeviceConfigurationStore = (): DeviceConfigurationStore => {
    deviceConfigurationStore.replace(latestTargetSnapshot as unknown as TransportDeviceSnapshot[]);
    return deviceConfigurationStore;
  };
  const settingsUiDeviceReads = new SettingsUiDeviceReads();
  settingsUiDeviceReads.connect({
    readChargerPhasePresets: () => ({ state: 'unavailable' }),
    readCarAssociationCandidates: () => ({ state: 'unavailable' }),
    getUiPickerDevices: () => latestTargetSnapshot as unknown as TransportDeviceSnapshot[],
  });
  const userdataDatabase = openUserdataDatabase(IN_MEMORY_DATABASE);
  const trackerStore = createTrackerStore(userdataDatabase);
  const powerCalibrationStore = new PowerCalibrationStore(createPowerCalibrationRepository(userdataDatabase));
  const chargingFlowWritesStore = createChargingFlowWritesStore(userdataDatabase);
  const lastControlledStore = createLastControlledStore(createLastControlledRepository(userdataDatabase));
  // The real component over the mock settings, observing this helper's tracker
  // the way the Main tracker component observes every state it adopts.
  const surplusPoolReachability = new SurplusPoolReachability(
    homey.settings,
    () => context.canContributeCurtailmentSurplus?.() === true,
    { isPriceOnly: () => false, hasProductionDevice: () => false, readGenerationW: () => undefined, readCoordinates: () => undefined },
  );
  surplusPoolReachability.observeExportEvidence(powerTracker);
  const userGoals = createInMemoryUserObjectives();
  const context: SmartTaskAppContext & HomeModePriorityDevices & Pick<MutableAppContextMock, 'userGoals'> = {
    userGoals,
    readUserObjectiveStore: () => userGoals,
    readContinuousBatteryPlan: () => ({ status: 'disabled', config: DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG }),
    hasEnabledContinuousBatteryPlan: () => false,
    forecastBatteryBackground: () => undefined,
    batterySolarScope: { mainDevices: () => [], allDevices: () => [] },
    getTaskPricePeriodsForUi: () => [],
    deviceManager: partialDouble<NonNullable<AppContext['deviceManager']>>({
      isWaitingForCarAssociation: () => false,
      isCarNotTakingPower: () => false,
      evOfferResponse: partialDouble<NonNullable<AppContext['deviceManager']>['evOfferResponse']>({ followsOffer: () => false }),
      chargerHandoffs: partialDouble<NonNullable<AppContext['deviceManager']>['chargerHandoffs']>({
        read: () => undefined,
      }),
      readChargerConnectedAtMs: () => undefined,
      readStateOfChargeSessionHigh: () => undefined,
      getTargetPowerControlClaim: () => undefined,
      isTargetPowerControlRefused: () => false,
      isLastResortAvailable: () => false,
    }),
    deviceReads,
    deviceConfiguration: createDeviceConfiguration(getDeviceConfigurationStore),
    // Composed the way production composes it (`setup/appHostApi.ts`
    // `getPlanInputSnapshot`): device configuration joined with the Observer
    // record, then decorated. It used to spread the whole fixture, which handed
    // the planner inventory metadata (the class) that production planner input
    // does not carry, and hid every consumer still reading it.
    getPlanInputSnapshot: (purpose) => context.deviceControlHelpers.decorateTargetSnapshotList(
      readRuntimeDevices(
        getDeviceConfigurationStore().getAll(),
        (deviceId) => context.observer.getObservedRecord(deviceId),
      ),
      purpose,
    ),
    surplusPool: surplusPoolReachability,
    observedTemperatureModeUpdates: new ObservedTemperatureModeUpdates(
      homey.settings, () => ({ state: 'unavailable' }), () => false, vi.fn(), () => [], (_id, value) => value,
      () => false, () => [], (id) => bindTemporaryTemperatureRead(context)(id), () => null,
      () => null,
    ),
    startupBootstrap: undefined,
    getHomeyPriceFormulaUiStatus: () => ({ kind: 'none' as const }),
    getPowerhourSourceUiStatus: () => ({ kind: 'unknown' as const }),
    getPriceSourcePayloadsForUi: () => NO_PRICE_SOURCE_PAYLOADS,
    getPvForecastSourceUiStatus: () => ({ kind: 'unknown' }),
    homey,
    getCombinedPricesForUi: () => null,
    log: vi.fn(),
    error: vi.fn(),
    getStructuredLogger: vi.fn(() => testLogger),
    getNow: () => new Date('2026-04-16T00:00:00.000Z'),
    getTimeZone: () => 'Europe/Oslo',
    capacitySettingsStore: {
      read: () => ({
        state: 'resolved',
        value: { ...capacitySettings, dryRun: capacityDryRun, followMonthPeak: false },
      }),
      readHardCapConfiguration: () => ({ state: 'resolved', configured: true }),
      noteWrite: () => false,
      readPeakHours: () => ({ active: null, nextChangeMs: null }),
      mainFuse: () => ({ kind: 'off' }),
      hasAcceptedScalars: () => true,
      tariffSchedule: () => undefined,
      tariffStatus: () => ({ kind: 'none' }),
    },
    getCapacityScalars: () => ({ ...capacitySettings, dryRun: capacityDryRun, followMonthPeak: false }),
    getCurrentMonthCapacityPeak: () => ({ state: 'no_completed_quarter' }),
    notifyOperatingModeChanged: vi.fn(),
    hydratePowerTracker: vi.fn(),
    getTrackerStore: () => trackerStore,
    getUserdataDatabase: () => userdataDatabase,
    getPowerCalibrationStore: () => powerCalibrationStore,
    getLastControlledStore: () => lastControlledStore,
    getChargingFlowWritesStore: () => chargingFlowWritesStore,
    builtInControlFlowConflicts: partialDouble<BuiltInControlFlowConflicts>({
      resolveNativeWiringEnabled: () => false,
      resolveGatedStepRoute: () => undefined,
      getFlowConflict: () => undefined,
      steppedLoadFlowSetup: () => 'ready',
      runBackgroundScan: vi.fn(),
    }),
    emitPowerTrackerPersisted: vi.fn(),
    loadCapacitySettings: vi.fn(),
    noteCapacitySettingWritten: vi.fn(),
    recoverCapacitySettingsAfterSkippedWrite: vi.fn(),
    updateDebugLoggingEnabled: vi.fn(),
    reloadWeatherCollector: vi.fn(),
    updateOverheadToken: vi.fn(async () => undefined),
    registerFlowCards: vi.fn(),
    registerWidgetSettings: vi.fn(),
    refreshTargetDevicesSnapshot: vi.fn(async () => undefined),
    recordPowerSample: vi.fn(async () => ({ state: 'admitted' as const, revision: 1 })),
    handleOperatingModeChange: vi.fn(async () => undefined),
    getFlowSnapshot: vi.fn(async () => []),
    updateDailyBudgetState: vi.fn(),
    flowBacked: partialDouble<FlowBackedDeviceState>({
      areFlowBackedCardsAvailable: vi.fn(() => false),
      setExpectedOverride: vi.fn(() => false),
      reloadExpectedPowerOverrides: vi.fn(),
      convertTypedPowerFigures: vi.fn(),
      getFlowReportedCapabilitiesForDevice: vi.fn(() => ({})),
      getFlowReportedDeviceIds: vi.fn(() => []),
      reportFlowBackedCapability: vi.fn(() => defaultFlowBackedCapabilityReportOutcome),
      getHomeyDevicesForFlow: vi.fn(async () => []),
      getHomeyDeviceForFlow: vi.fn(async () => undefined),
      emitFlowBackedRefreshRequests: vi.fn(async () => undefined),
      powerFigureChecks: partialDouble<FlowBackedDeviceState['powerFigureChecks']>({
        recordSoleSwitchOffFall: vi.fn(), read: vi.fn(() => undefined), readAll: vi.fn(() => []),
      }),
    }),
    resolveManagedState: vi.fn(() => false),
    // Tests often swap in a partial device manager without the battery query;
    // that one knows no battery.
    readHomeBatteryDevices: () => (typeof context.deviceManager?.readHomeBatteryDevices === 'function'
      ? context.deviceManager.readHomeBatteryDevices()
      : { status: 'resolved', deviceIds: new Set<string>() }),
    readDeviceControlAdapter: (id) => context.deviceManager && context.deviceConfiguration.get(id)?.controlAdapter,
    batteryManaged: new BatteryManagedSettings(homey.settings),
    // The whole record is the fixture's device projected the way the transport
    // projects it; the named reads resolve it as the observer does
    // (`observedDeviceReadsDouble`).
    observer: observedDeviceReadsDouble((deviceId) => {
      const snapshot = latestTargetSnapshot.find((device) => device.id === deviceId);
      return snapshot ? projectObservedState(snapshot as unknown as TransportDeviceSnapshot) : undefined;
    }),
    getDeviceSurfaces: () => joinObservedDeviceDescriptors(
      deviceReads.descriptors(),
      (deviceId) => {
        const snapshot = latestTargetSnapshot.find((device) => device.id === deviceId);
        return snapshot ? projectObservedState(snapshot as unknown as TransportDeviceSnapshot) : undefined;
      },
    ),
    getFlowDeviceDescriptors: vi.fn(async () => []),
    getDeviceDescriptors: vi.fn(() => []),
    isCapacityControlEnabled: vi.fn(() => false),
    isTemperatureControlDisabled: vi.fn(() => false),
    getShedBehavior: vi.fn((): ReturnType<AppContext['getShedBehavior']> => ({ action: 'turn_off' })),
    getShedLimitTemperaturesC: vi.fn((): readonly number[] => []),
    computePhysicalPowerLimit: vi.fn(() => 0),
    evaluateHeadroomForDevice: vi.fn<() => HeadroomForDeviceDecision>(),
    getDailyBudgetUiPayload: vi.fn((): DailyBudgetUiRead => ({ kind: 'unavailable' })),
    getLatestPlanSnapshotForUi: vi.fn((): SettingsUiPlanSnapshot | null => null),
    getPowerCalibrationSnapshot: vi.fn(() => createEmptyPowerCalibrationSnapshot()),
    syncLivePlanStateAfterTargetActuation: vi.fn(() => false),
    get powerTracker() { return powerTracker; },
    set powerTracker(value) { powerTracker = value; surplusPoolReachability.observeExportEvidence(value); },
    resetMainPowerTrackerFreshness: vi.fn(),
    meterSilenceMonitor: new MeterSilenceMonitor({
      homeId: MAIN_HOME_ID,
      getPowerTracker: () => powerTracker,
      nowMs: () => Date.now(),
      structuredLog: () => testLogger,
      ...meterSilenceLimitReads(() => true),
    }),
    get capacitySettings() { return capacitySettings; },
    set capacitySettings(value) { capacitySettings = value; },
    get capacityDryRun() { return capacityDryRun; },
    set capacityDryRun(value) { capacityDryRun = value; },
    deviceControlSettings: deviceControlSettingsFixture(),
    get lastKnownPowerKw() { return lastKnownPowerKw; },
    get expectedPowerKwOverrides() { return {}; },
    get lastNotifiedOperatingMode() { return lastNotifiedOperatingMode; },
    set lastNotifiedOperatingMode(value) { lastNotifiedOperatingMode = value; },
    get planRebuildThrottle() { return planRebuildThrottle; },
    getUiPickerDevices: () => latestTargetSnapshot,
    settingsUiDeviceReads,
    getCreateSmartTaskCandidateDevices: () => ({
      state: 'ready',
      devices: latestTargetSnapshot.map((device) => withSmartTaskTemperatureIntent(device, () => null)),
    }),
    get priceOptimizationSettings() { return priceOptimizationSettings; },
    // Production's port with no registry behind it (`buildHomeRuntimeReadPort`).
    homeRuntimeRead: { readHome: () => ({ state: 'unavailable' }) },
    // Production builds the gate before any plan service; this one has released.
    snapshotWarmupGate: new SnapshotWarmupGate({ timeoutMs: 0 }),
    planStatuses: createPlanStatusRegistry(),
    deferredObjectivePlanRevisionBus: { subscribe: vi.fn(() => () => {}), emit: vi.fn() } as never,
    deferredObjectiveEndedBus: { subscribe: vi.fn(() => () => {}), emit: vi.fn() } as never,
    deferredObjectiveHoursRemainingBus: { subscribe: vi.fn(() => () => {}), emit: vi.fn() } as never,
    // The lifecycle observes crossings and the goal writer clears ended ones.
    deferredObjectiveHoursRemainingTracker: { observe: vi.fn(), forgetDevice: vi.fn() } as never,
    // Matches what the guard actually exposes now: the hard-cap incident, no
    // power and no thresholds.
    capacityGuard: {
      phaseLearner: new PhaseFootprintLearner(),
      isInShortfall: vi.fn(() => false),
      getCurrentIncidentId: vi.fn(() => null),
      recordPlanVerdict: vi.fn(async () => undefined),
      recordReading: vi.fn(async () => undefined),
      recordCompletePeriodReading: vi.fn(async () => undefined),
      isShortfallAlertConditionActive: vi.fn(() => false),
    } as never,
    dailyBudgetService: {
      loadSettings: vi.fn(),
      updateState: vi.fn(),
      resetLearning: vi.fn(),
      getSnapshot: vi.fn(() => null),
    } as never,
    batteryControl: {
      admitClaim: vi.fn(() => ({ status: 'refused' as const, reason: 'not_drivable' as const })),
      readClaimedOwnModeDeviceIds: () => [],
      dispatchOwnMode: vi.fn(async () => ({ status: 'refused' as const, reason: 'not_drivable' as const })),
      dispatchSetpoint: vi.fn(async () => ({ status: 'refused' as const, reason: 'not_drivable' as const })),
      readStorageClaimHeld: vi.fn(() => false),
      readControl: vi.fn(() => ({ kind: 'none' as const })),
      releaseClaim: vi.fn(async () => 'not_released' as const),
      verification: {
        recordResponding: vi.fn(),
        recordDeliveryCeiling: vi.fn(),
        recordChargeCeiling: vi.fn(),
        startsAtPlateau: vi.fn(() => false),
        recordNotResponding: vi.fn(),
        recordSignInverted: vi.fn(),
      },
      onSnapshotCommitted: vi.fn(),
      applyControlSettings: vi.fn(),
      isManaged: vi.fn(() => true),
      wasTakenOver: vi.fn(() => false),
      isWatchOnly: vi.fn(() => false),
      readControlCapability: vi.fn(() => 'observe_only' as const),
      isStoredEnergyExportUnsupported: vi.fn(() => false),
      readDelivery: vi.fn(() => ({ kind: 'following' as const })),
      readReportedOwnMode: () => undefined,
      usesHomeyApiKey: vi.fn(() => false),
      dropClaim: vi.fn(async () => undefined),
      stopBeforeHomeyApiKeyRemoval: vi.fn(async (removeKey: () => void) => { removeKey(); return 'removed' as const; }),
    },
    priceCoordinator: partialDouble<PriceCoordinator>({
      // The reader every combined-prices consumer takes from the coordinator,
      // over an empty in-memory price cache.
      combinedPricesReader: createCombinedPricesReader(
        createPriceDataStore(createPriceCacheStore(userdataDatabase)),
        () => undefined,
      ),
      refreshSpotPrices: vi.fn(async () => undefined),
      refreshGridTariffData: vi.fn(async () => undefined),
      startPriceRefresh: vi.fn(),
      updateCombinedPrices: vi.fn(),
      loadPriceOptimizationSettings: vi.fn(),
      updatePriceOptimizationEnabled: vi.fn(),
      getPriceOptimizationEnabled: () => priceOptimizationEnabled,
      getCurrentHourPriceLevel: vi.fn(() => PriceLevel.UNKNOWN),
      getPriceLevelChangesWithin: vi.fn(() => ({ state: 'resolved' as const, levels: [] })),
      storeFlowPriceData: vi.fn(),
      getCombinedHourlyPrices: vi.fn(() => []),
    }),
    planService: {
      getOperatingMode: () => readHomeOperatingMode(context.homey.settings),
      isOperatingModeDecisionSuperseded: () => false,
      readChargingPhaseEnvelopes: () => new Map(),
      readChargingPhaseControl: NO_CHARGING_PHASE_OWNER.read,
      readChargingPhaseExecutionGate: () => NO_CHARGING_PHASE_OWNER,
      rebuildPlanFromCache: vi.fn(async () => undefined),
      evaluateHeadroomForDevice: vi.fn<() => HeadroomForDeviceDecision>(),
      syncLivePlanStateInline: vi.fn(() => false),
    } as never,
    snapshotHelpers,
    homeyEnergyHelpers,
    generationPollSource,
    deviceControlHelpers,
    steppedCommandStore: steppedStores.store,
    steppedReportedStore: steppedStores.reportedStore,
    timers,
  };

  Object.defineProperty(context, 'latestTargetSnapshot', {
    get: () => latestTargetSnapshot,
    set: (snapshot: TransportDeviceSnapshot[]) => { latestTargetSnapshot = snapshot; },
  });

  Object.assign(context, overrides);
  const homeModeCatalog = createHomeModeCatalog(
    MAIN_HOME_ID,
    homey.settings,
    () => homeModeCatalog.getSnapshot(),
    () => context.deviceControlSettings.managedDevices,
    () => context.homeMembership,
    () => testLogger,
    context,
  );
  homeModeCatalogByContext.set(context, homeModeCatalog);
  if (modeCatalogOverride) configureHomeModeCatalog(context, modeCatalogOverride);
  return context as MutableAppContextMock;
}

/** A live-phase context with the smallest service surfaces used by lifecycle tests. */
export function createInitializedAppContextMock(options: AppContextMockOptions = {}): InitializedAppContext & SmartTaskAppContext {
  const context = createAppContextMock({
    deviceDiagnosticsService: {
      getCurrentStarvedDeviceCount: vi.fn(() => 0),
    } as never,
    deviceManager: {
      meterInventory: { expectBootstrap: vi.fn(), finishBootstrap: vi.fn() },
      getSnapshot: vi.fn(() => []),
      getPeriodicStatusMetrics: vi.fn(() => null),
      isWaitingForCarAssociation: () => false,
      isCarNotTakingPower: () => false,
      evOfferResponse: partialDouble<NonNullable<AppContext['deviceManager']>['evOfferResponse']>({ followsOffer: () => false }),
      chargerHandoffs: { read: () => undefined },
      readChargerConnectedAtMs: () => undefined,
      readStateOfChargeSessionHigh: () => undefined,
      getTargetPowerControlClaim: () => undefined,
      isTargetPowerControlRefused: () => false,
      isLastResortAvailable: () => false,
    } as never,
    planEngine: {
      state: { sheddingActive: false },
    } as never,
    ...options,
  });
  requireInitializedAppContext(context);
  return context;
}
  const defaultFlowBackedCapabilityReportOutcome: FlowBackedCapabilityReportOutcome = {
    kind: 'state_changed',
    valueChanged: true,
    freshnessAdvanced: true,
  };
