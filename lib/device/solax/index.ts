import type { AppActionControlTarget } from '../../ports/storageCommand';
import type { HomeyDeviceLike } from '../../utils/types';
import type {
  DeviceAdapter, HomeBatteryActionBinding, HomeBatteryActions, HomeBatteryActionsResolution,
  HomeBatteryTargetResolution,
} from '../deviceAdapter';
import type { DeviceActionStep } from '../flowActionCards';
import type { InverterZeroExportBinding } from '../inverterZeroExportBinding';
import { deviceOfAppDriver } from '../homeBatteryBinding';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

/*
 * SolaX hybrid inverters over Modbus (`com.msd.inverter.solax`):
 *
 * - The battery is its own device, class `battery`: `measure_power` and
 *   `measure_battery` read the inverter it follows. It declares no
 *   `target_power` and offers no cards. Paired on its own it has the
 *   `solax_modbus_battery` driver; added together with its inverter (from
 *   5.0) it has the inverter's driver.
 * - Feed-in and load meters added together with the inverter also have the
 *   inverter's driver, class `sensor`. Only the inverter itself carries
 *   `status_inverter_run_mode`, so that tells it from its companions.
 * - Control is the inverter device's RAM remote-control cards, one pair per
 *   inverter driver (each for its own `driver_id`):
 *   `set_remote_control_power_ram_<suffix>` (`mode` dropdown, `power` W
 *   -30000..30000, `timeout` s 10..600) and
 *   `disable_remote_control_ram_<suffix>`. G3 inverters offer no RAM cards.
 * - The set card writes remote control to the inverter's RAM only, never its
 *   permanent settings. Mode 4 (Push Power) sets the battery's own power: the
 *   card's `power` is positive to charge, negative to discharge. The inverter
 *   leaves remote control after `timeout` unless the command is sent again;
 *   the app repeats it every half `timeout` until the disable card runs.
 * - The disable card returns the inverter to its own work mode. It is the
 *   hand-back.
 * - Both cards unlock the inverter first only when its `auto_unlock` setting
 *   is on; a write the inverter refuses fails the card.
 * - The battery's power is the inverter's battery power, positive while
 *   charging: Homey's sign.
 *
 * PELS's commands: Push Power at the setpoint, 0 W for a hold, with a 300 s
 * timeout. PELS declares that lifetime and sends the command again every
 * 100 s, so an app restart, which drops the app's own repeat, cannot leave
 * the battery off PELS's command for longer than one timeout.
 *
 * Range: the cards' ±30 kW. The app reports no battery limit; a battery
 * that delivers less teaches PELS its plateau (`lib/battery/batteryVerification.ts`).
 *
 * The battery follows one inverter, chosen in its own pairing, which Homey
 * does not list. So the adapter needs the only SolaX Modbus inverter in the
 * inventory and the only SolaX battery: with two inverters, or two batteries
 * reading one, PELS only watches.
 */
const SOLAX_APP_ID = 'com.msd.inverter.solax';
const BATTERY_DRIVER_ID = 'solax_modbus_battery';
const isBatteryDriver = deviceOfAppDriver(SOLAX_APP_ID, BATTERY_DRIVER_ID);
/** Reported by an inverter, and by no device added together with it. */
const INVERTER_CAPABILITY_ID = 'status_inverter_run_mode';

/*
 * The inverter itself, for costly export:
 *
 * - `export_control_user_limit_<suffix>` (`limit` W, 0..60000 on a 100 W step,
 *   1 W for the X1-VAST) sets how much it may export, which it holds from its
 *   own grid meter. `measure_export_limit` reports the limit in force.
 * - Zero export is a limit of 0. PELS saves the reported limit first and writes
 *   it back afterwards, rounded down to the card's step so it is never raised.
 *   A limit already at 0, or outside the card's range, is left alone.
 * - The inverter keeps the limit in memory that takes a limited number of
 *   writes, so PELS writes it twice per costly stretch at most.
 */
const EXPORT_LIMIT_CAPABILITY_ID = 'measure_export_limit';
const EXPORT_LIMIT_MAX_W = 60_000;

const zeroExportOf = (cardSuffix: string, stepW: number): InverterZeroExportBinding => {
  const actionId = `export_control_user_limit_${cardSuffix}`;
  return {
    kind: 'app_actions',
    appUri: `homey:app:${SOLAX_APP_ID}`,
    surface: { kind: 'zero_export', confirmation: { kind: 'reported' } },
    settingCapabilityId: EXPORT_LIMIT_CAPABILITY_ID,
    readSetting: (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
      if (value === 0) return { kind: 'zero_export' };
      const limitW = Math.floor(value / stepW) * stepW;
      return limitW > 0 && value <= EXPORT_LIMIT_MAX_W
        ? { kind: 'restorable', restore: { kind: 'export_limit', limitW } } : { kind: 'other_limit' };
    },
    start: { actionId, args: { limit: 0 } },
    stop: {
      actionId,
      args: (restore) => {
        if (restore.kind !== 'export_limit') throw new Error('The inverter has no saved export limit to restore.');
        return { limit: restore.limitW };
      },
    },
  };
};

/** The inverter drivers, with the suffix of their battery RAM cards and of their export limit card. */
const inverterDrivers = ([
  ['solax_modbus_g3', null, 'g3', 100],
  ['solax_modbus_g4', 'g4', 'g4', 100],
  ['solax_modbus_g4_pro', 'g4_pro', 'g4_pro', 100],
  ['solax_modbus_x1_vast', 'x1_vast', 'x1_vast', 1],
  ['solax_modbus_x3_ies', 'x3_ies', 'x3_ies', 100],
  ['solax_modbus_x3_ultra', 'ultra', 'ultra', 100],
] as const).map(([driverId, cardSuffix, exportCardSuffix, exportStepW]) => ({
  matches: deviceOfAppDriver(SOLAX_APP_ID, driverId), cardSuffix,
  zeroExport: zeroExportOf(exportCardSuffix, exportStepW),
}));

