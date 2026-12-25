import type { HomeyDeviceLike } from '../utils/types';
import type { CapabilityRoute } from './deviceAdapter';

/**
 * Shared by the appliance integrations (`homeConnect/`, `electroluxAeg/`).
 *
 * An appliance's `onoff` is its machine power: off ends a program, and on is
 * not a program start. PELS never admits it as a binary control, so the
 * integration reads it under a read-only name of PELS's own
 * (`DeviceAdapter.projectRead`), where a live report of it goes too
 * (`DeviceAdapter.routeReport`).
 */
export const APPLIANCE_MACHINE_POWER = 'pels_appliance_machine_power';

export function readMachinePowerApart(device: HomeyDeviceLike): HomeyDeviceLike {
  if (!device.capabilities.includes('onoff') && !Object.hasOwn(device.capabilitiesObj, 'onoff')) return device;
  const { onoff, ...capabilitiesObj } = device.capabilitiesObj;
  return {
    ...device,
    capabilities: device.capabilities.map((id) => (id === 'onoff' ? APPLIANCE_MACHINE_POWER : id)),
    capabilitiesObj: onoff === undefined ? capabilitiesObj
      : { ...capabilitiesObj, [APPLIANCE_MACHINE_POWER]: { ...onoff, id: APPLIANCE_MACHINE_POWER, setable: false } },
  };
}

export function routeMachinePower(device: HomeyDeviceLike, capabilityId: string, value: unknown): CapabilityRoute {
  const routed = capabilityId === 'onoff' ? APPLIANCE_MACHINE_POWER : capabilityId;
  return { deviceId: device.id, capabilityId: routed, value };
}

/**
 * One capability's value from an accepted read, or `undefined` when the read
 * contract withheld it or the device never had it: unreadable, not absent.
 */
export function acceptedValue(device: HomeyDeviceLike, capabilityId: string): { value: unknown } | undefined {
  const entry = device.capabilitiesObj[capabilityId];
  return entry === undefined ? undefined : { value: entry.value };
}
