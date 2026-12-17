import { UNAVAILABLE_USER_OBJECTIVES } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { PhaseReadingTracker } from '../../lib/power/phaseReading';
import { PhaseFootprintLearner } from '../../lib/phaseFootprint/phaseFootprintLearner';
import { deviceControlSettingsFixture } from './deviceControlSettingsFixture';
import { HardCapShortfallLog } from '../../lib/power/hardCapShortfallLog';
import { PhasePeakLog } from '../../lib/power/phasePeakLog';
import { vi } from 'vitest';
import type { PelsHost } from '../../lib/app/pelsHost';
import type { SteppedCommandStore } from '../../lib/executor/steppedCommandStore';
import type { FlowBackedDeviceState } from '../../lib/device/flowBackedDeviceState';
import { partialDouble } from './partialDouble';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import { createEmptyPowerCalibrationSnapshot } from '../../lib/device/devicePowerCalibration';
import { NO_PRICE_SOURCE_PAYLOADS } from '../../setup/settingsUiApi';
import { createFixturePriorityQuery } from './modePriorityFixtures';
import { observedDeviceReadsDouble } from './observedDeviceReadsDouble';
import { testLogger } from '../utils/testLogger';

const notWired = (member: string) => (): never => {
  throw new Error(`pelsHostDouble: ${member} is not wired in this fixture`);
};

/**
 * The running app as `homey.app` carries it, for a fixture that only cares
 * about a few members: the members it provides win, and every other member is
 * an inert default — nothing measured, nothing stored, every optional service
 * handle absent, and a command that throws if a spec reaches it unprepared.
 *
 * The defaults sit on the double's PROTOTYPE, and the fixture's own property
 * descriptors are copied onto it rather than spread, so a fixture's getters (a
 * `powerTracker` a spec reassigns) stay live.
 */
