import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  resolveObjectiveDeviceInputs, withPermittedChargingEnvelopes,
  type ObjectiveDeviceInput, type ObjectiveDeviceSource, type TaskDeviceSource,
} from '../types';
import { createDrawsBetweenBookings, createEverydayControl, type EverydayControl } from './admission';
import { buildObjectiveDeviceExclusionPredicate } from './deviceExclusion';
import { taskPlanningPowerLimits } from './taskCapacityContext';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { collectBudgetOverlays } from './taskBudgetOverlay';
import type { TaskAllocationRoster } from './taskAllocationRoster';
import type { TaskEvaluationSource } from './taskEvaluationCoordinator';
import type { TaskAllocationSnapshot, TaskEvaluationSnapshot } from './taskEvaluationInputs';

type TaskCaptureSource = Omit<TaskEvaluationSource, 'state'>;

/**
 * The Smart task input of each metered device in `devices`
 * (`resolveObjectiveDeviceInputs`); a charger also carries its car's usable
 * battery capacity (the linked car's setting, else the charger's) and its
 * charging-phase control.
 */
export const resolveTaskDeviceInputs = (
  source: Pick<TaskCaptureSource, 'getThermalDirection' | 'evSmartTaskSettings' | 'getChargingPhaseControl'>,
  devices: readonly ObjectiveDeviceSource[],
): ObjectiveDeviceInput[] => resolveObjectiveDeviceInputs(devices, source.getThermalDirection).map((device) => {
  if (!device.isEvCharger) return device;
  const carId = device.associatedCar?.carId;
  const carCapacity = carId === undefined ? undefined : source.evSmartTaskSettings(carId)?.usableBatteryKWh;
  const usableEvBatteryKWh = carCapacity ?? source.evSmartTaskSettings(device.id)?.usableBatteryKWh;
  return {
    ...device,
    ...(usableEvBatteryKWh === undefined ? {} : { usableEvBatteryKWh }),
    chargingPhaseControl: source.getChargingPhaseControl(device.id),
  };
});

type CapturedTaskAllocation = Omit<TaskAllocationSnapshot, 'allocationRoster'> & {
  envelopes: ReturnType<TaskCaptureSource['getChargingPhaseEnvelopes']>;
};

type CapturedTaskInputs = CapturedTaskAllocation & Omit<TaskEvaluationSnapshot, keyof TaskAllocationSnapshot> & {
  everyday: EverydayControl;
};

export type TaskAllocationSource = Pick<TaskCaptureSource,
  'getCapacitySettings' | 'getChargingPhaseEnvelopes' | 'getThermalDirection' | 'evSmartTaskSettings'
  | 'getChargingPhaseControl' | 'getPowerTracker' | 'getNativeTaskPriceRevision' | 'readPreparationGoals'
  | 'getDeferredObjectiveActivePlans'>;

/** Once per read, capture the device and goal facts that validate physical commitments. */
export const captureTaskAllocationInputs = (
  source: TaskAllocationSource,
  nowMs: number,
  devices: readonly ObjectiveDeviceSource[],
  settings: DeferredObjectiveRoster,
  operating: NonNullable<ReturnType<TaskCaptureSource['getOperatingMode']>>,
): CapturedTaskAllocation => {
  const priceOnly = operating.mode === 'price_only';
  const envelopes = priceOnly ? new Map() : source.getChargingPhaseEnvelopes(nowMs);
  const futureDevices = withPermittedChargingEnvelopes(devices, envelopes);
  const objectiveDevices = resolveTaskDeviceInputs(source, futureDevices);
  const { objectiveProfiles, carObjectiveProfiles } = source.getPowerTracker();
  return {
    envelopes,
    powerLimits: taskPlanningPowerLimits(source.getCapacitySettings(nowMs), priceOnly),
    operatingGeneration: operating.generation,
    nativePriceRevision: priceOnly ? source.getNativeTaskPriceRevision() : undefined,
    nowMs,
    devices: objectiveDevices,
    settings: priceOnly ? { objectivesByDeviceId: Object.fromEntries(
      Object.entries(settings.objectivesByDeviceId).map(([id, { rescue: _rescue, ...objective }]) => [id, objective]),
    ) } : settings,
    profiles: { objectiveProfiles, carObjectiveProfiles },
    preparationGoals: source.readPreparationGoals(nowMs),
    activePlans: source.getDeferredObjectiveActivePlans(),
  };
};

/** Capture admits objective devices first. A preview never changes presence or starts a grace period. */
export const captureTaskInputs = (
  source: TaskCaptureSource,
  nowMs: number,
  devices: readonly TaskDeviceSource[],
  settings: DeferredObjectiveRoster,
  dailyBudgetSnapshot: DailyBudgetUiPayload | null,
  operating = source.getOperatingMode(),
): CapturedTaskInputs => {
  if (operating === null) throw new Error('Main control mode is unavailable');
  const allocation = captureTaskAllocationInputs(source, nowMs, devices, settings, operating);
  const priceOnly = operating.mode === 'price_only';
  const timeZone = source.getTimeZone();
  const everyday = createEverydayControl(operating.mode, source.taskAddsModeDemand);
  return {
    ...allocation,
    everyday,
    drawsBetweenBookings: createDrawsBetweenBookings(everyday, devices),
    priceBasis: priceOnly ? 'import' : 'planning',
    timeZone,
    budgetOverlays: priceOnly ? [] : collectBudgetOverlays(dailyBudgetSnapshot),
    tariffBackground: readTariffBackground(source, allocation.powerLimits, timeZone),
    priceOptimizationEnabled: source.getPriceOptimizationEnabled(),
    hasSolarProduction: !priceOnly && source.hasSolarProduction(),
  };
};

const readTariffBackground = (source: TaskCaptureSource, limits: ScheduledPowerLimits, timeZone: string) => (
  limits.tariffSchedule === undefined ? undefined : {
    timeZone,
    grossKwhByHour: Array.from({ length: 24 }, (_, hour) => source.getGrossBackgroundKwh(hour)),
  }
);

export const readTaskEvaluationSnapshot = (
  roster: Pick<TaskAllocationRoster, 'read'>, inputs: CapturedTaskInputs,
): TaskEvaluationSnapshot => {
  const { envelopes: _envelopes, everyday: _everyday, ...facts } = inputs;
  return { ...facts, allocationRoster: roster.read(inputs.nowMs) };
};

/** Only the lifecycle and live decoration update the household roster. */
export const observeTaskEvaluationSnapshot = (
  source: Pick<TaskEvaluationSource, 'state' | 'resolveDeviceExclusion'>, inputs: CapturedTaskInputs,
): TaskEvaluationSnapshot => {
  const { state: { allocationRoster }, resolveDeviceExclusion } = source;
  const excluded = buildObjectiveDeviceExclusionPredicate(resolveDeviceExclusion);
  allocationRoster.observe(inputs.devices, inputs.nowMs, excluded);
  allocationRoster.retainObjectiveDeviceIds(new Set([
    ...Object.keys(inputs.settings.objectivesByDeviceId), ...(inputs.preparationGoals?.keys() ?? []),
  ]));
  return readTaskEvaluationSnapshot(allocationRoster, inputs);
};