/** A battery paired on its own, or added together with its inverter. */
const isSolaxBattery = (device: HomeyDeviceLike): boolean => isBatteryDriver(device)
  || (device.class === 'battery' && inverterDrivers.some(({ matches }) => matches(device)));

/** RAM remote control's Push Power mode: the battery's own power. */
const PUSH_POWER_MODE = '4';

/** How long one command lasts without a re-send, s. */
export const SOLAX_REMOTE_CONTROL_TIMEOUT_S = 300;

const SOLAX_RANGE_W = 30_000;

type SolaxInverter = { deviceId: string; cardSuffix: string | null };

const findInverters = (devices: readonly HomeyDeviceLike[]): SolaxInverter[] => devices.flatMap((device) => {
  if (!device.capabilities.includes(INVERTER_CAPABILITY_ID)) return [];
  for (const { matches, cardSuffix } of inverterDrivers) {
    if (matches(device)) return [{ deviceId: device.id, cardSuffix }];
  }
  return [];
});

type InverterResolution =
  | { kind: 'resolved'; deviceId: string; cardSuffix: string }
  | { kind: 'unavailable'; reasonCode: string };

const resolveInverter = (device: HomeyDeviceLike, devices: readonly HomeyDeviceLike[]): InverterResolution => {
  const batteries = devices.filter(isSolaxBattery);
  if (batteries.some((other) => other.id !== device.id)) {
    return { kind: 'unavailable', reasonCode: 'battery_ambiguous' };
  }
  const inverters = findInverters(devices);
  const [inverter] = inverters;
  if (inverter === undefined) return { kind: 'unavailable', reasonCode: 'inverter_not_found' };
  if (inverters.length > 1) return { kind: 'unavailable', reasonCode: 'inverter_ambiguous' };
  if (inverter.cardSuffix === null) return { kind: 'unavailable', reasonCode: 'inverter_without_remote_control' };
  return { kind: 'resolved', deviceId: inverter.deviceId, cardSuffix: inverter.cardSuffix };
};

const solaxActions = (inverterId: string, cardSuffix: string): HomeBatteryActions => ({
  target: { appUri: `homey:app:${SOLAX_APP_ID}`, deviceId: inverterId },
  range: { minW: -SOLAX_RANGE_W, maxW: SOLAX_RANGE_W, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
  command: (setpointW) => [{
    deviceId: inverterId,
    actionId: `set_remote_control_power_ram_${cardSuffix}`,
    args: { mode: PUSH_POWER_MODE, power: setpointW === 0 ? 0 : setpointW, timeout: SOLAX_REMOTE_CONTROL_TIMEOUT_S },
  }],
});

const resolveSolax = (device: HomeyDeviceLike, devices: readonly HomeyDeviceLike[]): HomeBatteryActionsResolution => {
  const inverter = resolveInverter(device, devices);
  if (inverter.kind === 'unavailable') return inverter;
  return { kind: 'resolved', actions: solaxActions(inverter.deviceId, inverter.cardSuffix) };
};

const resolveSolaxTarget = (
  device: HomeyDeviceLike, devices: readonly HomeyDeviceLike[],
): HomeBatteryTargetResolution => {
  const inverter = resolveInverter(device, devices);
  if (inverter.kind === 'unavailable') return inverter;
  return { kind: 'resolved', target: { appUri: `homey:app:${SOLAX_APP_ID}`, deviceId: inverter.deviceId } };
};

/**
 * The disable card of the inverter a claim recorded, on whichever driver it
 * runs. A recorded inverter missing from the inventory names a card no app
 * lists, so the hand-back fails and the claim stays owed until it is back.
 */
const handBackSteps = (target: AppActionControlTarget, devices: readonly HomeyDeviceLike[]): DeviceActionStep[] => {
  const suffix = findInverters(devices).find((inverter) => inverter.deviceId === target.deviceId)?.cardSuffix;
  const actionId = suffix ? `disable_remote_control_ram_${suffix}` : 'disable_remote_control_ram';
  return [{ deviceId: target.deviceId, actionId, args: {} }];
};

const SOLAX_BINDING: HomeBatteryActionBinding = {
  kind: 'app_actions',
  ownModeBalancesMeter: false,
  noReadingsCause: 'no_readings',
  appUri: `homey:app:${SOLAX_APP_ID}`,
  commandLifetime: () => ({ kind: 'expires', lifetimeMs: SOLAX_REMOTE_CONTROL_TIMEOUT_S * 1000 }),
  commandPacing: { kind: 'unpaced' },
  resolve: resolveSolax,
  resolveTarget: resolveSolaxTarget,
  // No release before this binding wrote a claim without a target.
  handBack: handBackSteps,
};

export const solaxBatteryAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isSolaxBattery,
  homeBatteryBinding: () => SOLAX_BINDING,
};

const isSolaxInverter = (device: HomeyDeviceLike): boolean => device.capabilities.includes(INVERTER_CAPABILITY_ID)
  && inverterDrivers.some(({ matches }) => matches(device));

export const solaxInverterAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isSolaxInverter,
  inverterZeroExportBinding: (device) => (
    inverterDrivers.find(({ matches }) => matches(device))?.zeroExport ?? { kind: 'none' }
  ),
};
