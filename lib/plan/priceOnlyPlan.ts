import { currentHomeOperatingMode } from './operatingModeDecisionScope';
import type { ChargingInstallationPlan } from './chargingInstallationPlan';
import type { PlanInputDevice } from './planTypes';
import type { TemperatureSetpointsByDevice } from '../../packages/planner-types/src/temperatureSetpoints';
import type {
  DeferredDecorationBundle, DeferredDecorationInput,
} from '../../packages/planner-types/src/deferredDecoration';
import type { DeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import type { PlanBuilderDeps } from './planBuilderDeps';
import { attachDeferredReleaseIntents } from './planBuilderDecoration';
import { buildInitialPlanDevices, type PlanDevicesDeps } from './planDevices';
import { finalizePlanDevices } from './planReasonsValidation';
import { deferredHoldReason } from './planReasons';
import { NO_SHEDDING_OUTCOME, type PlanEngineState } from './planState';
import { clampStepToMaximum, isSteppedLoadDevice } from './planSteppedLoad';
import { getSteppedLoadLowestActiveStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import type { DevicePlan, DevicePlanDevice, SteppedPlanDevice } from './planTypes';
import { resolveChargeTargetHold } from './shedding/chargeTargetHold';
import { resolveCarCurrentRangeHold } from './shedding/carCurrentRangeHold';
import type { SheddingPlan } from './shedding/types';
import { buildPriceOnlyStoragePlan } from './battery/priceOnlyStorage';

type PriceOnlyPlanDeps = PlanDevicesDeps & Pick<PlanBuilderDeps, 'prepareTemperatureSetpoints' | 'inverterCurtailment'>;

function taskHolds(decoration: DeferredDecorationBundle): SheddingPlan {
  const shedReasons = new Map<string, DeviceReason>();
  for (const [id, cause] of decoration.deferredHoldCauseByDeviceId) shedReasons.set(id, deferredHoldReason(cause));
  const taskDevices = decoration.admittedDevices.filter(device => decoration.admittedDeviceIds.has(device.id)
    || decoration.chargeTargetTaskHoldIds?.has(device.id));
  const chargeTarget = resolveChargeTargetHold(taskDevices);
  const carRange = resolveCarCurrentRangeHold(taskDevices);
  for (const [id, reason] of chargeTarget.reasonById) shedReasons.set(id, reason);
  for (const [id, reason] of carRange.reasonById) shedReasons.set(id, reason);
  return {
    shedSet: new Set([...decoration.forceShedSet, ...chargeTarget.holdIds, ...carRange.holdIds]), shedReasons,
    shedStepTargets: new Map(), storageSetpoints: new Map(),
    sheddingActive: false, guardInShortfall: false, outcome: NO_SHEDDING_OUTCOME,
    recoveredAtMs: null, unrelievedPhase: null, phaseExportExcessKw: 0, exportPhase: null,
  };
}

/** Price plans own a thermostat target or the current task's device. They spend no household headroom. */
export function buildPriceOnlyPlan(
  devices: PlanInputDevice[], deps: PriceOnlyPlanDeps, state: PlanEngineState,
  prepare: (input: DeferredDecorationInput) => ChargingInstallationPlan, nowTs: number,
): DevicePlan | null {
  const operating = currentHomeOperatingMode();
  if (operating?.mode !== 'price_only') return null;
  const priceDevices = devices.map(({ surplusOnly: _solarOnly, ...device }) => ({
    ...device, surplusTracking: false, budgetExempt: false,
  }));
  const temperature = deps.prepareTemperatureSetpoints(priceDevices);
  const installations = prepare({
    devices: priceDevices, nowTs, dailyBudgetSnapshot: null, storageDischargeObservations: new Map(),
    temperatureHolds: temperature.holds,
  });
  const decoration = installations.forCapacity();
  const plan = decidePricePlan(
    deps, state, decoration, temperature.resolveSetpoints(decoration.admittedDevices), operating.generation, nowTs,
  );
  return installations.withSwitches(plan);
}

function resolvePriceOnlyBookedStep(row: SteppedPlanDevice, bookedKw: number | undefined) {
  // An unpriced learning hour uses the lowest active setting from the accepted ladder.
  let desired = getSteppedLoadLowestActiveStep(row.steppedLoadProfile);
  if (bookedKw === undefined) return clampStepToMaximum(row, desired);
  const maximumW = bookedKw * 1000 + 1;
  for (const step of row.steppedLoadProfile.steps) {
    if (step.planningPowerW > (desired?.planningPowerW ?? 0) && step.planningPowerW <= maximumW) desired = step;
  }
  return clampStepToMaximum(row, desired);
}

function decidePricePlan(
  deps: PriceOnlyPlanDeps, state: PlanEngineState, decoration: DeferredDecorationBundle,
  temperatureSetpoints: TemperatureSetpointsByDevice, generation: number, nowTs: number,
): DevicePlan {
  const devices = decoration.admittedDevices;
  const selected = deps.getPriceOptimizationSettings();
  const sharedCurrentWriters = new Set<string>();
  const bookedPower = new Map(decoration.bookedPowerKwByDeviceId);
  for (const device of devices) {
    const installation = device.controlAdapter?.chargingInstallation;
    if (installation && decoration.drivingDeviceIds.has(device.id)) {
      sharedCurrentWriters.add(installation.mainId);
      const kw = decoration.bookedPowerKwByDeviceId?.get(device.id);
      if (kw !== undefined) {
        bookedPower.set(installation.mainId, Math.max(kw, bookedPower.get(installation.mainId) ?? 0));
      }
    }
  }
  const rows = buildInitialPlanDevices(
    { devices, temperatureSetpoints, nowTs }, state, taskHolds(decoration), deps, false,
  );
  const stepped = rows.map(row => {
    // All deferred holds in a price-only plan come from the task. This also
    // tags its queued temperature writes for the manual-hold fence.
    if (row.plannedState === 'shed' && row.deferredHoldActive) return { ...row, nonCapacityHoldShed: true as const };
    if (!isSteppedLoadDevice(row) || row.plannedState !== 'keep' || !row.commandableNow
      || (!decoration.drivingDeviceIds.has(row.id) && !sharedCurrentWriters.has(row.id))) return row;
    const desired = resolvePriceOnlyBookedStep(row, bookedPower.get(row.id));
    return { ...row, desiredStepId: desired?.id, stepDownToRetire: undefined };
  });
  const released = attachDeferredReleaseIntents(
    stepped, decoration.deferredReleaseIntentByDeviceId, true, deps.getShedBehavior, temperatureSetpoints,
  );
  const { planDevices } = finalizePlanDevices(released, temperatureSetpoints, new Set());
  const finalized = planDevices.map((row): DevicePlanDevice => {
    if (decoration.admittedDeviceIds.has(row.id) || decoration.chargeTargetTaskHoldIds?.has(row.id)) {
      return { ...row, priceOnlyControl: 'task' };
    }
    if (sharedCurrentWriters.has(row.id)) {
      return { ...row, priceOnlyControl: 'shared_current', targetCommand: undefined };
    }
    if (isTemperaturePlanDevice(row) && row.control.managed && selected[row.id]?.enabled) {
      return { ...row, priceOnlyControl: 'temperature' };
    }
    if (row.isBatteryOrSolar) return row;
    return { ...row, targetCommand: undefined, boostActive: false,
      control: { ...row.control, commandAuthority: false },
      ...(isTemperaturePlanDevice(row) && { plannedTarget: row.currentTarget }) };
  });
  return {
    meta: { operatingMode: 'price_only', generation, powerIsMeasured: false },
    ...buildPriceOnlyStoragePlan(finalized, devices, state, nowTs),
    inverterDecisions: deps.inverterCurtailment.releaseAll(),
    ...(decoration.authorityValidUntilMs !== undefined
      ? { authorityValidUntilMs: decoration.authorityValidUntilMs } : {}),
    chargingPhaseDecisions: state.chargingPhaseCycle.decisions().filter(decision => decision.kind === 'release'),
    ...(decoration.evTaskBooking === 'booked' ? { activeEvTask: true } : {}),
  };
}
