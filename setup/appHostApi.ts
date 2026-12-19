import type { SmartTaskAppContext } from './appInit/runtimeUserObjectives';
import { readMeteredDailyBudgetUi } from '../lib/dailyBudget/dailyBudgetService';
import { readInsightsConfiguration, readInsightsSetup, type InsightsHost } from '../lib/app/insightsConfiguration';
import { createHubMarketRead } from './appInit/hubMarketRead';
import { usesHouseholdMeter } from '../lib/app/mainControlMode';
import type { DeviceControlProjectionPurpose } from '../lib/planInput/deviceControlProjection';
import { PowerHistoryRecoveryOwner } from '../lib/power/powerHistoryRecoveryOwner';
import { NorwayMonthlyCapacityOwner } from '../lib/power/norwayMonthlyCapacityOwner';
import { NorwayCapacityChoice } from '../lib/power/norwayCapacityChoice';
import type { HomeTrackerPersistence } from '../lib/power/homeTrackerPersistence';
import { bindPowerHistoryRecoveryPorts } from './appInit/createPowerHistoryRecovery';
import type { SettingsUiTaskPricePeriod } from '../packages/contracts/src/settingsUi/prices';
import type { DeferredObjectiveSettingsKind } from '../packages/contracts/src/deferredObjectiveSettings';
import type { NewSmartTaskWriteResult } from '../packages/contracts/src/smartTaskEdit';
import { getDebugEmitter } from '../lib/logging/logger';
import type { BudgetDailyHistory, BudgetDecisionHistory } from '../packages/contracts/src/budgetDiagnostics';
import {
  resolveTemperaturePolicyShedBehavior,
  resolveTemperaturePolicyShedLimitsC,
} from '../lib/device/temperatureControlPosture';
import type Homey from 'homey';
import {
  readRuntimeDevice,
  readRuntimeDevices,
  type PlanInputSnapshotDevice,
} from '../lib/planInput/runtimeDeviceRead';
import { readFlowDevices } from '../lib/device/deviceFlowRead';
import type { FlowCardDeps } from '../flowCards/registerFlowCards';
import { registerDeviceWidgetSettings } from './appInit/registerDeviceWidgetSettings';
import type { PowerSource } from '../lib/power/powerSource';
import type { MeterMonthlyPeaks } from '../lib/power/meterMonthlyPeak';
import type {
  DailyBudgetModelPreviewResponse,
  DailyBudgetSettingsInput,
  DailyBudgetUiRead,
} from '../lib/dailyBudget/dailyBudgetTypes';
import type {
  DecoratedDeviceSnapshot,
  DeviceDescriptorRead,
} from '../packages/contracts/src/types';
import type { SettingsUiPlanSnapshot } from '../packages/contracts/src/settingsUi/plan';
import type { SettingsUiHardCapConfigurationRead } from '../packages/contracts/src/settingsUi/power';
import type {
  PriceLevelSummaryRead,
  PriceSetupRead,
  PriceSetupSuggestion,
} from '../packages/contracts/src/settingsUi/prices';
import type {
  CreateSmartTaskCandidateDevicesRead,
  PelsWidgetHostApi,
} from '../packages/contracts/src/widgetHostApi';
import type { SmartTaskHomeScope } from '../packages/contracts/src/smartTaskHomeScope';
import type { StarvationRescuePlanPreview } from '../packages/contracts/src/starvationRescue';
import type { PriceTimelineRead } from '../packages/contracts/src/priceTimeline';
import type { SettingsUiDeviceDiagnosticsPayload } from '../packages/contracts/src/deviceDiagnosticsTypes';
import type { ResolvedDeferredObjectiveActivePlansV2 } from '../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  SmartTaskQuickTargetsRead,
} from '../packages/contracts/src/deferredObjectivePlanPreview';
import type { StarvationNotListedDevice, StarvationRescueDevice } from '../packages/contracts/src/starvationRescue';
import type {
  SettingsUiDeferredObjectivePlanHistoryPayload,
} from '../packages/contracts/src/deferredObjectivePlanHistory';
import type { SettingsUiDeviceLogPayload } from '../packages/contracts/src/settingsUi/devices';
import type { WeatherAdvisorReadout } from '../packages/contracts/src/weatherAdvisorTypes';
import type { WeatherCollector } from '../lib/weather/weatherCollector';
import type {
  DeferredObjectivePlanPreviewCandidate,
} from '../lib/objectives/deferredObjectives';
import {
  buildLimitedNotListedDevices,
  buildStarvedRescueDevices,
  readCreateSmartTaskCandidateDevices,
  resolveSmartTaskHomeScope,
} from './appInit/smartTaskHomeScope';
import { requireConfiguredPowerSource } from './powerSourceSettings';
import {
  requireDailyBudgetService,
  requireDeviceDiagnosticsService,
  requirePlanService,
} from './appInit/contextGuards';
import type { AppSmartTaskApi, SmartTaskWriteResult } from './appSmartTaskApi';
import type { AppSmartTaskPayloads } from './appSmartTaskPayloads';
import type { SnapshotRefreshOptions } from '../lib/device/snapshotRefreshScheduler';
import type { AppRuntimeHandles } from './appRuntimeHandles';
import { resolveCurrentMonthCapacityPeak, type CapacityMonthPeak } from '../lib/power/capacityPeak';
import { resolveHeldPowerLimits, type HeldPowerLimitSettings } from '../lib/power/heldCapacityLimit';
import {
  readHomeBatteryDevices,
  resolveCapacityControlEnabled,
  resolveDeviceManagedState,
} from '../lib/device/deviceRoleReads';
import type { HomeBatteryDevicesRead } from '../lib/ports/homeBatteryDevices';
import type { CapacityScalarSettings } from '../packages/contracts/src/capacitySettings';
import type {
  PriceOptimizationConfigMapRead, PriceOptimizationSetupRead,
} from '../packages/contracts/src/priceOptimizationSettings';

