import type { CapabilityRoute } from '../deviceAdapter';
import { toCapabilityTimestampMs } from '../managerControl';
import type { CapabilityValue, HomeyDeviceLike } from '../../utils/types';

/*
 * The battery's power from its AC ports, for a Marstek Venus whose Local API
 * leaves the battery power out of its status answer.
 *
 * A Venus E 3.0 on the Marstek Battery Connector app has been seen with
 * `measure_power` and the charging state empty for days while the battery's
 * level, stored energy, totals and port powers kept updating. Marstek's Open
 * API lets the battery power in its status answer be null. Without a power
 * reading PELS can neither plan nor drive the battery.
 *
 * The app publishes the power at the battery's on-grid port and at its
 * off-grid (backup) port as `measure_power_ongrid` and
 * `measure_power_offgrid`. A Venus E has no solar input, so together they are
 * the battery's AC power. The app divides each raw port value by a factor the
 * owner can edit in the device settings (`factor_ongrid_power`,
 * `factor_offgrid_power`, -1 unless the owner changed it), so the raw value is
 * the published one times its factor. A raw port value is positive while the
 * battery delivers power, as Marstek's own Open API example reads (100 W on
 * the grid port of a 98 % battery in Auto mode); PELS's sign is positive while
 * charging, so the battery's power is the raw sum negated. A Venus E 3.0
 * charging at full power has been seen publishing +2491 W on the grid port with
 * the default factor, which agrees. If a battery ever reads the other way, its
 * read power does not follow PELS's setpoint: verification releases it as not
 * responding and re-probes after 15, 30, then every 60 minutes.
 *
 * The read keeps a battery power the app does publish, and derives one only
 * while `measure_power` has no value. A derived read names the on-grid port
 * `measure_power` and drops it under its own name, as the meter adapters do
 * with renamed phases, so a live on-grid report is routed to `measure_power`.
 */

const MEASURE_POWER = 'measure_power';
const ONGRID = 'measure_power_ongrid';
const OFFGRID = 'measure_power_offgrid';
const ONGRID_FACTOR = 'factor_ongrid_power';
const OFFGRID_FACTOR = 'factor_offgrid_power';

/** A port's raw power as the battery reports it: positive while the battery delivers. */
type Port = { rawW: number };

/**
 * The battery's Open API reports each port as an unsigned 16-bit number, so a
 * small negative power arrives wrapped: an off-grid port drawing 11 W has been
 * seen published as -65525 W (raw 65525). A raw value in the upper half of the
 * 16-bit range is that wrap.
 */
const UINT16_SPAN = 65_536;
const INT16_MAX = 32_767;
/**
 * The most a Venus port carries is 2500 W. Anything past this bound, after the
 * wrap is undone, is a reading the battery could not have made: the port has no
 * reading rather than a wrong one.
 */
const MAX_PORT_W = 5_000;

const unwrap16 = (raw: number): number => (
  Number.isInteger(raw) && raw > INT16_MAX && raw < UINT16_SPAN ? raw - UINT16_SPAN : raw
);

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const factorOf = (device: HomeyDeviceLike, settingId: string): number | undefined => {
  const factor = device.settings?.[settingId];
  return finite(factor) && factor !== 0 ? factor : undefined;
};

/** The published value times the app's factor is the raw value; a wrapped raw value is unwrapped. */
const portOf = (device: HomeyDeviceLike, settingId: string, publishedW: unknown): Port | undefined => {
  const factor = factorOf(device, settingId);
  if (!finite(publishedW) || factor === undefined) return undefined;
  const rawW = unwrap16(publishedW * factor);
  return Math.abs(rawW) <= MAX_PORT_W ? { rawW } : undefined;
};

/**
 * The off-grid port as a read declares it: absent counts as 0 W, a declared
 * port without a usable reading (or without its factor) leaves the battery's
 * power unknown.
 */
const offGridPortOf = (device: HomeyDeviceLike): Port | 'unknown' => {
  if (!device.capabilities.includes(OFFGRID)) return { rawW: 0 };
  return portOf(device, OFFGRID_FACTOR, device.capabilitiesObj[OFFGRID]?.value) ?? 'unknown';
};

/** PELS's sign: positive while charging. `0` rather than `-0` for an idle battery. */
const batteryPowerW = (onGrid: Port, offGrid: Port): number => 0 - (onGrid.rawW + offGrid.rawW);

const laterEntry = (
  first: CapabilityValue<unknown>,
  second: CapabilityValue<unknown> | undefined,
): CapabilityValue<unknown> => {
  if (second === undefined) return first;
  const firstMs = toCapabilityTimestampMs(first.lastUpdated) ?? 0;
  const secondMs = toCapabilityTimestampMs(second.lastUpdated) ?? 0;
  return secondMs > firstMs ? second : first;
};

/** The read with the battery's power taken from its AC ports, when the app publishes none. */
export function projectGridSideBatteryPower(device: HomeyDeviceLike): HomeyDeviceLike {
  if (finite(device.capabilitiesObj[MEASURE_POWER]?.value)) return device;
  const onGridEntry = device.capabilitiesObj[ONGRID];
  if (onGridEntry === undefined || !device.capabilities.includes(ONGRID)) return device;
  const onGrid = portOf(device, ONGRID_FACTOR, onGridEntry.value);
  const offGrid = offGridPortOf(device);
  if (onGrid === undefined || offGrid === 'unknown') return device;
  const stamped = laterEntry(onGridEntry, device.capabilitiesObj[OFFGRID]);
  const { [ONGRID]: _onGrid, ...others } = device.capabilitiesObj;
  return {
    ...device,
    capabilities: [
      ...device.capabilities.filter((capabilityId) => capabilityId !== ONGRID && capabilityId !== MEASURE_POWER),
      MEASURE_POWER,
    ],
    capabilitiesObj: {
      ...others,
      [MEASURE_POWER]: { ...stamped, id: MEASURE_POWER, units: 'W', value: batteryPowerW(onGrid, offGrid) },
    },
  };
}

/**
 * A live report as the read names it: an on-grid report on a read that took
 * the battery's power from its ports is the battery's power, with the off-grid
 * port as the read last had it. A report it cannot turn into watts carries no
 * value, so the last accepted power stands.
 */
export function routeGridSideBatteryPowerReport(
  device: HomeyDeviceLike,
  capabilityId: string,
  value: unknown,
): CapabilityRoute {
  const derived = capabilityId === ONGRID && !device.capabilities.includes(ONGRID);
  if (!derived) return { deviceId: device.id, capabilityId, value };
  const onGrid = portOf(device, ONGRID_FACTOR, value);
  const offGrid = offGridPortOf(device);
  const watts = onGrid === undefined || offGrid === 'unknown' ? null : batteryPowerW(onGrid, offGrid);
  return { deviceId: device.id, capabilityId: MEASURE_POWER, value: watts };
}
