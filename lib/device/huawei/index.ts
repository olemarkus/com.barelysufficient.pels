import type { HomeyDeviceLike } from '../../utils/types';
import type {
  DeviceAdapter, HomeBatteryActionBinding, HomeBatteryActions, HomeBatteryActionsResolution, DeviceActionStep,
} from '../deviceAdapter';
import type { InverterZeroExportBinding } from '../inverterZeroExportBinding';
import { deviceOfAppDriver } from '../homeBatteryBinding';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

export { solarEdgeModbusHuaweiBatteryAdapter } from './solarEdgeModbusBattery';

/*
 * Huawei LUNA2000 on its Modbus driver (`com.huawei.fusionsolar`, driver
 * `luna2000_modbus`):
 *
 * - The driver declares no `target_power` or `target_power_mode`. Control is
 *   the driver's forced charge and discharge cards, app-level cards with the
 *   battery as their `device` argument (`driver_id=luna2000_modbus`).
 * - `luna2000_start_force_charge_duration` and
 *   `luna2000_start_force_discharge_duration` take `power` (W, 0..100000 step
 *   100) and `duration` (minutes, 1..1440). A card that cannot complete fails
 *   and starts nothing. The power is unsigned W, clamped to the battery's own
 *   max charge or discharge power, and a max of 0 or less fails the card. The
 *   battery's own timer ends the run after the minutes.
 * - `luna2000_stop_force_charge_discharge` ends a forced run: the battery
 *   returns to its own working mode. It is the hand-back. A stop that cannot
 *   be written fails the card.
 * - The cards for one battery run one at a time, in the order asked.
 * - `measure_power` is the battery's charge/discharge power, positive while
 *   charging: Homey's sign. It is read on the driver's poll, 60 s by default
 *   (`poll_interval` setting, 10..300 s).
 *
 * PELS's commands: charge W = forced charge at W for 10 minutes; discharge W
 * = forced discharge at W for 10 minutes; hold 0 W = forced charge at 0 W
 * for 10 minutes, which the card accepts (power min 0), rather than the stop,
 * which would hand the battery back to its own mode. A command expires after
 * its minutes, so the storage lane sends it again every 200 s (a third of
 * it); when PELS stops, the battery's timer returns it to its own mode within
 * 10 minutes.
 *
 * Range: the battery's own max charge and discharge power, which the app
 * keeps in the device settings `max_charge_power` and `max_discharge_power`
 * (W), on the cards' 100 W grid. While either is unknown or 0 (which also
 * makes its card fail), the battery is unavailable and PELS only watches it.
 *
 * The EMMA driver `luna2000_emma_modbus` has only working-mode and grid-charge
 * cards, and the OpenAPI drivers are read-only: they keep Homey's standard
 * binding, and with no `target_power` PELS only watches them.
 */
const HUAWEI_APP_ID = 'com.huawei.fusionsolar';
const LUNA2000_MODBUS_DRIVER_ID = 'luna2000_modbus';

/** How long one forced run lasts, minutes. */
export const LUNA2000_FORCE_MINUTES = 10;

/** The cards take W on a 100 W grid. */
const STEP_W = 100;

/** A max power setting in W, on the cards' grid (rounded down); `undefined` while unknown or 0. */
const readMaxPowerW = (value: unknown): number | undefined => {
  const watts = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;
  const onGrid = Math.floor(watts / STEP_W) * STEP_W;
  return Number.isFinite(onGrid) && onGrid > 0 ? onGrid : undefined;
};

