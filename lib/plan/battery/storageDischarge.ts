import type { StorageDischargeObservation } from '../../../packages/planner-types/src/storageDischarge';
import { hasStorageInput } from '../../ports/storagePlanInput';
import type { StorageLeverState } from '../planState';
import type { PlanInputDevice } from '../planTypes';
import { meterStoragePowerW } from './storagePowerBasis';

/**
 * Stored energy never becomes solar surplus, including an unread held discharge. A battery's discharge is what
 * the meter sample counts of it (`meterStoragePowerW`): its report can lag a discharge the meter already exports.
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
    const observedW = storage ? Math.max(0, -meterStoragePowerW(storage, sampledAtMs)) : observation.dischargeW;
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
