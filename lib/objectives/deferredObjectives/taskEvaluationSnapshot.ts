import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  resolveObjectiveDeviceInputs, withPermittedChargingEnvelopes, type ObjectiveDeviceInput, type ObjectiveDeviceSource,
} from '../types';
import { buildObjectiveDeviceExclusionPredicate } from './deviceExclusion';
import { taskPlanningPowerLimits } from './taskCapacityContext';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { collectBudgetOverlays } from './taskBudgetOverlay';
import type { TaskAllocationRoster } from './taskAllocationRoster';
import type { TaskEvaluationSnapshot, TaskEvaluationSource } from './taskEvaluationCoordinator';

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

type CapturedTaskInputs = Omit<TaskEvaluationSnapshot, 'allocationRoster' | 'preparationGoals'> & {
  preparation: ReturnType<TaskCaptureSource['readPreparationGoals']>;
  envelopes: ReturnType<TaskCaptureSource['getChargingPhaseEnvelopes']>;
};

/** Capture admits objective devices first. A preview never changes presence or starts a grace period. */
export const captureTaskInputs = (
  source: TaskCaptureSource,
  nowMs: number,
  devices: readonly ObjectiveDeviceSource[],
  settings: DeferredObjectiveRoster,
  dailyBudgetSnapshot: DailyBudgetUiPayload | null,
  operating = source.getOperatingMode(),
): CapturedTaskInputs => {
  if (operating === null) throw new Error('Main control mode is unavailable');
  const priceOnly = operating.mode === 'price_only';
  const limits = source.getCapacitySettings(nowMs);
  const timeZone = source.getTimeZone();
  const powerLimits = taskPlanningPowerLimits(limits, priceOnly);
  const envelopes = priceOnly ? new Map() : source.getChargingPhaseEnvelopes(nowMs);
  const futureDevices = withPermittedChargingEnvelopes(devices, envelopes);
  const objectiveDevices = resolveTaskDeviceInputs(source, futureDevices);
  const { objectiveProfiles, carObjectiveProfiles } = source.getPowerTracker();
  return {
    envelopes,
    priceBasis: priceOnly ? 'import' : 'planning',
    operatingGeneration: operating.generation,
    nativePriceRevision: priceOnly ? source.getNativeTaskPriceRevision() : undefined,
    nowMs,
    timeZone,
    devices: objectiveDevices,
    settings: priceOnly ? { objectivesByDeviceId: Object.fromEntries(
      Object.entries(settings.objectivesByDeviceId).map(([id, { rescue: _rescue, ...objective }]) => [id, objective]),
    ) } : settings,
    profiles: { objectiveProfiles, carObjectiveProfiles },
    preparation: source.readPreparationGoals(nowMs),
    budgetOverlays: priceOnly ? [] : collectBudgetOverlays(dailyBudgetSnapshot),
    tariffBackground: readTariffBackground(source, powerLimits, timeZone),
    priceOptimizationEnabled: source.getPriceOptimizationEnabled(),
    activePlans: source.getDeferredObjectiveActivePlans(),
    powerLimits,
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
  const { preparation: preparationGoals, envelopes: _envelopes, ...facts } = inputs;
  return { ...facts, preparationGoals, allocationRoster: roster.read(inputs.nowMs) };
};

/** Only the lifecycle and live decoration update the household roster. */
export const observeTaskEvaluationSnapshot = (
  source: Pick<TaskEvaluationSource, 'state' | 'resolveDeviceExclusion'>, inputs: CapturedTaskInputs,
): TaskEvaluationSnapshot => {
  const { state: { allocationRoster }, resolveDeviceExclusion } = source;
  const excluded = buildObjectiveDeviceExclusionPredicate(resolveDeviceExclusion);
  allocationRoster.observe(inputs.devices, inputs.nowMs, excluded);
  allocationRoster.retainObjectiveDeviceIds(new Set([
    ...Object.keys(inputs.settings.objectivesByDeviceId), ...(inputs.preparation?.keys() ?? []),
  ]));
  return readTaskEvaluationSnapshot(allocationRoster, inputs);
};
