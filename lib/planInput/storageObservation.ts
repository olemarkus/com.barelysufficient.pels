import type { HomeBatteryControlCapability } from '../../packages/contracts/src/types';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { StorageDischargeObservation } from '../../packages/planner-types/src/storageDischarge';

/**
 * Discharge in one home, independent of control permission. A battery's
 * Bluetooth or cloud copy (`controlled_through_local_device`, the battery
 * owner's `readControlCapability`) is left out: its local device already
 * counts the same flow, and the copy often reports it late. Unavailability
 * cannot prove that a battery stopped: retain its accepted discharge until
 * replaced or removed from the roster, without releasing any larger held debit.
 */
export function projectStorageDischargeObservations(
  devices: readonly DeviceSurfaces[],
  readControlCapability: (deviceId: string) => HomeBatteryControlCapability | 'not_battery',
): ReadonlyMap<string, StorageDischargeObservation> {
  return new Map(devices.flatMap((device) => (
    device.batteryPower !== undefined && readControlCapability(device.id) !== 'controlled_through_local_device'
      ? [[device.id, {
        dischargeW: Math.max(0, -device.batteryPower.signedW),
        heldDischarge: device.available ? 'releasable' as const : 'reserved' as const,
      }] as const] : []
  )));
}
