import { isRestoreAdmissionHoldReason } from '../planContract/planDecisionSemantics';
import type { TaskDeliveryControl } from '../../packages/contracts/src/taskDelivery';
import type { DeviceExecutionState } from '../planContract/deviceExecutionState';
import type { DevicePlanDevice } from './planTypes';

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
