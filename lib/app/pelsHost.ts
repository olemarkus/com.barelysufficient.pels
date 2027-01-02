import type { StoredDeviceDataRead } from '../../packages/contracts/src/storedDeviceData';
import type { ExportPriceSetupRead } from '../price/exportPriceSetupRead';
import type { NorwayMonthlyCapacityRead } from '../../packages/contracts/src/norwayMonthlyCapacity';
import type { NorwayCapacityChoice } from '../power/norwayCapacityChoice';
import type { CapacityScalarPurpose } from '../power/homeCapacity';
import type { CapacityMonthPeak } from '../power/capacityPeak';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import { API_STARTING_MESSAGE } from '../utils/apiRequestError';
import type { SchedulesResponse } from '../../packages/contracts/src/schedules';
import type { BatteryEfficiencyMeasurement } from '../../packages/contracts/src/continuousBatteryPlan';
import type { ControlContestReading } from '../ports/controlContest';
import type { DeviceControlHelpers } from './deviceControlHelpers';
import type { AppContext } from './appContext';
import type { PowerTrackerState } from '../power/trackerTypes';
import type { UserObjectiveRepository } from '../objectives/deferredObjectives/objectiveStore';
import type { GridTariffOwner } from '../tariff/gridTariffOwner';
import type { SupportReportService } from '../diagnostics/supportReportService';
import type { DeviceDiagnosticConfiguration } from '../diagnostics/deviceDiagnosticConfiguration';
import type { Logger as PinoLogger } from '../logging/logger';
import type { FlowConflictRefreshResult } from '../flowApi/flowConflictRefreshCoordinator';
import type { ModePriorityOrder } from '../../packages/shared-domain/src/settings/modePriorities';
import type { DecoratedDeviceSnapshot } from '../../packages/contracts/src/types';
import type { ChargingCurrentRead } from '../../packages/contracts/src/chargingControl';
import type {
  DailyBudgetModelPreviewResponse,
  DailyBudgetModelSettings,
  DailyBudgetUiRead,
} from '../../packages/contracts/src/dailyBudgetTypes';
import type { DeferredObjectivePlanPreviewCandidate } from '../../packages/contracts/src/deferredObjectivePlanPreview';
import type { SettingsUiDeviceDiagnosticsPayload } from '../../packages/contracts/src/deviceDiagnosticsTypes';
import type {
  PriceOptimizationConfigMapRead, PriceOptimizationSetupRead,
} from '../../packages/contracts/src/priceOptimizationSettings';
import type { SettingsUiDeviceLogPayload } from '../../packages/contracts/src/settingsUi/devices';
import type { SettingsUiAppliance } from '../../packages/contracts/src/settingsUi/appliances';
import type { SettingsUiHardCapConfigurationRead } from '../../packages/contracts/src/settingsUi/power';
import type {
  PriceLevelSummaryRead,
  PriceSetupRead,
  PriceSetupSuggestion,
} from '../../packages/contracts/src/settingsUi/prices';
import type { WeatherAdvisorReadout } from '../../packages/contracts/src/weatherAdvisorTypes';
import type { PelsWidgetHostApi } from '../../packages/contracts/src/widgetHostApi';
import type { NewSmartTaskWriteResult, SmartTaskCancelResult } from '../../packages/contracts/src/smartTaskEdit';

export { API_STARTING_MESSAGE } from '../utils/apiRequestError';

/** The settings UI's clear of a device's smart task, as the app answers it. */
export type CancelDeferredObjectiveOutcome = SmartTaskCancelResult;

/**
 * The running app as the settings-UI and app API handlers reach it through
 * `homey.app`: the widget host surface, the context members those handlers
 * read, and the commands they issue. `PelsApp` implements it, so a rename or a
 * signature change fails to compile on both sides instead of degrading to a
 * runtime "unavailable".
 *
 * The app implements every host member. A service handle that is
 * genuinely absent during startup (`priceCoordinator`, `batteryControl`, the
 * device transport) keeps the optionality `AppContext` declares for it.
 */
export type PelsHost = PelsWidgetHostApi & Pick<AppContext,
  | 'log'
  | 'error'
  | 'planStatuses'
  | 'deviceManager'
  | 'planService'
  | 'priceCoordinator'
  | 'batteryControl'
  | 'readContinuousBatteryPlan'
  | 'homeMembership'
  | 'homeRuntimeRead'
  | 'mainTracker'
  | 'getTrackerStore'
  | 'getUserdataDatabase'
  | 'observer'
  | 'surplusPool'
  | 'getLatestPlanSnapshotForUi'
  | 'getPowerCalibrationSnapshot'
  | 'refreshTargetDevicesSnapshot'
  | 'capacityGuard'
  | 'capacitySettingsStore'
  | 'deviceControlSettings'
  | 'getTimeZone'
  | 'getPvForecastSourceUiStatus'
  | 'steppedCommandStore'
  | 'powerFigures'
