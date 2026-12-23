import { MockDevice } from '../mocks/homey';

export const MARSTEK_CLAIM_VALUES = ['homey', 'anti_feed', 'trade_mode', 'manual'] as const;

/**
 * A Marstek-like home battery at the SDK boundary: Homey's signed
 * `target_power` (W, negative discharges) taken over through
 * `target_power_mode` = `homey`. Every value is dated, as Homey dates them.
 */
export const buildSetpointBatteryDevice = (params: {
  id: string;
  claimValue: string;
  targetPowerW?: number;
  stepW?: number;
  excludeW?: number;
}): MockDevice => {
  const device = new MockDevice(
    params.id,
    'Marstek Venus',
    ['measure_battery', 'measure_power', 'target_power', 'target_power_mode'],
    'battery',
  );
  device.setDriverIdentity({ driverId: 'homey:app:com.marstek:venus' });
  device.setCapabilityMetadata('target_power', {
    setable: true,
    min: -2500,
    max: 2500,
    step: params.stepW ?? 1,
    units: 'W',
    ...(params.excludeW !== undefined ? { excludeMin: -params.excludeW, excludeMax: params.excludeW } : {}),
  });
  device.setCapabilityMetadata('target_power_mode', {
    setable: true,
    values: MARSTEK_CLAIM_VALUES.map((id) => ({ id })),
  });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', params.targetPowerW ?? 0, quiet);
  device.setActualCapabilityValue('target_power', params.targetPowerW ?? 0, quiet);
  device.setActualCapabilityValue('target_power_mode', params.claimValue, quiet);
  return device;
};

export const SESSY_CONTROL_STRATEGIES = [
  'POWER_STRATEGY_API', 'POWER_STRATEGY_NOM', 'POWER_STRATEGY_ROI', 'POWER_STRATEGY_ECO',
  'POWER_STRATEGY_SESSY_CONNECT', 'POWER_STRATEGY_IDLE',
] as const;

/**
 * A Sessy at the SDK boundary, as nl.sessy declares it: `target_power` with no
 * min, max or step, taken over through `control_strategy` =
 * `POWER_STRATEGY_API`.
 */
export const buildSessyBatteryDevice = (params: { id: string; strategy: string }): MockDevice => {
  const device = new MockDevice(
    params.id,
    'Sessy',
    ['measure_battery', 'measure_power', 'target_power', 'control_strategy'],
    'battery',
  );
  device.setDriverIdentity({ driverId: 'homey:app:nl.sessy:sessy' });
  device.setCapabilityMetadata('target_power', { setable: true, units: 'W' });
  device.setCapabilityMetadata('control_strategy', {
    setable: true,
    values: SESSY_CONTROL_STRATEGIES.map((id) => ({ id })),
  });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', 0, quiet);
  device.setActualCapabilityValue('target_power', 0, quiet);
  device.setActualCapabilityValue('control_strategy', params.strategy, quiet);
  return device;
};

export const ANKER_SOLIX_MODES = [
  'homey', 'self_consumption', 'tou_mode', 'custom_mode', 'smart_mode', 'dynamic_pricing',
] as const;

/**
 * An Anker SOLIX at the SDK boundary, as com.anker.solix 1.1.0 declares it:
 * its own `target_power` where a positive value DISCHARGES (±10000 W, step
 * 100), taken over through `target_power_mode` = `homey`. Its `measure_power`
 * is Homey's sign, positive charging.
 */
export const buildAnkerSolixBatteryDevice = (params: { id: string; mode: string; measurePowerW?: number }): MockDevice => {
  const device = new MockDevice(
    params.id,
    'Anker SOLIX',
    ['measure_battery', 'measure_power', 'target_power', 'target_power_mode'],
    'battery',
  );
  device.setDriverIdentity({ driverId: 'homey:app:com.anker.solix:battery' });
  device.setCapabilityMetadata('target_power', { setable: true, min: -10000, max: 10000, step: 100, units: 'W' });
  device.setCapabilityMetadata('target_power_mode', {
    setable: true,
    values: ANKER_SOLIX_MODES.map((id) => ({ id })),
  });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', params.measurePowerW ?? 0, quiet);
  device.setActualCapabilityValue('target_power', 0, quiet);
  device.setActualCapabilityValue('target_power_mode', params.mode, quiet);
  return device;
};

