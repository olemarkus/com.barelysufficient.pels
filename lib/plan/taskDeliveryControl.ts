import { isRestoreAdmissionHoldReason } from '../planContract/planDecisionSemantics';
import type { TaskDeliveryControl } from '../../packages/contracts/src/taskDelivery';
import type { DeviceExecutionState } from '../planContract/deviceExecutionState';
import type { DevicePlan, DevicePlanDevice } from './planTypes';
import type { PlanServiceDeps } from './planServiceDeps';
import type { HeatingDemandObservation } from '../ports/heatingDemandObservation';
import { buildExecutionPlan } from './planExecutionProjection';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import { isSteppedLoadDevice } from './planSteppedLoad';
import { currentHomeOperatingMode } from './operatingModeDecisionScope';
import { MAIN_HOME_ID } from '../utils/settingsKeys';
import { addPerfDuration } from '../utils/perfCounters';

const RESTRICTIONS: Record<DevicePlanDevice['reason']['code'], TaskDeliveryControl> = {
  daily_budget: { kind: 'restricted', cause: 'budget_limited' },
  grid_import: { kind: 'restricted', cause: 'capacity_limited' },
  phase_limit: { kind: 'restricted', cause: 'capacity_limited' },
  capacity: { kind: 'restricted', cause: 'capacity_limited' },
  // PELS's own fail-closed decision with no measured room to admit anything:
  // the same restriction a `capacity` hold recorded before the meter outage had
  // a reason of its own. `observation_unavailable` is a DEVICE's observations,
  // not the whole-home meter's, so it would misattribute the miss.
  meter_silent: { kind: 'restricted', cause: 'capacity_limited' },
  // The same outage with no limit on: the device was left as it is. Off, it is
  // PELS that withholds the start for want of a measurement, as `meter_silent`;
  // on, it keeps delivering (`isRunningThroughMeterSilentHold`).
  meter_silent_hold: { kind: 'restricted', cause: 'capacity_limited' },
  shortfall: { kind: 'restricted', cause: 'capacity_limited' },
  hourly_budget: { kind: 'restricted', cause: 'capacity_limited' },
  end_of_hour_drain: { kind: 'restricted', cause: 'capacity_limited' },
  insufficient_headroom: { kind: 'restricted', cause: 'capacity_limited' },
  reserved_for_start: { kind: 'restricted', cause: 'priority_limited' },
  // The relay's own setup keeps it off: its maximum does not fit the limit.
  last_resort_above_limit: { kind: 'restricted', cause: 'device_limit' },
  swap_pending: { kind: 'restricted', cause: 'priority_limited' },
  swapped_out: { kind: 'restricted', cause: 'priority_limited' },
  activation_backoff: { kind: 'failed' },
  cooldown_shedding: { kind: 'pending' },
  cooldown_restore: { kind: 'pending' },
  meter_settling: { kind: 'pending' },
  restore_pending: { kind: 'pending' },
  restore_throttled: { kind: 'pending' },
  waiting_for_other_devices: { kind: 'pending' },
  startup_stabilization: { kind: 'pending' },
  neutral_startup_hold: { kind: 'pending' },
  shed_invariant: { kind: 'pending' },
  external_off_hold: { kind: 'uncontrolled' },
  awaiting_solar_surplus: { kind: 'uncontrolled' },
  awaiting_pels_start: { kind: 'uncontrolled' },
  // The owner's charge target holds the charger; no smart task is driving it.
  charge_target_reached: { kind: 'uncontrolled' },
  car_limit_reached: { kind: 'uncontrolled' },
  car_current_range_unavailable: { kind: 'restricted', cause: 'device_limit' },
  awaiting_battery_level: { kind: 'uncontrolled' },
  deferred_objective_avoid: { kind: 'uncontrolled' },
  deferred_objective_departure: { kind: 'uncontrolled' },
  deferred_objective_satisfied: { kind: 'uncontrolled' },
  deferred_objective_battery_discharge: { kind: 'uncontrolled' },
  deferred_objective_waiting_for_plan: { kind: 'uncontrolled' },
  inactive: { kind: 'no_decision' },
  keep: { kind: 'permitted' },
  restore_need: { kind: 'permitted' },
  capacity_control_off: { kind: 'permitted' },
};

