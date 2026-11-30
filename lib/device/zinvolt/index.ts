import type { DeviceAdapter, HomeBatteryBinding } from '../deviceAdapter';
import { isDeviceOfApp, STANDARD_HOME_BATTERY_BINDING } from '../homeBatteryBinding';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import { readFirmwareVersion } from '../firmwareVersion';

/*
 * Zinvolt (`com.zinvolt`, drivers `base`, `core` and `power`). PELS claims
 * `target_power_mode` = `homey` and writes signed `target_power` in 10 W
 * steps, positive for charging.
 *
 * A 0 W hold under PELS uses 10 W to keep `target_power_mode` at `homey`.
 * The exact zero in a hand-back is accepted from 1.2.1 and immediately
 * reports `INACTIVE`. Claiming a battery with a saved zero can also report
 * `INACTIVE` until the setpoint lands. If that setpoint fails after the claim,
 * PELS hands the battery back. An owed hand-back treats `INACTIVE` as the
 * idle state before restoration, so it keeps retrying the recorded mode.
 */
const ZINVOLT_APP_ID = 'com.zinvolt';

/** The app rounds `target_power` to 10 W, so 10 W is the smallest value it does not read as 0. */
const ZINVOLT_HOLD_W = 10;

const ZINVOLT_BINDING: HomeBatteryBinding = {
  ...STANDARD_HOME_BATTERY_BINDING,
  zeroSetpointW: ZINVOLT_HOLD_W,
  releaseZeroMode: 'INACTIVE',
};

// The device can group identical module readings, including unknown versions.
const readZinvoltFirmware = (value: unknown): string | undefined => {
  const version = readFirmwareVersion(value);
  return version && !/^-(?: \(\d+×\))?$/u.test(version) ? version : undefined;
};

export const zinvoltAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => isDeviceOfApp(device, ZINVOLT_APP_ID),
  homeBatteryBinding: () => ZINVOLT_BINDING,
  firmwareVersions: (device): Readonly<Record<string, string>> => {
    const inverter = readZinvoltFirmware(device.settings.firmware_inverter);
    const ems = readZinvoltFirmware(device.settings.firmware_ems);
    const batteryModules = readZinvoltFirmware(device.settings.firmware_batteries);
    return {
      ...(inverter === undefined ? {} : { inverter }),
      ...(ems === undefined ? {} : { ems }),
      ...(batteryModules === undefined ? {} : { batteryModules }),
    };
  },
};
