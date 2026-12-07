import type { DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveDeviceInputs, withPermittedChargingEnvelopes, type ObjectiveDeviceSource } from '../types';
import { buildObjectiveDeviceExclusionPredicate } from './deviceExclusion';
import { taskPlanningPowerLimits } from './taskCapacityContext';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import type { TaskEvaluationLane, TaskEvaluationSnapshot, TaskEvaluationSource } from './taskEvaluationCoordinator';

// One cycle's snapshot: the lane supplies the clock, its device roster, the
// objective roster it read and the daily-budget overlay; the source supplies the
// rest of the household as it stands now.
export const buildTaskEvaluationSnapshot = (
  source: TaskEvaluationSource,
  nowMs: number,
  devices: readonly ObjectiveDeviceSource[],
  settings: DeferredObjectiveRoster,
  dailyBudgetSnapshot: DailyBudgetUiPayload | null,
  lane: TaskEvaluationLane,
  operating = source.getOperatingMode?.(),
): TaskEvaluationSnapshot => {
  if (operating === null) throw new Error('Main control mode is unavailable');
  const priceOnly = operating?.mode === 'price_only';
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
      ...(source.getChargingPhaseControl ? { chargingPhaseControl: source.getChargingPhaseControl(device.id) } : {}),
    };
  });
  if (lane.kind !== 'preview') {
    source.allocationRoster.observe(
      objectiveDevices, nowMs, buildObjectiveDeviceExclusionPredicate(source.resolveDeviceExclusion),
    );
    source.allocationRoster.retainObjectiveDeviceIds(new Set(Object.keys(settings.objectivesByDeviceId)));
  }
  return {
    priceBasis: priceOnly ? 'import' : 'planning',
    operatingGeneration: operating?.generation,
    nativePriceRevision: priceOnly ? source.getNativeTaskPriceRevision?.() : undefined,
    allocationRoster: source.allocationRoster.read(nowMs),
    nowMs,
    timeZone,
    devices: objectiveDevices,
    settings: priceOnly ? { objectivesByDeviceId: Object.fromEntries(
      Object.entries(settings.objectivesByDeviceId).map(([id, { rescue: _rescue, ...objective }]) => [id, objective]),
    ) } : settings,
    powerTracker: source.getPowerTracker(),
    dailyBudgetSnapshot: priceOnly ? null : dailyBudgetSnapshot,
    tariffBackground: readTariffBackground(source, powerLimits, timeZone),
    priceOptimizationEnabled: source.getPriceOptimizationEnabled(),
    activePlans: source.getDeferredObjectiveActivePlans(),
    powerLimits,
    hasSolarProduction: !priceOnly && source.hasSolarProduction(),
  };
};

const readTariffBackground = (source: TaskEvaluationSource, limits: ScheduledPowerLimits, timeZone: string) => (
  limits.tariffSchedule === undefined ? undefined : {
    timeZone,
    grossKwhByHour: Array.from({ length: 24 }, (_, hour) => source.getGrossBackgroundKwh(hour)),
  }
);