/**
 * Stable Homey/widget/settings-API façade. Bodies either resolve a value from
 * the trusted live context or delegate to one focused setup-layer controller.
 */
/** Add the stable host API to the Homey entry-point class supplied by `app.ts`. */
// The callback body is one class declaration; class/file line caps still apply.
// eslint-disable-next-line max-lines-per-function
export const withAppHostApi = (Base: typeof Homey.App) => {
abstract class AppHostApi extends Base implements PelsWidgetHostApi, InsightsHost {
  protected abstract readonly context: SmartTaskAppContext;
  protected abstract readonly getHomeOperatingMode: () => string;
  protected abstract readonly setHomeOperatingMode: (
    mode: string,
  ) => { previous: string; resolved: string };
  protected abstract readonly reloadHomeModeCatalog: () => void;
  /** The target the device's governing mode holds for it, or `null` (`readGoverningModeDeviceTargetC`). */
  public abstract readonly readGoverningModeTargetC: (deviceId: string) => number | null;
  protected abstract readonly resolveHomeModeName: (mode: string) => string;
  protected abstract readonly getHomeModeNames: () => Set<string>;
  protected abstract readonly listDeviceTargetModes: FlowCardDeps['listDeviceTargetModes'];
  protected abstract readonly setDeviceModeTarget: FlowCardDeps['setDeviceModeTarget'];
  protected abstract readonly smartTaskApi: AppSmartTaskApi;
  protected abstract readonly smartTaskPayloads: AppSmartTaskPayloads;
  protected abstract readonly runtime: AppRuntimeHandles;
  /** Main's month-peak switch, held by `PelsApp` beside the scalars it installs. */
  protected abstract capacityFollowMonthPeak: boolean;
  public readonly norwayCapacityChoice = new NorwayCapacityChoice(this.homey.settings, (monthKey) => (
    this.context.priceCoordinator ? this.context.priceCoordinator.getNorwayCapacityTariff(monthKey)
      : { state: 'unavailable', reason: 'startup' }
  ));
  public readonly norwayMonthlyCapacity = new NorwayMonthlyCapacityOwner({
    readTracker: () => this.context.powerTracker,
    readScalars: () => this.getCapacityScalars(),
    readTariff: (monthKey) => this.context.priceCoordinator
      ? this.context.priceCoordinator.getNorwayCapacityTariff(monthKey)
      : { state: 'unavailable', reason: 'startup' },
    readTimeZone: () => this.getTimeZone(),
    requestRebuild: () => { void requirePlanService(this.context).rebuildPlanFromCache('settings'); },
  }, this.norwayCapacityChoice);
  public readNorwayMonthlyCapacity = () => this.norwayMonthlyCapacity.read(Date.now());
  public readInsightsSetup = () => readInsightsSetup(this.context, this);
  public readInsightsConfiguration = async (purpose?: 'suggestions') => (
    // Only the pairing screen needs country-specific wording for disabled limits.
    readInsightsConfiguration(this.context, this,
      purpose === 'suggestions' ? { state: 'unavailable' } : await createHubMarketRead()())
  );
  public abstract readonly mainTracker: HomeTrackerPersistence;
  protected abstract readonly shutdown: { isStopped(): boolean };
  public readonly powerHistoryRecovery = new PowerHistoryRecoveryOwner(bindPowerHistoryRecoveryPorts(
    this.homey.settings, () => this.mainTracker, () => this.getTimeZone(), () => this.shutdown.isStopped(),
    () => requireDailyBudgetService(this.context).updateState({ forcePlanRebuild: true, persistReason: 'manual' }),
  ));
  public readPowerHistoryRecovery = () => this.powerHistoryRecovery.read();
  /** The month peaks the polled meters report, constructed by `PelsApp` and filled by its poll. */
  protected abstract readonly meterMonthlyPeaks: MeterMonthlyPeaks;
  // The price wiring replaces PelsApp's default once the coordinator exists.
  public abstract getTaskPricePeriodsForUi: () => SettingsUiTaskPricePeriod[];
  public abstract getCombinedPricesForUi: () => unknown;

  public readHardCapConfiguration = (): SettingsUiHardCapConfigurationRead => (
    this.context.capacitySettingsStore.readHardCapConfiguration()
  );

  public getCapacityScalars = (
    purpose: 'configuration' | 'planning' | 'live' = 'configuration',
  ): CapacityScalarSettings => {
    const scalars = {
      ...this.context.capacitySettings,
      dryRun: this.context.capacityDryRun,
      followMonthPeak: this.capacityFollowMonthPeak,
    };
    if (purpose === 'live') return this.norwayCapacityChoice.applyTo(scalars, Date.now());
    return purpose === 'planning' ? this.norwayCapacityChoice.forPlanning(scalars, Date.now()) : scalars;
  };

  public readPriceOptimizationSettings = (): PriceOptimizationConfigMapRead => {
    const coordinator = this.context.priceCoordinator;
    return coordinator ? coordinator.readPriceOptimizationSettings() : { state: 'unavailable' };
  };

  public readPriceOptimizationSetup = (): PriceOptimizationSetupRead => {
    const coordinator = this.context.priceCoordinator;
    return coordinator ? coordinator.readPriceOptimizationSetup() : { state: 'unavailable' };
  };

  public readPriceSetup = (): PriceSetupRead => {
    const coordinator = this.context.priceCoordinator;
    return coordinator ? coordinator.readPriceSetup() : { state: 'unavailable' };
  };

  public readExportPriceSetup = () => {
    const coordinator = this.context.priceCoordinator;
    return coordinator ? coordinator.readExportPriceSetup() : { state: 'unavailable' as const };
  };

  public readPriceLevelSummary = (): PriceLevelSummaryRead => {
    const coordinator = this.context.priceCoordinator;
    return coordinator ? coordinator.readPriceLevelSummary() : { state: 'unavailable' };
  };

  // `unavailable` until the price coordinator is wired, like the setup read above.
  public getPriceTimelineForUi = (): PriceTimelineRead => {
    const coordinator = this.context.priceCoordinator;
    return coordinator ? coordinator.getPriceTimeline() : { state: 'unavailable', reason: 'no_prices' };
  };

  public suggestPriceSetup = async (): Promise<PriceSetupSuggestion> => {
    const coordinator = this.context.priceCoordinator;
    if (!coordinator) throw new Error('Price setup suggestions are unavailable during startup.');
    return coordinator.suggestPriceSetup();
  };

  /** Main's limits as live control holds them (`lib/power/heldCapacityLimit.ts`). */
  public readHeldPowerLimits = (): HeldPowerLimitSettings => resolveHeldPowerLimits(
    this.norwayCapacityChoice.applyTo(this.getCapacityScalars(), Date.now()),
    this.getCurrentMonthCapacityPeak(),
    this.context.capacitySettingsStore.tariffSchedule(this.getCapacityScalars()),
  );

  public subscribeMeterMonthlyPeak = (listener: () => void) => this.meterMonthlyPeaks.subscribeMain(listener);

  /** Main's month peak: its tracker against its selected meter's own peak. */
  public getCurrentMonthCapacityPeak = (nowMs = Date.now()): CapacityMonthPeak => resolveCurrentMonthCapacityPeak(
    this.context.powerTracker,
    this.meterMonthlyPeaks.currentMain(),
    this.getTimeZone(),
    nowMs,
  );

  // The read answers `unavailable` when the service is not wired yet, because
  // that IS the boot window the member is for — the method itself exists from
  // construction, so the honest answer has to come from here. Preview and apply below keep throwing: they
  // are commands, and a command that cannot run must fail loudly rather than
  // report a state.
  public getDailyBudgetUiPayload(): DailyBudgetUiRead {
    return readMeteredDailyBudgetUi(this.context.dailyBudgetService, usesHouseholdMeter(this.homey.settings));
  }

  public previewDailyBudgetModel(settings: DailyBudgetSettingsInput): DailyBudgetModelPreviewResponse {
    return requireDailyBudgetService(this.context).previewModelSettings(settings);
  }

  public applyDailyBudgetModel(settings: DailyBudgetSettingsInput): DailyBudgetUiRead {
    return requireDailyBudgetService(this.context).applyModelSettings(settings);
  }

  public getLatestPlanSnapshotForUi(): SettingsUiPlanSnapshot | null {
    return requirePlanService(this.context).getLatestPlanSnapshotForUi();
  }

  public registerFlowCards(): void {
    this.registerAppFlowCards();
  }

  protected abstract registerAppFlowCards(): void;

  public registerWidgetSettings(): void {
    registerDeviceWidgetSettings(this.homey.dashboards, this);
  }

  public async handleOperatingModeChange(rawMode: string): Promise<void> {
    const { previous: previousMode, resolved } = this.setHomeOperatingMode(rawMode);
    if (resolved !== rawMode) {
      getDebugEmitter('settings', 'settings')({
        event: 'mode_resolved_via_alias', requestedMode: rawMode, resolvedMode: resolved,
      });
    }
    const aliasUsed = rawMode !== resolved ? rawMode : null;
    if (this.homey.settings.get('mode_alias_used') !== aliasUsed) this.homey.settings.set('mode_alias_used', aliasUsed);
    if (previousMode?.toLowerCase() === resolved.toLowerCase()) {
      getDebugEmitter('settings', 'settings')({ event: 'mode_already_active', mode: resolved });
    }
    this.context.notifyOperatingModeChanged(resolved);
  }

  public async getFlowSnapshot(): Promise<DecoratedDeviceSnapshot[]> {
    return this.context.deviceControlHelpers.decorateTargetSnapshotList(
      readFlowDevices(
        await this.readFlowDeviceDescriptors(),
        (deviceId) => this.context.observer.getObservedRecord(deviceId),
      ),
      'smart_task_eligibility',
    );
  }

  /**
   * Flow cards that need only inventory metadata use descriptors directly.
   * The read shares the lazy initial refresh with `getFlowSnapshot`, without
   * joining Observer state or decorating planner input.
   */
  public async getFlowDeviceDescriptors(): Promise<DeviceDescriptorRead[]> {
    return this.readFlowDeviceDescriptors();
  }

  private async readFlowDeviceDescriptors(): Promise<DeviceDescriptorRead[]> {
    const descriptors = this.context.deviceReads.descriptors();
    if (descriptors.length > 0) return descriptors;
    await this.refreshTargetDevicesSnapshot();
    return this.context.deviceReads.descriptors();
  }

  /** Device inventory metadata; runtime state comes from Observer. */
  public getDeviceDescriptors(): DeviceDescriptorRead[] {
    return this.context.deviceReads.descriptors();
  }

  /** Settings UI needs inventory metadata plus the separately owned observation. */
  public getSettingsUiManagedDevices(): DecoratedDeviceSnapshot[] {
    return this.context.deviceControlHelpers.decorateTargetSnapshotList(
      this.context.getDeviceSurfaces(),
      'smart_task_eligibility',
    );
  }

  /** Legacy host alias; internal runtime consumers use an explicit projection. */
  public get latestTargetSnapshot(): PlanInputSnapshotDevice[] {
    return this.getPlanInputSnapshot('smart_task_eligibility');
  }

  /** Runtime control does not consume the adjustment policy used by smart-task eligibility. */
  public getPlanInputSnapshot(purpose: DeviceControlProjectionPurpose): PlanInputSnapshotDevice[] {
    return this.context.deviceControlHelpers.decorateTargetSnapshotList(this.getRuntimeDevices(), purpose);
  }

  private getRuntimeDevices() {
    return readRuntimeDevices(
      this.context.deviceConfiguration.getAll(),
      (deviceId) => this.context.observer.getObservedRecord(deviceId),
    );
  }

  protected getRuntimeDevice(deviceId: string): PlanInputSnapshotDevice | undefined {
    const device = readRuntimeDevice(
      this.context.deviceConfiguration.get(deviceId),
      this.context.observer.getObservedRecord(deviceId),
    );
    return device
      ? this.context.deviceControlHelpers.decorateTargetSnapshotList([device], 'runtime_control')[0]
      : undefined;
  }

  /** Picker view for unmanaged devices; runtime planning reads from Observer. */
  public getUiPickerDevices(): DecoratedDeviceSnapshot[] {
    return this.context.deviceControlHelpers.decorateTargetSnapshotList(
      this.context.settingsUiDeviceReads.getUiPickerDevices(),
      'smart_task_eligibility',
    );
  }

  public getCreateSmartTaskCandidateDevices(): CreateSmartTaskCandidateDevicesRead {
    return readCreateSmartTaskCandidateDevices(this.context, this.readGoverningModeTargetC);
  }

  public resolveSmartTaskHomeScope(deviceId: string): SmartTaskHomeScope {
    return resolveSmartTaskHomeScope(this.context, deviceId);
  }

  public getStarvedRescueDevices(): StarvationRescueDevice[] {
    return buildStarvedRescueDevices(this.context);
  }

  public getLimitedNotListedDevices(): StarvationNotListedDevice[] {
    return buildLimitedNotListedDevices(this.context);
  }

  public async refreshTargetDevicesSnapshot(options: SnapshotRefreshOptions = {}): Promise<void> {
    await this.context.snapshotHelpers.refreshTargetDevicesSnapshot(options);
  }

  public getTimeZone = (): string => this.homey.clock.getTimezone();
  public getPowerSource = (): PowerSource => requireConfiguredPowerSource(this.homey.settings);
  public getNow = (): Date => new Date();

  public readHomeBatteryDevices = (): HomeBatteryDevicesRead => readHomeBatteryDevices(this.context.deviceManager);
  public readDeviceControlAdapter = (deviceId: string) => (
    this.context.deviceManager && this.context.deviceConfiguration.get(deviceId)?.controlAdapter
  );
  public resolveManagedState = (deviceId: string): boolean => resolveDeviceManagedState(
    this.context.deviceManager,
    this.context.batteryManaged,
    this.context.deviceControlSettings,
    deviceId,
  );
  public isCapacityControlEnabled = (deviceId: string): boolean => resolveCapacityControlEnabled(
    this.context.deviceManager,
    this.context.deviceControlSettings,
    deviceId,
  );
  public getShedBehavior = (deviceId: string) => resolveTemperaturePolicyShedBehavior(
    this.context.deviceControlSettings.getConfiguredShedBehavior(deviceId),
    this.context.deviceConfiguration.get(deviceId),
    // Lazy and single-device: this runs several times per device per plan build,
    // and `getPlanInputSnapshot` rebuilds the whole list on every access.
    () => this.getRuntimeDevice(deviceId),
    () => this.context.observedTemperatureModeUpdates.allowsLimiting(deviceId),
    // The observer's answer, so the configured pair collapses to the one limit
    // for the direction the device is moving demand in — the same resolution
    // `toPlanDevice` asks for the price shift.
    this.context.observer.getThermalDirection(deviceId),
  );

  public getShedLimitTemperaturesC = (deviceId: string): readonly number[] => resolveTemperaturePolicyShedLimitsC(
    this.context.deviceControlSettings.getConfiguredShedBehavior(deviceId),
    this.context.deviceConfiguration.get(deviceId),
    () => this.getRuntimeDevice(deviceId),
  );

  public computePhysicalPowerLimit = (): number | null => requirePlanService(this.context).computePhysicalPowerLimit();

  public getDeviceDiagnosticsUiPayload(): SettingsUiDeviceDiagnosticsPayload {
    return requireDeviceDiagnosticsService(this.context).getUiPayload();
  }

  public getDeviceLogUiPayload(): SettingsUiDeviceLogPayload {
    return requirePlanService(this.context).getDeviceLogUiPayload();
  }

  // Persisted history remains available on demand while collection is off.
  public getBudgetDailyHistory(query: unknown): BudgetDailyHistory {
    return this.requireWeatherCollector().budgetHistory.readDays(query);
  }

  public getBudgetDecisionHistory(query: unknown): BudgetDecisionHistory {
    return this.requireWeatherCollector().budgetHistory.readDecisions(query);
  }

  public async getWeatherAdvisorReadout(): Promise<WeatherAdvisorReadout> {
    const weather = this.runtime.backgroundCollectors?.weather;
    if (!weather?.isAdvisorEnabled()) return { kind: 'inactive' };
    const { assembleWeatherAdvisorReadout } = await import('./appInit/weatherAdvisorReadoutAssembler.js');
    if (!weather.isAdvisorEnabled()) return { kind: 'inactive' };
    const dailyBudget = requireDailyBudgetService(this.context);
    return assembleWeatherAdvisorReadout(this.context, weather.requireCollector(), dailyBudget);
  }

  public hasDeferredObjectiveForDevice(deviceId: string): boolean {
    return this.smartTaskApi.hasDeferredObjectiveForDevice(deviceId);
  }
  public getDeferredObjectiveActivePlansUiPayload(
    includeUnavailable = false,
  ): ResolvedDeferredObjectiveActivePlansV2 | null {
    return this.smartTaskPayloads.getDeferredObjectiveActivePlansUiPayload(includeUnavailable);
  }
  public previewStarvationRescuePlan(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): StarvationRescuePlanPreview {
    return this.smartTaskApi.previewStarvationRescuePlan(deviceId, candidate);
  }
  public previewSmartTaskQuickTargets(
    deviceId: string, kind: DeferredObjectiveSettingsKind,
  ): SmartTaskQuickTargetsRead {
    return this.smartTaskApi.previewSmartTaskQuickTargets(deviceId, kind);
  }
  public previewDeferredObjectivePlan(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ) {
    return this.smartTaskApi.previewDeferredObjectivePlan(deviceId, candidate);
  }
  public createDeferredObjective(
    deviceId: string,
    candidate: DeferredObjectivePlanPreviewCandidate,
  ): SmartTaskWriteResult {
    return this.smartTaskApi.createDeferredObjective(deviceId, candidate);
  }
  public createNewDeferredObjective(
    deviceId: string,
    candidate: DeferredObjectivePlanPreviewCandidate,
  ): NewSmartTaskWriteResult {
    return this.smartTaskApi.createNewDeferredObjective(deviceId, candidate);
  }
  public cancelDeferredObjective(deviceId: string) {
    return this.smartTaskApi.cancelDeferredObjective(deviceId);
  }
  public rescueDeviceWithBudgetExemption(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): SmartTaskWriteResult {
    return this.smartTaskApi.rescueDeviceWithBudgetExemption(deviceId, candidate);
  }
  public getDeferredObjectivePlanHistoryUiPayload(): SettingsUiDeferredObjectivePlanHistoryPayload {
    return this.smartTaskPayloads.getDeferredObjectivePlanHistoryUiPayload();
  }
  public getDeferredObjectivePlanHistoryRecentUiPayload(
    sinceMs: number,
  ): SettingsUiDeferredObjectivePlanHistoryPayload {
    return this.smartTaskPayloads.getDeferredObjectivePlanHistoryRecentUiPayload(sinceMs);
  }
  protected requireWeatherCollector(): WeatherCollector {
    const collectors = this.runtime.backgroundCollectors;
    if (!collectors) throw new Error('Budget history is unavailable during startup');
    return collectors.weather.requireCollector();
  }
}

return AppHostApi;
};
