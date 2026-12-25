import type { DeviceAdapter } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// The Namron Z-Wave thermostat 16A (`net.filllip-namron`, driver `4512757`).
const DRIVER_ID = 'homey:app:net.filllip-namron:4512757';
const TARGET = 'target_temperature';

/**
 * The thermostat's lowest configurable setpoint limit is 0.5 °C, while Homey
 * advertises 0 to 40 °C, and the thermostat uses 0 for off. A reported target
 * below 0.5 °C is therefore no setpoint it holds: the read contract withholds
 * it and the last accepted target stays until a valid report arrives.
 */
const LOWEST_TARGET_C = 0.5;

const isHeldTarget = (value: unknown): boolean => (
  typeof value === 'number' && Number.isFinite(value) && value >= LOWEST_TARGET_C
);

/** PELS never plans or writes a target below the lowest one the thermostat holds. */
function projectLowestTarget(device: HomeyDeviceLike): HomeyDeviceLike {
  const target = device.capabilitiesObj[TARGET];
  if (!target || (typeof target.min === 'number' && target.min >= LOWEST_TARGET_C)) return device;
  return {
    ...device,
    capabilitiesObj: { ...device.capabilitiesObj, [TARGET]: { ...target, min: LOWEST_TARGET_C } },
  };
}

export const namronThermostatAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId.trim().toLowerCase() === DRIVER_ID,
  matchesCapabilities: () => false,
  readRules: () => ({ [TARGET]: isHeldTarget }),
  projectRead: (device) => [projectLowestTarget(device)],
};