const isRunningThroughRestoreHold = (
  device: DevicePlanDevice,
  execution: DeviceExecutionState,
): boolean => device.plannedState === 'keep'
  && execution.physicalState === 'on'
  && execution.desiredBinary !== 'off'
  && isRestoreAdmissionHoldReason(device.reason);

// Left on as it is by the silent-meter hold: it is delivering, nothing stops it.
const isRunningThroughMeterSilentHold = (
  device: DevicePlanDevice,
  execution: DeviceExecutionState,
): boolean => device.reason.code === 'meter_silent_hold'
  && device.plannedState === 'keep'
  && execution.physicalState === 'on';

/** The decision owner explains imposed ceilings even when a device remains on. */
export const resolveTaskDeliveryControl = (
  device: DevicePlanDevice,
  execution: DeviceExecutionState,
): TaskDeliveryControl => {
  if (execution.externalOffHeld || !device.control.commandAuthority) return { kind: 'uncontrolled' };
  if (!execution.available) return { kind: 'failed' };
  const axes = [execution.binaryProgress, execution.stepProgress, execution.targetProgress];
  if (axes.includes('pending')) return { kind: 'pending' };
  if (axes.includes('unmet')) return { kind: 'failed' };
  if (axes.includes('unobserved')) return { kind: 'pending' };
  if (isRunningThroughMeterSilentHold(device, execution)) return { kind: 'permitted' };
  const restriction = RESTRICTIONS[device.reason.code];
  // Restore admission can wait for the house meter while this device remains
  // on. The hold suppresses new intents; it does not interrupt delivery already
  // permitted by the kept posture. Actual axis transitions still win above.
  if (restriction.kind === 'pending' && isRunningThroughRestoreHold(device, execution)) {
    return { kind: 'permitted' };
  }
  if (restriction.kind !== 'permitted') return restriction;
  if (execution.desiredBinary === 'off') return { kind: 'uncontrolled' };
  if (axes.every((axis) => axis === 'undriven')) return { kind: 'uncontrolled' };
  return { kind: 'permitted' };
};

export function readTaskDeliveryControl(
  engine: PlanServiceDeps['planEngine'], plan: DevicePlan | null, deviceId: string,
): TaskDeliveryControl {
  const device = plan?.devices.find((candidate) => candidate.id === deviceId);
  if (!plan || !device) return { kind: 'no_decision' };
  const execution = engine.getDeviceExecutionStates(buildExecutionPlan(plan)).get(deviceId);
  // The device may leave the managed set after publication.
  return execution ? resolveTaskDeliveryControl(device, execution) : { kind: 'no_decision' };
}

function isCurrentHeatingPlan(plan: DevicePlan, deps: PlanServiceDeps): boolean {
  if (deps.homeId !== MAIN_HOME_ID) return true;
  const mode = currentHomeOperatingMode() ?? deps.readOperatingMode();
  return mode !== null && mode.generation === plan.meta.generation && mode.mode === plan.meta.operatingMode;
}

function hasSettledHeatingDelivery(execution: DeviceExecutionState | undefined): boolean {
  return execution?.available === true && !execution.externalOffHeld && execution.desiredBinary !== 'off'
    && execution.targetProgress === 'settled'
    && (execution.binaryProgress === 'settled' || execution.binaryProgress === 'undriven');
}

function allowsUnrestrictedHeat(device: DevicePlanDevice): boolean {
  return device.plannedState === 'keep' && !device.externalOffHoldActive
    && !device.manualTemperatureHold && !device.temporaryTemperatureActive && !device.deferredReleaseIntent
    && !device.pendingTargetCommand && !device.binaryCommandPending
    && RESTRICTIONS[device.reason.code].kind === 'permitted';
}

