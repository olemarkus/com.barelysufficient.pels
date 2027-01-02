import type { PelsHost } from '../../lib/app/pelsHost';
import { readInstalledAppVersions } from '../../lib/diagnostics/supportReportHomeyApps';
import { HomeyReportTransport, type HomeyReportRuntime } from '../../lib/diagnostics/homeyReportTransport';
import {
  SupportReportEvidenceSource, type SupportReportHomey, type SupportReportReads,
} from '../../lib/diagnostics/supportReportEvidence';
import { SupportReportService } from '../../lib/diagnostics/supportReportService';
import { readSmartTaskDeviceIds, readSmartTaskRuns } from '../../lib/diagnostics/supportReportSmartTasks';
import { createDeviceEventStore } from '../../lib/diagnostics/deviceEventStore';
import { createLogTailStore } from '../../lib/diagnostics/logTailStore';
import type { HeatingShadowCollector } from '../../lib/diagnostics/heatingShadowCollector';
import { type AppMemoryUsageSampler, captureAppMemorySnapshot } from '../../lib/diagnostics/appMemoryFootprint';
import { readSettingsSizes } from '../../lib/diagnostics/settingsSizes';
import { readStartupHeapSteps } from '../../lib/diagnostics/startupHeapSteps';
import { readUserdataTableSizes } from '../../lib/store/userdataTableSizes';
import type {
  UserObjectiveReader, ObjectiveSettingsStore,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { SmartTaskCycleRecord } from '../../lib/objectives/deferredObjectives/smartTaskCycleRecord';
import type { AppContext } from '../../lib/app/appContext';
import { readMainMeterSelection } from '../mainMeterSettings';
import { readHomeOperatingMode } from '../../lib/app/mainControlMode';
import { readPowerSourceChoice } from '../powerSourceChoice';
import { createHomeyWebApiGet } from '../homeyWebApi';
import { readHubCoordinates } from '../homeyLocationAdapter';
import { requireDeviceManager, requireHomeMembership, requirePlanService } from './contextGuards';

export type SupportReportApp = Pick<PelsHost,
  | 'deviceManager' | 'homeMembership' | 'planService' | 'homeRuntimeRead' | 'getDeviceLogUiPayload'
  | 'getLatestPlanSnapshotForUi' | 'getCapacityScalars' | 'capacityGuard'
  | 'getDailyBudgetUiPayload' | 'readPriceSetup' | 'readExportPriceSetup' | 'readContinuousBatteryPlan'
  | 'getPriceTimelineForUi' | 'getUserdataDatabase' | 'readSchedules' | 'mainTracker'
  | 'powerFigures' | 'getSettingsUiManagedDevices'>
  & Pick<PelsHost,
    'readDeviceDiagnosticConfiguration' | 'readPriceOptimizationSettings' | 'deviceControlHelpers'
    | 'deviceControlSettings'>
  & Pick<AppContext, 'deferredObjectiveActivePlanRecorder' | 'deferredObjectivePlanHistoryRecorder'>
  & { readUserObjectiveStore(): UserObjectiveReader };

// Each read reaches the app when a report is captured. A service that is not
// running yet throws its guard's error, which capture records as unavailable.
export const createSupportReportReads = (
  app: SupportReportApp,
  objectiveSettings: ObjectiveSettingsStore,
  readSmartTaskCycle: (deviceId: string) => SmartTaskCycleRecord | undefined,
  heatingShadow: Pick<HeatingShadowCollector, 'readDaily'>,
  appMemory: AppMemoryUsageSampler,
  readAppVersions: SupportReportReads['readInstalledAppVersions'],
  readSolarForecastDaily: SupportReportReads['readSolarForecastDaily'] = () => undefined,
): SupportReportReads => ({
  readDeviceDiagnosticConfiguration: app.readDeviceDiagnosticConfiguration,
  readPriceOptimizationSettings: app.readPriceOptimizationSettings,
  getDeviceSnapshot: (deviceId) => requireDeviceManager(app).getSnapshotByDeviceId(deviceId),
  getCarLinkChargerIdentities: () => requireDeviceManager(app).getCarLinkChargerIdentities(),
  getEvChargingCurrentDiagnostics: (deviceId, nowMs) => (
    requireDeviceManager(app).getEvChargingCurrentDiagnostics(deviceId, nowMs)),
  describeTargetPowerReachability: (deviceId) => app.deviceControlHelpers.describeTargetPowerReachability(deviceId),
  readChargingBreaksPreference: (deviceId) => app.deviceControlSettings.getChargingContinuityPreference(deviceId),
  readHomeyDevices: (collect) => requireDeviceManager(app).readDeviceInventory(collect),
  readInstalledAppVersions: readAppVersions,
  getHomeMembership: () => requireHomeMembership(app),
  getLatestDevicePlan: () => requirePlanService(app).getLatestPlanSnapshot(),
  readHome: (homeId) => app.homeRuntimeRead.readHome(homeId),
  getDeviceLogUiPayload: () => app.getDeviceLogUiPayload(),
  getLatestPlanSnapshotForUi: () => app.getLatestPlanSnapshotForUi(),
  getCapacityScalars: () => app.getCapacityScalars(),
  readOperatingMode: () => readHomeOperatingMode(objectiveSettings)?.mode ?? null,
  readPowerSourceChoice: () => readPowerSourceChoice(objectiveSettings),
  readMainMeterSelection: () => readMainMeterSelection(objectiveSettings),
  getPhaseReadingEvidence: () => ({
    reading: app.capacityGuard.phaseReadings.current(),
    meterCapabilityIds: app.capacityGuard.phaseReadings.meterCapabilityIds(),
  }),
  getDailyBudgetUiPayload: () => app.getDailyBudgetUiPayload(),
  readPriceSetup: () => app.readPriceSetup(),
  readExportPriceSetup: () => app.readExportPriceSetup(),
  readContinuousBatteryPlan: (deviceId) => app.readContinuousBatteryPlan(deviceId),
  getPriceTimelineForUi: () => app.getPriceTimelineForUi(),
  getCarLinkDiagnostics: (deviceId, capturedAtMs) => (
    requireDeviceManager(app).getCarLinkDiagnostics(deviceId, capturedAtMs)),
  readEvCarAssociationDiagnostics: () => app.deviceControlSettings.readEvCarAssociationDiagnostics(),
  readSmartTask: (deviceId) => {
    const read = app.readUserObjectiveStore().readGoal(deviceId);
    if (read.state === 'unavailable') throw new Error('Smart task settings are unavailable');
    if (read.state === 'none') return read;
    return {
      ...read,
      plan: app.deferredObjectiveActivePlanRecorder?.getActivePlan(deviceId),
      cycle: readSmartTaskCycle(deviceId),
    };
  },
  readSmartTaskDeviceIds: () => readSmartTaskDeviceIds(app.readUserObjectiveStore()),
  readSmartTaskRuns: () => {
    if (!app.deferredObjectivePlanHistoryRecorder) throw new Error('Smart task history is not running');
    return readSmartTaskRuns(app.deferredObjectivePlanHistoryRecorder);
  },
  readSchedules: () => {
    const read = app.readSchedules();
    if (!read.ok) throw new Error(read.error);
    return read.data;
  },
  readObjectiveProfiles: () => app.mainTracker.getState().objectiveProfiles,
  readSolarForecastDaily,
  readHeatingShadowDaily: (capturedAtMs) => heatingShadow.readDaily(capturedAtMs),
  readPowerFigureChecks: (nowMs) => (
    app.powerFigures.powerFigureChecks.readAll(app.getSettingsUiManagedDevices(), nowMs)
  ),
  readWriteAnswerTimes: (nowMs) => {
    const transport = requireDeviceManager(app);
    return transport.writeAnswerTimes.describe(nowMs, (id) => transport.getSnapshotByDeviceId(id)?.name ?? null);
  },
  readAppMemory: () => captureAppMemorySnapshot(appMemory),
  readUserdataTableSizes: () => readUserdataTableSizes(app.getUserdataDatabase()),
  readSettingsSizes: () => readSettingsSizes(objectiveSettings),
  readRetainedRawDevices: () => requireDeviceManager(app).describeRetainedRawDevices(),
  readStartupHeapSteps,
  // Built per capture: the database opens after the report service is constructed.
  readDeviceEvents: (deviceIds, fromMs, toMs) => (
    createDeviceEventStore(app.getUserdataDatabase()).read(deviceIds, fromMs, toMs)),
  readLogTail: (fromMs, toMs, maxBytes, selection) => (
    createLogTailStore(app.getUserdataDatabase()).read(fromMs, toMs, maxBytes, selection)),
});

export const createSupportReports = (
  homey: SupportReportHomey & HomeyReportRuntime & { settings: ObjectiveSettingsStore },
  app: SupportReportApp,
  readSmartTaskCycle: (deviceId: string) => SmartTaskCycleRecord | undefined,
  heatingShadow: Pick<HeatingShadowCollector, 'readDaily'>,
  appMemory: AppMemoryUsageSampler,
  readSolarForecastDaily: SupportReportReads['readSolarForecastDaily'],
): SupportReportService => new SupportReportService(
  new SupportReportEvidenceSource(
    createSupportReportReads(
      app, homey.settings, readSmartTaskCycle, heatingShadow, appMemory, () => readInstalledAppVersions(homey),
      readSolarForecastDaily,
    ),
    homey,
    createHomeyWebApiGet(),
  ),
  new HomeyReportTransport(homey),
  readHubCoordinates,
);
