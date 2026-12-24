import { asUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { HomeyDeviceLike } from '../utils/types';
import type { HomeyEnergyMeterEntry } from '../../packages/contracts/src/settingsUi/power';
import type { DeviceTransportPort } from './deviceTransport';
import { fetchLiveMeterItems } from './transport/managerFetch';
import { isPelsInsightsDevice } from './pelsInsightsDevice';
import { isPickableMeterItem, resolveDeviceClassKey } from './transport/managerHelpers';

// A device Homey Energy could list with watts once it is ready: a meter among them, for all this read shows.
const couldMeter = (device: HomeyDeviceLike): boolean => (
  asUnknownRecord(device.energyObj)?.cumulative === true
    || device.capabilities.some((id) => id.startsWith('measure_power') || id.startsWith('meter_power'))
);

/**
 * Resolve meter-picker entries from Homey's live report and device inventory.
 * Read failures reject instead of presenting an empty picker. A cumulative
 * meter absent from the inventory remains identifiable by its report ID.
 * Homey also lists PELS Insights there, as a sensor without watts. It shows
 * what PELS reads from the meter, so it is never one itself.
 * A report listing nothing is a home without a meter only when no device could
 * be one. Homey Energy also serves it while it warms up after a reboot, so with
 * a metering device in the inventory it is no answer yet.
 */
export async function readHomeyEnergyMeters(
  transport: Pick<DeviceTransportPort, 'readDeviceInventory'>,
): Promise<HomeyEnergyMeterEntry[]> {
  const items = await fetchLiveMeterItems();
  const needed = new Set(items.map((item) => item.id));
  const meters = await transport.readDeviceInventory(async (devices) => {
    const candidates = new Map<string, { name: string; deviceClass: string }>();
    let hasDevice = false;
    let meteringDevice = false;
    for await (const device of devices) {
      hasDevice = true;
      if (isPelsInsightsDevice(device)) continue;
      meteringDevice ||= couldMeter(device);
      if (needed.has(device.id)) {
        candidates.set(device.id, { name: device.name, deviceClass: resolveDeviceClassKey(device) ?? device.class });
      }
    }
    return { hasDevice, meteringDevice, candidates };
  });
  if (items.length === 0) {
    if (meters.meteringDevice) throw new Error('Homey Energy live report lists no devices yet');
    return [];
  }
  if (!meters.hasDevice) throw new Error('Homey device list unavailable');
  return items
    .filter((item) => isPickableMeterItem({
      isCumulativeItem: item.type === 'cumulative',
      deviceClass: meters.candidates.get(item.id)?.deviceClass,
    }))
    .map((item) => ({ id: item.id, name: meters.candidates.get(item.id)?.name ?? item.id }));
}
