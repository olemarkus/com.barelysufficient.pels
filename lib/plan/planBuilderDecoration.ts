/**
 * Deferred-objective (smart-task) decoration helpers sliced out of
 * `planBuilder.ts`. The identity bundle is the no-smart-task fallback; the
 * release-intent attach resolves requested releases into the posture this plan
 * commands. Execution consumes that decision without reading policy.
 */
import type { DevicePlanDevice, PlanInputDevice, ShedBehavior } from './planTypes';
import { isBinaryPlanDevice } from './planBinaryDevice';
import { isSteppedLoadDevice } from './planSteppedLoad';
import { getSteppedLoadStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import type {
  TemperatureSetpoints, TemperatureSetpointsByDevice,
} from '../../packages/planner-types/src/temperatureSetpoints';
import type { ShedReleasePosture } from '../planContract/releaseIntent';
import type { MeasuredPower } from './planContext';
import { getDebugEmitter } from '../logging/logger';
import { PLAN_REASON_CODES, type DeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import type {
  DeferredDecorationBundle,
  DeferredDecorationInput,
  DeferredDeviceDecision,
} from '../../packages/planner-types/src/deferredDecoration';

// No-smart-task fallback: pass the device list through untouched. Used when no
// decoration controller is wired (e.g. unit tests), keeping the planner free of
// any lib/objectives dependency.
export function buildIdentityDecorationBundle(devices: PlanInputDevice[]): DeferredDecorationBundle {
  return { admittedDevices: devices, decisionsByDeviceId: new Map(), evTaskBooking: 'not_booked' };
}

/**
 * The decoration seam a home with no smart tasks binds: the identity bundle,
 * in the seam's own shape. A meter area is capacity-only by scope (multi-home
 * v1 defers smart tasks per home), so it names this rather than leaving the
 * member off its `HomeScope` — "no smart tasks here" is a thing a home says,
 * not a hole in its wiring that the builder happens to paper over.
 */
export function decorateWithoutDeferredObjectives(input: DeferredDecorationInput): DeferredDecorationBundle {
  return buildIdentityDecorationBundle(input.devices);
}

export { ChargingInstallationPlan } from './chargingInstallationPlan';

const emitPlanDebug = getDebugEmitter('plan', 'plan');

/** Capture measured sheds before posture holds, swaps or task admission change the decision. */
export function readIndependentCapacitySheds(
  shedReasons: ReadonlyMap<string, DeviceReason>,
  power: MeasuredPower,
  decoration: DeferredDecorationBundle,
): ReadonlyMap<string, DeviceReason['code']> | undefined {
  if (decoration.authorityValidUntilMs === undefined || !power.physicalLimitBreached) return undefined;
  const independent = new Map<string, DeviceReason['code']>();
  for (const [id, { code }] of shedReasons) {
    if (decoration.decisionsByDeviceId.get(id)?.lentAuthority) continue;
    if ((code === PLAN_REASON_CODES.gridImport && power.gridBreached)
      || (code === PLAN_REASON_CODES.capacity && power.capacityBreached)) {
      independent.set(id, code);
    }
  }
  return independent;
}

export function markIndependentCapacitySheds(
  devices: DevicePlanDevice[],
  independentSheds: ReadonlyMap<string, DeviceReason['code']> | undefined,
): DevicePlanDevice[] {
  if (!independentSheds?.size) return devices;
  return devices.map((device) => (
    device.plannedState === 'shed' && !device.nonCapacityHoldShed
      && device.temperatureGoalControl !== 'borrowed' && independentSheds.get(device.id) === device.reason.code
      ? { ...device, independentCapacityReduction: true as const }
      : device
  ));
}

/**
 * `binaryRestoreAllowed` is the seam between the two passes: `binary_restore`
 * is the only intent that drives a positive (turn-on) command, so it rides only
 * a MEASURED cycle's plan — the silent-meter pass passes `false`, and the
 * executor's own gate (`executablePlanProjection.ts`) reads the meta's signal
 * for the same reason. `binary_release` and `shed_release` are negative
 * commands and ride either plan.
 */
export function attachDeferredReleaseIntents(
  planDevices: DevicePlanDevice[],
  decisionsByDeviceId: ReadonlyMap<string, Pick<DeferredDeviceDecision, 'releaseIntent'>>,
  binaryRestoreAllowed: boolean,
  getShedBehavior: (deviceId: string) => ShedBehavior,
  setpoints: TemperatureSetpointsByDevice,
): DevicePlanDevice[] {
  if (decisionsByDeviceId.size === 0) return planDevices;
  return planDevices.map((device) => {
    const deferredReleaseIntent = decisionsByDeviceId.get(device.id)?.releaseIntent;
    if (!deferredReleaseIntent) return device;
    if (deferredReleaseIntent === 'binary_restore' && !binaryRestoreAllowed) return device;
    if (deferredReleaseIntent !== 'shed_release') {
      return { ...device, deferredReleaseIntent: { kind: deferredReleaseIntent } };
    }
    const posture = resolveShedReleasePosture(device, setpoints.get(device.id), getShedBehavior);
    return posture ? { ...device, deferredReleaseIntent: { kind: 'shed_release', posture } } : device;
  });
}

/** The idle-task lane commands the same accepted setpoint as the ordinary lane. */
function resolveShedReleasePosture(
  device: DevicePlanDevice,
  setpoints: TemperatureSetpoints | undefined,
  getShedBehavior: (deviceId: string) => ShedBehavior,
): ShedReleasePosture | undefined {
  const resolved = setpoints?.shed;
  if (resolved?.action === 'set_temperature') {
    return setpoints?.targetCommandUnavailable ? undefined : { kind: 'target_value', target: resolved.limitC };
  }
  const behavior = resolved ?? getShedBehavior(device.id);
  if (behavior.action === 'turn_off' || isBinaryPlanDevice(device)) return { kind: 'binary_off' };
  if (isSteppedLoadDevice(device) && device.releaseShedStepId
    && getSteppedLoadStep(device.steppedLoadProfile, device.releaseShedStepId)) {
    return { kind: 'step', stepId: device.releaseShedStepId };
  }
  emitPlanDebug({
    event: 'shed_release_skipped',
    reasonCode: 'no_producer_step_target',
    deviceId: device.id,
    deviceName: device.name,
    releaseShedStepId: device.releaseShedStepId ?? null,
  });
  return undefined;
}
