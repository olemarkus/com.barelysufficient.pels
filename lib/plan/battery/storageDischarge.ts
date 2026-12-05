import type { StorageDischargeObservation } from '../../../packages/planner-types/src/storageDischarge';
import { hasStorageInput } from '../../ports/storagePlanInput';
import type { StorageLeverState } from '../planState';
import type { PlanInputDevice } from '../planTypes';
import { storageDischargeOnMeterW } from './storagePowerBasis';

/**
 * Stored energy never becomes solar surplus, including an unread held discharge. A battery's discharge is what the
 * meter may already show of it (`storageDischargeOnMeterW`): its report can lag a discharge the meter exports.
 */
export function resolveStorageDischargeW(
  observations: ReadonlyMap<string, StorageDischargeObservation>,
  levers: Readonly<Record<string, StorageLeverState>>,
  devices: readonly PlanInputDevice[],
  sampledAtMs: number,
): number {
  const observed = new Map(devices.flatMap((device) => (
    hasStorageInput(device) && device.storage.reading === 'observed' ? [[device.id, device.storage] as const] : [])));
  let dischargeW = 0;
  for (const [deviceId, observation] of observations) {
    const storage = observed.get(deviceId);
    const observedW = storage ? storageDischargeOnMeterW(storage, sampledAtMs) : observation.dischargeW;
    const heldW = observation.heldDischarge === 'reserved' ? -(levers[deviceId]?.setpointW ?? 0) : 0;
    dischargeW += Math.max(observedW, heldW);
  }
  // A missing reading does not prove that a held discharge (including a sale)
  // stopped. Reserve it until observed again or its hold is released.
  for (const [deviceId, lever] of Object.entries(levers)) {
    if (!observations.has(deviceId)) dischargeW += Math.max(0, -lever.setpointW);
  }
  return dischargeW;
}

/**
 * Discharge of the other batteries, W, at which a battery is offered no surplus
 * to charge. Below this, the discharge is idle noise in the batteries' reports.
 */
export const STORAGE_DISCHARGE_STOPS_SURPLUS_CHARGE_W = 200;

/**
 * What a battery is offered to charge from, W, given the surplus left at its
 * turn and the other batteries' discharge. Charging one battery while another
 * discharges only moves stored energy between them through the grid and loses
 * some on the way, so it is offered nothing then (at most 0): the discharging
 * battery's cover steps down on the meter instead, and this one charges once
 * that discharge stops. Its own discharge does not count, so a battery can turn
 * straight from covering the house to storing solar.
 */
export const chargeOfferW = (availableW: number, othersDischargeW: number): number => (
  othersDischargeW >= STORAGE_DISCHARGE_STOPS_SURPLUS_CHARGE_W ? Math.min(0, availableW) : availableW
);
