import type { DeviceAdapter } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { readDeviceReportSettings } from '../deviceReportSettings';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import { HEATIT_CLEARED_READINGS } from './clearedReadings';

const TRM3 = 'homey:app:no.thermofloor:z-trm3';
const TEMP2 = 'homey:app:no.thermofloor:z-temp2';
const TRM6_DC = 'homey:app:no.thermofloor:z-trm6-dc';
const DRIVER_IDS = new Set([TRM3, TRM6_DC, 'homey:app:no.thermofloor:z-trm6', 'homey:app:no.thermofloor:z-trm7']);
const SENSOR_MODES = new Map([['0', 'F'], ['1', 'A'], ['2', 'AF'], ['3', 'A2'], ['4', 'A2F'], ['5', 'PWER']]);

function sensorMode(value: unknown, hasPowerRegulator: boolean): { value: string } | undefined {
  if (typeof value !== 'string' || (value === '5' && !hasPowerRegulator)) return undefined;
  const mode = SENSOR_MODES.get(value);
  return mode === undefined ? undefined : { value: mode };
}

function floorMinimum(value: unknown): { value: number; unit: '°C' } | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 50 && value <= 400
    ? { value: value / 10, unit: '°C' } : undefined;
}

export const heatitSettingsAdapter: Pick<DeviceAdapter, 'matches' | 'reportSettings'> = {
  matches: (device) => DRIVER_IDS.has(device.driverId.toLowerCase()),
  reportSettings: (device) => {
    const driver = device.driverId.toLowerCase();
    if (driver === TRM3) {
      return readDeviceReportSettings(device.settings, {
        Sensor_mode: (value) => sensorMode(value, false),
        Floor_minimum_temperature_limit_FLo: floorMinimum,
      });
    }
    return readDeviceReportSettings(device.settings, {
      sensor_mode: (value) => sensorMode(value, driver !== TRM6_DC),
      floor_sensor_min_temp_limit: floorMinimum,
    });
  },
};

/**
 * A Z-TRM3 regulating on its floor sensor returns to its floor minimum whenever
 * a lower target is written, while Homey still advertises the full range. PELS
 * reads that minimum as the lowest target, so it never asks for one the
 * thermostat will not keep.
 */
function projectFloorMinimum(device: HomeyDeviceLike): HomeyDeviceLike {
  const { Sensor_mode: mode, Floor_minimum_temperature_limit_FLo: limit } = device.settings;
  const minimum = sensorMode(mode, false)?.value === 'F' ? floorMinimum(limit)?.value : undefined;
  const target = device.capabilitiesObj.target_temperature;
  if (minimum === undefined || !target) return device;
  if (typeof target.min === 'number' && target.min >= minimum) return device;
  return {
    ...device,
    capabilitiesObj: { ...device.capabilitiesObj, target_temperature: { ...target, min: minimum } },
  };
}

export const heatitFloorThermostatAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId.toLowerCase() === TRM3,
  matchesCapabilities: () => false,
  clearedReadings: HEATIT_CLEARED_READINGS,
  projectRead: (device) => [projectFloorMinimum(device)],
};

/** Z-TEMP2: a standard thermostat, but for the target it clears while off. */
export const heatitRoomThermostatAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId.toLowerCase() === TEMP2,
  matchesCapabilities: () => false,
  clearedReadings: HEATIT_CLEARED_READINGS,
};

export { heatitTfThermostatAdapter } from './tfThermostat';