export const pelsHostDouble = <T extends object>(fixture: T): T & PelsHost => {
  const defaults: PelsHost = {
    readUserObjectiveStore: () => UNAVAILABLE_USER_OBJECTIVES,
    hasLiveMainMeterForControl: () => false,
    readNorwayMonthlyCapacity: () => ({ state: 'hidden' }),
    readPowerHistoryRecovery: () => ({ state: 'idle' }),
    norwayCapacityChoice: partialDouble<PelsHost['norwayCapacityChoice']>({
      readState: () => ({ state: 'normal' }),
      readOutcome: () => ({ state: 'idle' }),
    }),
    readSchedules: () => ({ ok: false, error: 'Schedules are unavailable for this home.' }),
    deviceControlHelpers: { describeTargetPowerReachability: () => ({ kind: 'unconfigured', savedConfig: false }) },
    supportReports: {
      prepare: notWired('supportReports.prepare'),
      get: notWired('supportReports.get'),
      send: notWired('supportReports.send'),
    },
    getTaskPricePeriodsForUi: () => [],
    log: vi.fn(),
    error: vi.fn(),
    planStatuses: createPlanStatusRegistry(),
    deviceManager: undefined,
    controlContests: { contestedControl: () => undefined },
    steppedCommandStore: partialDouble<SteppedCommandStore>({ isLevelUnconfirmed: () => false }),
    flowBacked: partialDouble<FlowBackedDeviceState>({
      convertTypedPowerFigures: () => undefined,
      powerFigureChecks: partialDouble<FlowBackedDeviceState['powerFigureChecks']>({
        read: () => undefined, readAll: () => [],
      }),
      meterResponseTimings: partialDouble<FlowBackedDeviceState['meterResponseTimings']>({
        commandDispatched: () => undefined, commandSettled: () => undefined, commandFailed: () => undefined,
        readAll: () => [],
      }),
    }),
    planService: undefined,
    priceCoordinator: undefined,
    batteryControl: undefined,
    deyeDischargeHold: {
      status: () => ({ connection: 'none', enabled: false, offered: false, state: 'disabled' }),
      save: notWired('deyeDischargeHold.save'),
      disable: notWired('deyeDischargeHold.disable'),
      acknowledge: notWired('deyeDischargeHold.acknowledge'),
    },
    readContinuousBatteryPlan: notWired('readContinuousBatteryPlan'),
    readBatteryEfficiencyMeasurement: notWired('readBatteryEfficiencyMeasurement'),
    homeMembership: undefined,
    homeRuntimeRead: { readHome: () => ({ state: 'unavailable' }) },
    powerTracker: {},
    getTrackerStore: notWired('getTrackerStore'),
    getUserdataDatabase: notWired('getUserdataDatabase'),
    observer: observedDeviceReadsDouble(),
    surplusPool: { isReachable: () => false, havePanelsStopped: () => false },
    getLatestPlanSnapshotForUi: () => null,
    getPowerCalibrationSnapshot: () => createEmptyPowerCalibrationSnapshot(),
    refreshTargetDevicesSnapshot: async () => undefined,
    getCapacityScalars: notWired('getCapacityScalars'),
    capacityGuard: {
      phaseReadings: new PhaseReadingTracker(), phaseLearner: new PhaseFootprintLearner(), phasePeaks: new PhasePeakLog(),
      shortfallLog: new HardCapShortfallLog(),
    } as unknown as PelsHost['capacityGuard'],
    deviceControlSettings: deviceControlSettingsFixture(),
    capacitySettingsStore: {
      mainFuse: () => ({ kind: 'off' }), tariffStatus: () => ({ kind: 'none' }),
    } as unknown as PelsHost['capacitySettingsStore'],
    gridTariffOwner: {
      readOptions: async () => ({ kind: 'unavailable', reason: 'directory' }),
    },
    getCurrentMonthCapacityPeak: () => ({ state: 'no_completed_quarter' }),
    getPriceSourcePayloadsForUi: () => NO_PRICE_SOURCE_PAYLOADS,
    getPvForecastSourceUiStatus: () => ({ kind: 'unknown' }),
    getHomeyPriceFormulaUiStatus: () => ({ kind: 'unknown' }),
    getPowerhourSourceUiStatus: () => ({ kind: 'unknown' }),
    getModePrioritiesForUi: createFixturePriorityQuery(),
    readDeviceDiagnosticConfiguration: notWired('readDeviceDiagnosticConfiguration'),
    readGoverningModeTargetC: () => null,
    getSettingsUiManagedDevices: () => [],
    refreshFlowConflictsForUi: notWired('refreshFlowConflictsForUi'),
    readChargingCurrentForUi: notWired('readChargingCurrentForUi'),
    saveChargingCurrentForUi: notWired('saveChargingCurrentForUi'),
    replacePowerTrackerForUi: notWired('replacePowerTrackerForUi'),
    readHardCapConfiguration: () => ({ state: 'unavailable' }),
    readPriceOptimizationSettings: () => ({ state: 'resolved', settings: {} }),
    readPriceOptimizationSetup: () => ({ state: 'unavailable' }),
    readPriceSetup: () => ({ state: 'unavailable' }),
    readExportPriceSetup: () => ({ state: 'unavailable' }),
    suggestPriceSetup: async () => ({ gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'none' } }),
    readPriceLevelSummary: () => ({ state: 'unavailable' }),
    previewDailyBudgetModel: notWired('previewDailyBudgetModel'),
    applyDailyBudgetModel: notWired('applyDailyBudgetModel'),
    getDeviceDiagnosticsUiPayload: () => ({ generatedAt: 0, windowDays: 21, diagnosticsByDeviceId: {} }),
    getDeviceLogUiPayload: () => ({ version: 2, entries: [], retentionDays: 7, maxEntriesPerDevice: 100, maxEntries: 1000, persistence: 'stored' }),
    getWeatherAdvisorReadout: async () => ({ kind: 'inactive' }),
    createDeferredObjective: notWired('createDeferredObjective'),
    createNewDeferredObjective: notWired('createNewDeferredObjective'),
    cancelDeferredObjective: notWired('cancelDeferredObjective'),
    getApiStructuredLogger: () => testLogger,
    getCreateSmartTaskCandidateDevices: () => ({ state: 'unavailable' }),
    resolveSmartTaskHomeScope: () => 'unavailable',
    previewDeferredObjectivePlan: notWired('previewDeferredObjectivePlan'),
    previewSmartTaskQuickTargets: notWired('previewSmartTaskQuickTargets'),
    getStarvedRescueDevices: () => [],
    getLimitedNotListedDevices: () => [],
    previewStarvationRescuePlan: notWired('previewStarvationRescuePlan'),
    rescueDeviceWithBudgetExemption: notWired('rescueDeviceWithBudgetExemption'),
    getDailyBudgetUiPayload: () => ({ kind: 'unavailable' }),
    getCombinedPricesForUi: () => null,
    getPriceTimelineForUi: () => ({ state: 'unavailable', reason: 'no_prices' }),
    getDeferredObjectiveActivePlansUiPayload: () => null,
    getDeferredObjectivePlanHistoryRecentUiPayload: () => ({ version: 1, entriesByDeviceId: {} }),
    getDeferredObjectivePlanHistoryUiPayload: () => ({ version: 1, entriesByDeviceId: {} }),
    getUiPickerDevices: () => [],
  };
  return Object.defineProperties(
    Object.create(defaults) as T & PelsHost,
    Object.getOwnPropertyDescriptors(fixture),
  );
};
