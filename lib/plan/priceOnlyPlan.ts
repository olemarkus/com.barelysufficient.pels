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
  const { decisionsByDeviceId } = decoration;
  const shedReasons = new Map<string, DeviceReason>();
  const shedSet = new Set<string>();
  for (const [id, decision] of decisionsByDeviceId) {
    if (decision.holdCause) shedReasons.set(id, deferredHoldReason(decision.holdCause));
    if (decision.forceShed) shedSet.add(id);
  }
  const taskDevices = decoration.admittedDevices.filter(device => decisionsByDeviceId.get(device.id)?.control);
  const chargeTarget = resolveChargeTargetHold(taskDevices);
  const carRange = resolveCarCurrentRangeHold(taskDevices);
  for (const [id, reason] of chargeTarget.reasonById) shedReasons.set(id, reason);
  for (const [id, reason] of carRange.reasonById) shedReasons.set(id, reason);
  for (const id of chargeTarget.holdIds) shedSet.add(id);
  for (const id of carRange.holdIds) shedSet.add(id);
  return {
    shedSet, shedReasons,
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
  const { admittedDevices: devices, decisionsByDeviceId } = decoration;
  const selected = deps.getPriceOptimizationSettings();
  const sharedCurrentWriters = new Map<string, number | undefined>();
  for (const device of devices) {
    const installation = device.controlAdapter?.chargingInstallation;
    const decision = decisionsByDeviceId.get(device.id);
    if (!installation || decision?.control !== 'planned') continue;
    const { mainId } = installation;
    const existing = sharedCurrentWriters.get(mainId) ?? decisionsByDeviceId.get(mainId)?.bookedPowerKw;
    const kw = decision.bookedPowerKw;
    sharedCurrentWriters.set(mainId, kw === undefined ? existing : Math.max(kw, existing ?? 0));
  }
  const rows = buildInitialPlanDevices(
    { devices, temperatureSetpoints, nowTs }, state, taskHolds(decoration), deps, false,
  );
  const stepped = rows.map(row => {
    // All deferred holds in a price-only plan come from the task. This also
    // tags its queued temperature writes for the manual-hold fence.
    if (row.plannedState === 'shed' && row.deferredHoldActive) return { ...row, nonCapacityHoldShed: true as const };
    const task = decisionsByDeviceId.get(row.id);
    if (!isSteppedLoadDevice(row) || row.plannedState !== 'keep' || !row.commandableNow
      || (task?.control !== 'planned' && !sharedCurrentWriters.has(row.id))) return row;
    const desired = resolvePriceOnlyBookedStep(row, sharedCurrentWriters.get(row.id) ?? task?.bookedPowerKw);
    return { ...row, desiredStepId: desired?.id, stepDownToRetire: undefined };
  });
  const released = attachDeferredReleaseIntents(
    stepped, decisionsByDeviceId, true, deps.getShedBehavior, temperatureSetpoints,
  );
  const { planDevices } = finalizePlanDevices(released, temperatureSetpoints, new Set());
  const finalized = planDevices.map((row): DevicePlanDevice => {
    if (decisionsByDeviceId.get(row.id)?.control) {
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
