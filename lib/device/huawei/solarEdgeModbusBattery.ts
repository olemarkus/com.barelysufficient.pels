import type { HomeyDeviceLike } from '../../utils/types';
import type { CapabilityRoute, DeviceAdapter, HomeBatteryWatchOnlyBinding } from '../deviceAdapter';
import { deviceOfAppDriver } from '../homeBatteryBinding';
import { toCapabilityTimestampMs } from '../managerControl';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const APP = 'solaredge.modbus';
const isEmma = deviceOfAppDriver(APP, 'huaweiwithemma');
const isInverterWithBattery = deviceOfAppDriver(APP, 'huaweiwithbatt');
const BATTERY_SUFFIX = '~battery';
const SOC = 'measure_battery';
const CHARGE = 'measure_power.batt_charge';
const DISCHARGE = 'measure_power.batt_discharge';
const POWER = 'measure_power';
const DEVICE_ONLY: HomeBatteryWatchOnlyBinding = { kind: 'watch_only', reason: 'device_only' };

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function reportsBattery(device: HomeyDeviceLike): boolean {
  const { capabilities } = device;
  return capabilities.includes(SOC) && capabilities.includes(CHARGE)
    && (isEmma(device) || capabilities.includes(DISCHARGE));
}

function readBatteryPower(device: HomeyDeviceLike): HomeyDeviceLike['capabilitiesObj'][typeof POWER] {
  const charge = device.capabilitiesObj[CHARGE];
  if (!finite(charge?.value)) return undefined;
  // EMMA reports signed power, positive while discharging.
  if (isEmma(device)) return { ...charge, value: -charge.value || 0 };

  // Each half is a nonnegative magnitude from one signed power sample.
  // A read between a direction change's two reports can contain two active halves.
  const discharge = device.capabilitiesObj[DISCHARGE];
  if (!finite(discharge?.value) || discharge.value < 0 || charge.value < 0
    || (charge.value > 0 && discharge.value > 0)) return undefined;
  const chargeAt = toCapabilityTimestampMs(charge.lastUpdated);
  const dischargeAt = toCapabilityTimestampMs(discharge.lastUpdated);
  if (chargeAt === undefined || dischargeAt === undefined) return undefined;
  if (charge.value > 0) return { value: charge.value, lastUpdated: chargeAt };
  if (discharge.value > 0) return { value: -discharge.value, lastUpdated: dischargeAt };
  return { value: 0, lastUpdated: Math.max(chargeAt, dischargeAt) };
}

function projectRead(device: HomeyDeviceLike): readonly HomeyDeviceLike[] {
  if (device.class !== 'solarpanel' || !reportsBattery(device)) return [device];
  return [device, {
    ...device,
    id: `${device.id}${BATTERY_SUFFIX}`,
    name: `${device.name} battery`,
    class: 'battery',
    virtualClass: null,
    settings: {},
    energy: null,
    energyObj: null,
    capabilities: [SOC, POWER],
    capabilitiesObj: { [SOC]: device.capabilitiesObj[SOC], [POWER]: readBatteryPower(device) },
  }];
}

function routeReport(device: HomeyDeviceLike, capabilityId: string, value: unknown): CapabilityRoute {
  const original = { deviceId: device.id, capabilityId, value };
  if (device.class !== 'solarpanel' || !reportsBattery(device)) return original;
  const deviceId = `${device.id}${BATTERY_SUFFIX}`;
  if (capabilityId === SOC) return { deviceId, capabilityId, value };
  if (!finite(value)) return original;
  if (isEmma(device) && capabilityId === CHARGE) {
    return { deviceId, capabilityId: POWER, value: -value || 0 };
  }
  // The inactive half also reports zero during a direction change. Only a
  // whole-device read can establish that both halves are zero.
  if (isInverterWithBattery(device) && value > 0 && (capabilityId === CHARGE || capabilityId === DISCHARGE)) {
    return { deviceId, capabilityId: POWER, value: capabilityId === CHARGE ? value : -value };
  }
  return original;
}

export const solarEdgeModbusHuaweiBatteryAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => isEmma(device) || isInverterWithBattery(device),
  projectRead,
  routeReport,
  sourceDeviceId: (device) => device.id.endsWith(BATTERY_SUFFIX)
    ? device.id.slice(0, -BATTERY_SUFFIX.length) : device.id,
  homeBatteryBinding: (device) => device.id.endsWith(BATTERY_SUFFIX)
    ? DEVICE_ONLY : standardDeviceAdapter.homeBatteryBinding(device),
};
