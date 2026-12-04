import type { HomeBatteryControlCapability } from '../../packages/contracts/src/types';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { StorageDischargeObservation } from '../../packages/planner-types/src/storageDischarge';
import { countedBatteries } from '../battery/batteryCopies';

/**
 * Discharge in one home, independent of control permission, from the
 * batteries whose power counts (`countedBatteries`: a Bluetooth or cloud copy
 * is left out while a local device reports the same flow). Unavailability
 * cannot prove that a battery stopped: retain its accepted discharge until
 * replaced or removed from the roster, without releasing any larger held debit.
 */
export function projectStorageDischargeObservations(
  devices: readonly DeviceSurfaces[],
  readControlCapability: (deviceId: string) => HomeBatteryControlCapability | 'not_battery',
): ReadonlyMap<string, StorageDischargeObservation> {
  const reporting = devices.filter((device) => device.batteryPower !== undefined);
  return new Map(countedBatteries(reporting, readControlCapability).flatMap((device) => (
    device.batteryPower !== undefined
      ? [[device.id, {
        dischargeW: Math.max(0, -device.batteryPower.signedW),
        heldDischarge: device.available ? 'releasable' as const : 'reserved' as const,
      }] as const] : []
  )));
}
