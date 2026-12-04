import type { CapabilityValue, HomeyDeviceLike } from '../utils/types';
import { toCapabilityTimestampMs } from './managerControl';
import type { CapabilityRoute } from './deviceAdapter';

export const CAR_CHARGE_LIMIT_CAPABILITY_ID = 'pels_car_charge_limit';
const CAPABILITY_CLOCK_SKEW_MS = 60_000;

export type ConfiguredCarChargeLimit = { percent: number; observedAtMs: number };

export function readConfiguredCarChargeLimit(
  entry: CapabilityValue<unknown> | undefined,
  arrivedAtMs: number,
): ConfiguredCarChargeLimit | undefined {
  const percent = readCarChargeLimitPercent(entry?.value);
  const observedAtMs = toCapabilityTimestampMs(entry?.lastUpdated);
  if (percent === undefined || observedAtMs === undefined
    || observedAtMs > arrivedAtMs + CAPABILITY_CLOCK_SKEW_MS) return undefined;
  return { percent, observedAtMs };
}

// No car app offers a charge limit below 50 %. A lower reading, such as 0 or a
// 0..1 fraction, is a malformed value; accepted, it would meet a smart task on
// its first cycle and hold the charger off until the deadline.
const MIN_CAR_CHARGE_LIMIT_PERCENT = 50;

export function isCarChargeLimitPercent(value: unknown): value is number {
  return typeof value === 'number' && value >= MIN_CAR_CHARGE_LIMIT_PERCENT && value <= 100;
}

export function bindCarChargeLimit(
  capabilityId: string, toPercent: (value: unknown) => number | undefined,
) {
  return {
    project(device: HomeyDeviceLike): HomeyDeviceLike {
      if (!device.capabilities.includes(capabilityId)) return device;
      const entry = device.capabilitiesObj[capabilityId];
      return {
        ...device,
        capabilities: [...device.capabilities, CAR_CHARGE_LIMIT_CAPABILITY_ID],
        capabilitiesObj: {
          ...device.capabilitiesObj,
          [CAR_CHARGE_LIMIT_CAPABILITY_ID]: entry && { ...entry, setable: false, value: toPercent(entry.value) },
        },
      };
    },
    route(device: HomeyDeviceLike, id: string, value: unknown): CapabilityRoute {
      return id === capabilityId
        ? { deviceId: device.id, capabilityId: CAR_CHARGE_LIMIT_CAPABILITY_ID, value: toPercent(value) }
        : { deviceId: device.id, capabilityId: id, value };
    },
  };
}

export const readCarChargeLimitPercent = (value: unknown): number | undefined => (
  isCarChargeLimitPercent(value) ? value : undefined
);