const luna2000Actions = (deviceId: string, chargeW: number, dischargeW: number): HomeBatteryActions => {
  const force = (actionId: string, power: number, leaseMs?: number): DeviceActionStep => (
    { deviceId, actionId, args: { power, duration: leaseMs === undefined ? LUNA2000_FORCE_MINUTES : leaseMs / 60_000 } }
  );
  return {
    target: { appUri: `homey:app:${HUAWEI_APP_ID}`, deviceId },
    range: { minW: -dischargeW, maxW: chargeW, stepW: STEP_W, excludeMinW: 0, excludeMaxW: 0 },
    forcedLeases: {
      charge: { quantumMs: 60_000, maximumMs: LUNA2000_FORCE_MINUTES * 60_000 },
      discharge: { quantumMs: 60_000, maximumMs: LUNA2000_FORCE_MINUTES * 60_000 },
    },
    command: (setpointW, leaseMs) => (setpointW < 0
      ? [force('luna2000_start_force_discharge_duration', -setpointW, leaseMs)]
      : [force('luna2000_start_force_charge_duration', setpointW, leaseMs)]),
  };
};

const resolveLuna2000 = (device: HomeyDeviceLike): HomeBatteryActionsResolution => {
  const chargeW = readMaxPowerW(device.settings.max_charge_power);
  const dischargeW = readMaxPowerW(device.settings.max_discharge_power);
  if (chargeW === undefined || dischargeW === undefined) {
    return { kind: 'unavailable', reasonCode: 'max_power_unknown' };
  }
  return { kind: 'resolved', actions: luna2000Actions(device.id, chargeW, dischargeW) };
};

const LUNA2000_BINDING: HomeBatteryActionBinding = {
  kind: 'app_actions',
  ownModeBalancesMeter: false,
  noReadingsCause: 'no_readings',
  appUri: `homey:app:${HUAWEI_APP_ID}`,
  commandLifetime: () => ({ kind: 'expires', lifetimeMs: LUNA2000_FORCE_MINUTES * 60_000 }),
  commandPacing: { kind: 'unpaced' },
  resolveTarget: (device) => ({
    kind: 'resolved', target: { appUri: `homey:app:${HUAWEI_APP_ID}`, deviceId: device.id },
  }),
  handBack: (target) => [{ deviceId: target.deviceId, actionId: 'luna2000_stop_force_charge_discharge', args: {} }],
  resolve: resolveLuna2000,
};

export const huaweiLuna2000Adapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: deviceOfAppDriver(HUAWEI_APP_ID, LUNA2000_MODBUS_DRIVER_ID),
  homeBatteryBinding: () => LUNA2000_BINDING,
};

/*
 * Huawei SUN2000 inverter on its Modbus driver (`sun2000_modbus`):
 *
 * - `sun2000_enable_zero_export` holds export at zero from the inverter's own
 *   grid meter, and `sun2000_disable_zero_export` restores the feed-in mode and
 *   limit from before. Both take only the inverter.
 * - `activepower_controlmode` reports which limit applies: `0` none, `6` a
 *   limit in watts (what zero export sets), and other values for a limit the
 *   owner or the grid operator set. PELS starts from `0` alone.
 * - A finished card does not mean the inverter changed; the reported mode does.
 */
const SUN2000_MODBUS_DRIVER_ID = 'sun2000_modbus';
const FEED_IN_UNLIMITED = '0';
const FEED_IN_LIMITED_BY_POWER = '6';

const SUN2000_ZERO_EXPORT: InverterZeroExportBinding = {
  kind: 'app_actions',
  appUri: `homey:app:${HUAWEI_APP_ID}`,
  surface: { kind: 'zero_export', confirmation: { kind: 'reported' } },
  settingCapabilityId: 'activepower_controlmode',
  readSetting: (value) => {
    if (typeof value !== 'string' || value.length === 0) return undefined;
    if (value === FEED_IN_UNLIMITED) return { kind: 'restorable', restore: { kind: 'app' } };
    return { kind: value === FEED_IN_LIMITED_BY_POWER ? 'zero_export' : 'other_limit' };
  },
  start: { actionId: 'sun2000_enable_zero_export', args: {} },
  stop: { actionId: 'sun2000_disable_zero_export', args: () => ({}) },
};

export const huaweiSun2000Adapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: deviceOfAppDriver(HUAWEI_APP_ID, SUN2000_MODBUS_DRIVER_ID),
  inverterZeroExportBinding: () => SUN2000_ZERO_EXPORT,
};