export const ZINVOLT_MODES = ['homey', 'INACTIVE', 'SELF_USE', 'DYNAMIC', 'FEED'] as const;

/**
 * A Zinvolt at the SDK boundary, as com.zinvolt 1.2.1 declares its `power`
 * driver: Homey's signed `target_power` (-800..2000 W, step 10) taken over
 * through `target_power_mode` = `homey`. The app maps an exact 0 W setpoint
 * onto its own `INACTIVE` mode; a spec emulates that echo where it matters.
 */
export const buildZinvoltBatteryDevice = (params: { id: string; mode: string }): MockDevice => {
  const device = new MockDevice(
    params.id,
    'Zinvolt',
    ['measure_battery', 'measure_power', 'target_power', 'target_power_mode'],
    'battery',
  );
  device.setDriverIdentity({ driverId: 'homey:app:com.zinvolt:power' });
  device.setCapabilityMetadata('target_power', { setable: true, min: -800, max: 2000, step: 10, units: 'W' });
  device.setCapabilityMetadata('target_power_mode', {
    setable: true,
    values: ZINVOLT_MODES.map((id) => ({ id })),
  });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', 0, quiet);
  device.setActualCapabilityValue('target_power', 0, quiet);
  device.setActualCapabilityValue('target_power_mode', params.mode, quiet);
  return device;
};

/**
 * A Marstek Venus as com.niewold.marstek 0.9.1 declares its local
 * `marstek-venus` driver: no `target_power` and no claim capability, only its
 * readings. PELS drives it through the app's Flow action cards.
 */
export const buildMarstekConnectorBatteryDevice = (params: { id: string; measurePowerW?: number }): MockDevice => {
  const device = new MockDevice(
    params.id,
    'Marstek Venus',
    ['battery_charging_state', 'measure_power', 'measure_battery', 'battery_mode'],
    'battery',
  );
  device.setDriverIdentity({ driverId: 'homey:app:com.niewold.marstek:marstek-venus' });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', params.measurePowerW ?? 0, quiet);
  device.setActualCapabilityValue('battery_charging_state', 'idle', quiet);
  device.setActualCapabilityValue('battery_mode', 'passive', quiet);
  return device;
};

/** The same app's Bluetooth driver: live readings, no power setpoint and no Flow card PELS runs. */
export const buildMarstekBluetoothBatteryDevice = (params: { id: string }): MockDevice => {
  const device = new MockDevice(params.id, 'Marstek Venus (Bluetooth)', ['measure_power', 'measure_battery'], 'battery');
  device.setDriverIdentity({ driverId: 'homey:app:com.niewold.marstek:marstek-venus-ble' });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', 0, quiet);
  return device;
};

/**
 * A Sigenergy system as com.sigenergy 0.6.6 declares it: the `battery`
 * device PELS manages (its `measure_power` is the plant's ESS power) and the
 * `plant` device (class `other`) whose Flow cards control it, with the rated
 * powers the app shows as plant settings.
 */
export const buildSigenergyDevices = (params: {
  batteryId: string;
  plantId: string;
  plantName?: string;
  ratedChargingPower?: string;
  ratedDischargingPower?: string;
}): { battery: MockDevice; plant: MockDevice } => {
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  const battery = new MockDevice(params.batteryId, 'Sigenergy battery', ['measure_battery', 'measure_power'], 'battery');
  battery.setDriverIdentity({ driverId: 'homey:app:com.sigenergy:battery' });
  battery.setActualCapabilityValue('measure_battery', 55, quiet);
  battery.setActualCapabilityValue('measure_power', 0, quiet);
  const plant = new MockDevice(params.plantId, params.plantName ?? 'Sigenergy plant',
    ['measure_power.battery', 'ems_work_mode'], 'other');
  plant.setDriverIdentity({ driverId: 'homey:app:com.sigenergy:plant' });
  plant.setSettings({
    ratedChargingPower: params.ratedChargingPower ?? '5 kW',
    ratedDischargingPower: params.ratedDischargingPower ?? '5 kW',
  });
  plant.setActualCapabilityValue('measure_power.battery', 0, quiet);
  plant.setActualCapabilityValue('ems_work_mode', 'AI mode', quiet);
  return { battery, plant };
};

