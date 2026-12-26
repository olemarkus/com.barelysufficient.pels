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
import { NO_SHEDDING_OUTCOME, resolveSurplusCeilingStepId, type PlanEngineState } from './planState';
import { clampStepToMaximum, isSteppedLoadDevice } from './planSteppedLoad';
import { getSteppedLoadLowestActiveStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import { isMeteredPlanDevice } from './planMeteredDevice';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import type { DevicePlan, DevicePlanDevice, SteppedPlanDevice } from './planTypes';
import { resolveStandingHolds, standingReasonOutranksTask } from './shedding/standingHolds';
import { isStartPolicyHeldDevice } from './shedding/startPolicyHold';
import type { SheddingPlan } from './shedding/types';
import { buildPriceOnlyStoragePlan } from './battery/priceOnlyStorage';
import { resolveMeterlessSurplus, type MeterlessSurplus } from './meterlessSurplus';
import { resolveHighestStepWithinKw } from './surplusStepPricing';

type PriceOnlyPlanDeps = PlanDevicesDeps & Pick<
  PlanBuilderDeps, 'prepareTemperatureSetpoints' | 'inverterCurtailment' | 'getNetBeforeDevicesKw'
>;

/**
 * The devices a price plan holds off: the standing postures every build asks
 * (`resolveStandingHolds`) and the task's own holds. A posture reads only the
 * devices the owner handed to PELS here, so a device with no job stays as it is.
 */
function priceOnlyHolds(decoration: DeferredDecorationBundle, surplus: MeterlessSurplus): SheddingPlan {
  const { decisionsByDeviceId } = decoration;
  const controlled = decoration.admittedDevices.filter(device => (
    decisionsByDeviceId.get(device.id)?.control || followsSolar(device) || isStartPolicyHeldDevice(device)
  ));
  const standing = resolveStandingHolds(controlled, surplus.hold);
  const shedReasons = new Map<string, DeviceReason>(standing.reasonById);
  const shedSet = new Set<string>(standing.holdIds);
  for (const [id, decision] of decisionsByDeviceId) {
    const posture = shedReasons.get(id);
    if (decision.holdCause && !(posture && standingReasonOutranksTask(posture))) {
      shedReasons.set(id, deferredHoldReason(decision.holdCause));
    }
    if (decision.forceShed) shedSet.add(id);
  }
  return {
    shedSet, shedReasons,
    shedStepTargets: new Map(), storageSetpoints: new Map(),
    sheddingActive: false, guardInShortfall: false, outcome: NO_SHEDDING_OUTCOME,
    recoveredAtMs: null, unrelievedPhase: null, phaseExportExcessKw: 0, exportPhase: null,
  };
}

const followsSolar = (device: PlanInputDevice): boolean => (
  isMeteredPlanDevice(device) && !device.externalOffHoldActive
    && (device.surplusOnly === true || device.surplusTracking)
);

/**
 * Price plans own a thermostat target, the current task's device, a device on solar surplus,
 * or a device only PELS may start. They spend no household headroom.
 */
export function buildPriceOnlyPlan(
  devices: PlanInputDevice[], deps: PriceOnlyPlanDeps, state: PlanEngineState,
  prepare: (input: DeferredDecorationInput) => ChargingInstallationPlan, nowTs: number,
): DevicePlan | null {
  const operating = currentHomeOperatingMode();
  if (operating?.mode !== 'price_only') return null;
  const priceDevices = devices.map(device => ({ ...device, budgetExempt: false }));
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

/** 1 W of slack, so a booking written from a rung's own nameplate always buys that rung. */
const BOOKED_STEP_TOLERANCE_KW = 0.001;

function resolvePriceOnlyBookedStep(row: SteppedPlanDevice, bookedKw: number | undefined) {
  // An unpriced learning hour, or a booking below the floor, uses the lowest active setting.
  const fitting = bookedKw === undefined ? null : resolveHighestStepWithinKw(
    row.steppedLoadProfile, bookedKw + BOOKED_STEP_TOLERANCE_KW, { kind: 'ladder' },
  );
  return clampStepToMaximum(row, fitting ?? getSteppedLoadLowestActiveStep(row.steppedLoadProfile));
}

/** A device with no job this cycle stays as it is. */
const withoutPriceJob = (row: DevicePlanDevice): DevicePlanDevice => ({
  ...row, targetCommand: undefined, boostActive: false,
  control: { ...row.control, commandAuthority: false },
  ...(isTemperaturePlanDevice(row) && { plannedTarget: row.currentTarget }),
});

function decidePricePlan(
  deps: PriceOnlyPlanDeps, state: PlanEngineState, decoration: DeferredDecorationBundle,
  temperatureSetpoints: TemperatureSetpointsByDevice, generation: number, nowTs: number,
): DevicePlan {
  const { admittedDevices: devices, decisionsByDeviceId } = decoration;
  const selected = deps.getPriceOptimizationSettings();
  const surplus = resolveMeterlessSurplus(decoration, state, deps, nowTs);
  const solarIds = new Set(devices.filter(followsSolar).map(({ id }) => id));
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
    { devices, temperatureSetpoints, nowTs }, state, priceOnlyHolds(decoration, surplus), deps,
  );
  const stepped = rows.map(row => {
    // All deferred holds in a price-only plan come from the task. This also
    // tags its queued temperature writes for the manual-hold fence.
    if (row.plannedState === 'shed' && row.deferredHoldActive) return { ...row, nonCapacityHoldShed: true as const };
    const task = decisionsByDeviceId.get(row.id);
    if (!isSteppedLoadDevice(row) || row.plannedState !== 'keep' || !row.commandableNow) return row;
    if (task?.control !== 'planned' && !sharedCurrentWriters.has(row.id)) {
      // The rung the surplus pays for; absent for a device solar does not run.
      const solarStepId = resolveSurplusCeilingStepId(state, row.id);
      return solarStepId === undefined ? row : { ...row, desiredStepId: solarStepId, stepDownToRetire: undefined };
    }
    const desired = resolvePriceOnlyBookedStep(row, sharedCurrentWriters.get(row.id) ?? task?.bookedPowerKw);
    return { ...row, desiredStepId: desired?.id, stepDownToRetire: undefined };
  });
  const released = attachDeferredReleaseIntents(
    stepped, decisionsByDeviceId, true, deps.getShedBehavior, temperatureSetpoints,
  );
  const { planDevices } = finalizePlanDevices(released, temperatureSetpoints, new Set());
  const followsTemperature = (id: string) => selected[id]?.enabled === true || surplus.liftIds.has(id);
  const finalized = planDevices.map((row): DevicePlanDevice => {
    if (decisionsByDeviceId.get(row.id)?.control) {
      return { ...row, priceOnlyControl: 'task' };
    }
    if (sharedCurrentWriters.has(row.id)) {
      return { ...row, priceOnlyControl: 'shared_current', targetCommand: undefined };
    }
    if (solarIds.has(row.id)) return { ...row, priceOnlyControl: 'solar' };
    // Before the temperature job, which carries no on/off command.
    if (row.startPolicyHoldActive) return { ...row, priceOnlyControl: 'start_policy' };
    if (isTemperaturePlanDevice(row) && row.control.managed && followsTemperature(row.id)) {
      return { ...row, priceOnlyControl: 'temperature' };
    }
    return row.isBatteryOrSolar ? row : withoutPriceJob(row);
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
