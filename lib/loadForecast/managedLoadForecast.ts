import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import type { ManagedLoadForecast, ManagedLoadForecastSource } from '../ports/managedLoadForecast';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Persistence: the ordinary managed loads keep their accepted current draw for
 * every hour. A device without a measured reading adds nothing here; its draw
 * stays in the learned background, which subtracts only measured managed draw.
 */
function standingManagedKW(
  devices: readonly DeviceSurfaces[],
  taskDeviceIds: ReadonlySet<string>,
): number {
  return devices.reduce((total, device) => (
    device.managed && !device.isBatteryOrSolar && !taskDeviceIds.has(device.id) && hasObservedMeasuredPower(device)
      ? total + Math.max(0, device.measuredPowerKw)
      : total
  ), 0);
}

function persistenceForecast(standingKW: number): ManagedLoadForecast {
  return {
    energyKWh: (startMs, endMs) => standingKW * ((endMs - startMs) / HOUR_MS),
    drawKW: () => standingKW,
  };
}

/** The ordinary managed-load forecast. See `notes/managed-load-forecast.md`. */
export function createManagedLoadForecastSource(): ManagedLoadForecastSource {
  return {
    read: (devices, taskDeviceIds) => persistenceForecast(standingManagedKW(devices, taskDeviceIds)),
  };
}