/**
 * A SolaX battery and the inverter it follows, as com.msd.inverter.solax 4.4.10
 * declares them: the battery device only reads, and the inverter offers the
 * RAM remote-control cards of its driver (`solax_modbus_g4` by default).
 */
export const buildSolaxDevices = (params: {
  batteryId: string;
  inverterId: string;
  inverterDriver?: string;
}): { battery: MockDevice; inverter: MockDevice } => {
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  const battery = new MockDevice(params.batteryId, 'SolaX battery', ['measure_power', 'measure_battery'], 'battery');
  battery.setDriverIdentity({ driverId: 'homey:app:com.msd.inverter.solax:solax_modbus_battery' });
  battery.setActualCapabilityValue('measure_battery', 60, quiet);
  battery.setActualCapabilityValue('measure_power', 0, quiet);
  const inverter = new MockDevice(params.inverterId, 'SolaX inverter', [
    'measure_power', 'status_inverter_run_mode', 'status_inverter_ram_mode',
  ], 'solarpanel');
  inverter.setDriverIdentity({
    driverId: `homey:app:com.msd.inverter.solax:${params.inverterDriver ?? 'solax_modbus_g4'}`,
  });
  inverter.setActualCapabilityValue('measure_power', 0, quiet);
  inverter.setActualCapabilityValue('status_inverter_ram_mode', 'Disabled', quiet);
  return { battery, inverter };
};

/**
 * A Zendure SolarFlow as com.tweakers.zendure 1.0.16 declares its `zendure`
 * driver: no `target_power` and no claim capability, only its readings. PELS
 * drives it through the app's `set-power` Flow card.
 */
export const buildZendureLocalBatteryDevice = (params: { id: string; modelName?: string }): MockDevice => {
  const device = new MockDevice(params.id, 'Zendure', ['measure_battery', 'measure_power', 'measure_temperature'], 'battery');
  device.setDriverIdentity({ driverId: 'homey:app:com.tweakers.zendure:zendure' });
  if (params.modelName !== undefined) device.setSettings({ model_name: params.modelName });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', 0, quiet);
  device.setActualCapabilityValue('measure_temperature', 20, quiet);
  return device;
};

/**
 * A Fronius GEN24 battery as se.andreas.fronius-modbus-control 1.4.13 declares
 * its `gen24` driver: no `target_power`, its maximum power (kW) kept in the
 * device's `maxBatteryKw` setting. PELS drives it through the app's Flow cards.
 */
export const buildFroniusGen24BatteryDevice = (params: { id: string; maxBatteryKw?: number }): MockDevice => {
  const device = new MockDevice(params.id, 'Fronius Battery', ['measure_power', 'measure_battery', 'battery_state'], 'battery');
  device.setDriverIdentity({ driverId: 'homey:app:se.andreas.fronius-modbus-control:gen24' });
  device.setSettings({ maxBatteryKw: params.maxBatteryKw ?? 5 });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', 0, quiet);
  device.setActualCapabilityValue('battery_state', 'holding', quiet);
  return device;
};

/**
 * A Huawei LUNA2000 as com.huawei.fusionsolar 1.3.9 declares its
 * `luna2000_modbus` driver: no `target_power`, its max charge and discharge
 * power (W) kept in the device settings by the app's poll. PELS drives it
 * through the app's forced charge and discharge Flow cards.
 */
export const buildHuaweiLuna2000Device = (params: {
  id: string;
  maxChargePowerW?: number;
  maxDischargePowerW?: number;
}): MockDevice => {
  const device = new MockDevice(params.id, 'LUNA2000', ['measure_power', 'measure_battery', 'storage_force_charge_discharge'], 'battery');
  device.setDriverIdentity({ driverId: 'homey:app:com.huawei.fusionsolar:luna2000_modbus' });
  device.setSettings({
    max_charge_power: params.maxChargePowerW ?? 5000,
    max_discharge_power: params.maxDischargePowerW ?? 5000,
  });
  const quiet = { emitCapabilityEvent: false, emitDeviceUpdate: false };
  device.setActualCapabilityValue('measure_battery', 55, quiet);
  device.setActualCapabilityValue('measure_power', 0, quiet);
  device.setActualCapabilityValue('storage_force_charge_discharge', '0', quiet);
  return device;
};
