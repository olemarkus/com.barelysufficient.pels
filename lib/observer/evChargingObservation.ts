import type {
  EvObservedProbe, MeasuredPowerObservedProbe, ObservedDeviceState,
} from '../../packages/contracts/src/types';
import { isEvObserved } from '../../packages/shared-domain/src/evObservedState';
import {
  isEvDevice, isEvPlugStateIdle, isEvSessionInactive, type EvDeviceIdentity,
} from '../../packages/shared-domain/src/evPlugState';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';

/** Ignore charger standby draw. Only direct power evidence establishes charging. */
const EV_CHARGING_THRESHOLD_KW = 0.5;

type EvChargingObservationInput = EvDeviceIdentity & Pick<ObservedDeviceState, 'available'>
  & EvObservedProbe & MeasuredPowerObservedProbe;

/**
 * Physical EV charging, independent of management or command authority. A
 * contradictory session report at or after the power reading supersedes it;
 * neither observation expires just because time passes.
 */
export function isObservedEvCharging(device: EvChargingObservationInput): boolean {
  if (!isEvDevice(device) || !device.available || !hasObservedMeasuredPower(device)
    || !device.measuredPowerIsDirectMeasurement || device.measuredPowerKw < EV_CHARGING_THRESHOLD_KW) return false;
  if (!isEvObserved(device) || device.evChargingStateObservedAtMs === undefined
    || device.measuredPowerObservedAtMs === undefined
    || device.evChargingStateObservedAtMs < device.measuredPowerObservedAtMs) return true;

  const state = device.evChargingState;
  return !isEvSessionInactive(state) && !isEvPlugStateIdle(state) && state !== 'plugged_in_paused';
}
