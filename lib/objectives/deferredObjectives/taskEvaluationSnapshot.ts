import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveDeviceInputs, withPermittedChargingEnvelopes, type ObjectiveDeviceSource } from '../types';
import { buildObjectiveDeviceExclusionPredicate } from './deviceExclusion';
import { taskPlanningPowerLimits } from './taskCapacityContext';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { collectBudgetOverlays } from './taskBudgetOverlay';
import type { TaskAllocationRoster } from './taskAllocationRoster';
import type { TaskEvaluationSnapshot, TaskEvaluationSource } from './taskEvaluationCoordinator';

type TaskCaptureSource = Omit<TaskEvaluationSource, 'state'>;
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
  const objectiveDevices = resolveObjectiveDeviceInputs(futureDevices, source.getThermalDirection).map((device) => {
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
  const { preparation, envelopes: _envelopes, ...facts } = inputs;
  const preparationGoals = preparation === 'legacy' ? undefined : preparation;
  return { ...facts, preparationGoals, allocationRoster: roster.read(inputs.nowMs) };
};

/** Only the lifecycle and live decoration update the household roster. */
export const observeTaskEvaluationSnapshot = (
  source: Pick<TaskEvaluationSource, 'state' | 'resolveDeviceExclusion'>, inputs: CapturedTaskInputs,
): TaskEvaluationSnapshot => {
  const { state: { allocationRoster }, resolveDeviceExclusion } = source;
  const excluded = buildObjectiveDeviceExclusionPredicate(resolveDeviceExclusion);
  allocationRoster.observe(inputs.devices, inputs.nowMs, excluded);
  const goals = inputs.preparation === 'legacy' ? undefined : inputs.preparation;
  allocationRoster.retainObjectiveDeviceIds(new Set([
    ...Object.keys(inputs.settings.objectivesByDeviceId), ...(goals?.keys() ?? []),
  ]));
  return readTaskEvaluationSnapshot(allocationRoster, inputs);
};