> & {
  readUserObjectiveStore(): UserObjectiveRepository;
  readonly gridTariffOwner: Pick<GridTariffOwner, 'readOptions'>;
  readDeviceDiagnosticConfiguration(deviceId: string): DeviceDiagnosticConfiguration;
  readSchedules(includeModePreparation?: boolean): SchedulesResponse;
  /** The battery owner's measured round-trip efficiency, offered beside the configured value. */
  readBatteryEfficiencyMeasurement(deviceId: string): BatteryEfficiencyMeasurement;
  /** The charger's learned maximum as the reachability owner holds it, for diagnostics. */
  readonly deviceControlHelpers: Pick<DeviceControlHelpers, 'describeTargetPowerReachability'>;
  readonly supportReports: Pick<SupportReportService, 'prepare' | 'get' | 'send'>;
  /** Which devices keep reporting another value after PELS sets them (`lib/executor/controlContest.ts`). */
  readonly controlContests: ControlContestReading;
  createModeTargetReadForUi(): (deviceId: string) => number | null;
  getModePrioritiesForUi(deviceIds: readonly string[]): ModePriorityOrder;
  readGoverningModeTargetC(deviceId: string): number | null;
  getSettingsUiManagedDevices(): DecoratedDeviceSnapshot[];
  refreshFlowConflictsForUi(): Promise<FlowConflictRefreshResult>;
  readChargingCurrentForUi(): Promise<ChargingCurrentRead[]>;
  saveChargingCurrentForUi(deviceId: string, body: unknown): Promise<void>;
  replacePowerTrackerForUi(nextState: PowerTrackerState): void;
  hasLiveMainMeterForControl(): boolean;
  readHardCapConfiguration(): SettingsUiHardCapConfigurationRead;
  /** Main's capacity scalars, read from its owner (`AppContext.capacity`). */
  getCapacityScalars(purpose?: CapacityScalarPurpose): CapacityScalarSettings;
  /** Main's month peak, read from its owner (`AppContext.capacity`). */
  getCurrentMonthCapacityPeak(nowMs?: number): CapacityMonthPeak;
  subscribeMeterMonthlyPeak(listener: () => void): () => void;
  readNorwayMonthlyCapacity(): NorwayMonthlyCapacityRead;
  readPowerHistoryRecovery(): import('../../packages/contracts/src/powerHistoryRecovery').PowerHistoryRecoveryRead;
  /** The devices PELS holds data for, and how the last request to clear some went (`lib/deviceData`). */
  readStoredDeviceData(): StoredDeviceDataRead;
  readonly norwayCapacityChoice: NorwayCapacityChoice;
  readPriceOptimizationSettings(): PriceOptimizationConfigMapRead;
  readPriceOptimizationSetup(): PriceOptimizationSetupRead;
  readPriceSetup(): PriceSetupRead;
  /** The export price in force, for diagnostics (`lib/price/exportPriceSetupRead.ts`). */
  readExportPriceSetup(): ExportPriceSetupRead;
  suggestPriceSetup(): Promise<PriceSetupSuggestion>;
  readPriceLevelSummary(): PriceLevelSummaryRead;
  previewDailyBudgetModel(settings: Partial<DailyBudgetModelSettings>): DailyBudgetModelPreviewResponse;
  applyDailyBudgetModel(settings: Partial<DailyBudgetModelSettings>): DailyBudgetUiRead;
  getDeviceDiagnosticsUiPayload(): SettingsUiDeviceDiagnosticsPayload;
  getDeviceLogUiPayload(): SettingsUiDeviceLogPayload;
  getWeatherAdvisorReadout(): Promise<WeatherAdvisorReadout>;
  createNewDeferredObjective(
    deviceId: string,
    candidate: DeferredObjectivePlanPreviewCandidate,
  ): NewSmartTaskWriteResult;
  cancelDeferredObjective(deviceId: string): CancelDeferredObjectiveOutcome;
  getApiStructuredLogger(): PinoLogger;
  /** The appliance owner's read for the settings UI; absent until the post-startup wiring runs it. */
  readAppliancesForUi(): SettingsUiAppliance[] | undefined;
};

/**
 * `homey.app` as the running PELS app, or `null` while the app is not wired.
 * The SDK types `homey.app` as always present; it is not, during the boot and
 * uninit windows the handle exists and `app` is undefined. This is the one
 * place that says so, and the one place that names the app's type.
 */
export const readPelsHost = (homey: { readonly app?: unknown } | undefined): PelsHost | null => {
  const app = homey?.app;
  return typeof app === 'object' && app !== null ? app as PelsHost : null;
};

export const requirePelsHost = (homey: { readonly app?: unknown }): PelsHost => {
  const host = readPelsHost(homey);
  if (host === null) throw new Error(API_STARTING_MESSAGE);
  return host;
};