function permittedHeatingTarget(device: DevicePlanDevice, meta: DevicePlan['meta']): number | undefined {
  if (!isTemperaturePlanDevice(device) || isSteppedLoadDevice(device)
    || device.isEvCharger || device.isBatteryOrSolar || !device.control.managed
    || !allowsUnrestrictedHeat(device) || device.targetCommand?.purpose !== 'target_update') return undefined;
  if (meta.operatingMode === 'price_only') {
    if (device.priceOnlyControl !== 'temperature' && device.priceOnlyControl !== 'task') return undefined;
  } else if (!meta.powerIsMeasured || !device.control.commandAuthority) return undefined;
  return device.targetCommand.desired;
}

type PermittedHeating = Pick<HeatingDemandObservation, 'targetC' | 'coveredSinceMs'>;

/** The planner's own continuity across all published decisions, including between samples. */
export class HeatingDeliveryEvidence {
  private allowed = new Map<string, PermittedHeating>();
  private mode: DevicePlan['meta']['operatingMode'];
  private generation: number | undefined;

  publish(plan: DevicePlan, atMs: number, dryRun: boolean): void {
    const startedAt = performance.now();
    const sameMode = this.mode === plan.meta.operatingMode && this.generation === plan.meta.generation;
    const allowed = new Map<string, PermittedHeating>();
    if (!dryRun) {
      for (const device of plan.devices) {
        const targetC = permittedHeatingTarget(device, plan.meta);
        if (targetC === undefined) continue;
        const prior = sameMode ? this.allowed.get(device.id) : undefined;
        allowed.set(device.id, {
          targetC,
          coveredSinceMs: prior?.targetC === targetC ? prior.coveredSinceMs : atMs,
        });
      }
    }
    this.allowed = allowed;
    this.mode = plan.meta.operatingMode;
    this.generation = plan.meta.generation;
    addPerfDuration('heating_delivery_evidence_publish_ms', performance.now() - startedAt);
  }

  readForSample(
    plan: DevicePlan | null, deviceIds: ReadonlySet<string>, nowMs: number, deps: PlanServiceDeps,
  ): ReadonlyMap<string, HeatingDemandObservation> {
    const startedAt = performance.now();
    const observations = this.readSettledObservations(plan, deviceIds, nowMs, deps);
    addPerfDuration('heating_delivery_evidence_read_ms', performance.now() - startedAt);
    return observations;
  }

  private readSettledObservations(
    plan: DevicePlan | null, deviceIds: ReadonlySet<string>, nowMs: number, deps: PlanServiceDeps,
  ): ReadonlyMap<string, HeatingDemandObservation> {
    const observations = new Map<string, HeatingDemandObservation>();
    if (!plan || this.allowed.size === 0 || deviceIds.size === 0) return observations;
    if (deps.getCapacityDryRun()) {
      for (const id of this.allowed.keys()) this.interruptCoverage(id, nowMs);
      return observations;
    }
    const candidates = plan.devices.filter(({ id }) => {
      if (!deviceIds.has(id) || !this.allowed.has(id)) return false;
      const observation = deps.observed.getHeatingDemandObservation(id, nowMs);
      const accepted = observation && this.read(id, observation);
      if (!accepted || accepted.coveredSinceMs > nowMs) return false;
      observations.set(id, accepted);
      return true;
    });
    if (candidates.length === 0 || !isCurrentHeatingPlan(plan, deps)) return new Map();
    const states = deps.planEngine.getDeviceExecutionStates(buildExecutionPlan({ ...plan, devices: candidates }));
    for (const { id } of candidates) {
      if (hasSettledHeatingDelivery(states.get(id))) continue;
      this.interruptCoverage(id, nowMs);
      observations.delete(id);
    }
    return observations;
  }

  private interruptCoverage(deviceId: string, atMs: number): void {
    const permission = this.allowed.get(deviceId);
    if (permission && atMs > permission.coveredSinceMs) {
      this.allowed.set(deviceId, { ...permission, coveredSinceMs: atMs });
    }
  }

  read(deviceId: string, observation: HeatingDemandObservation): HeatingDemandObservation | undefined {
    const allowed = this.allowed.get(deviceId);
    if (!allowed || allowed.targetC !== observation.targetC) return undefined;
    return {
      ...observation,
      coveredSinceMs: Math.max(observation.coveredSinceMs, allowed.coveredSinceMs),
    };
  }
}
