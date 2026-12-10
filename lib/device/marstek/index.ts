import type {
  DeviceAdapter, DeviceReadRules, HomeBatteryActionBinding, HomeBatteryActions, HomeBatteryWatchOnlyBinding,
} from '../deviceAdapter';
import { deviceOfAppDriver } from '../homeBatteryBinding';
import { toCapabilityTimestampMs } from '../managerControl';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import { projectGridSideBatteryPower, routeGridSideBatteryPowerReport } from './gridSidePower';

/*
 * Marstek Venus through the Marstek Battery Connector app
 * (`com.niewold.marstek`, local driver `marstek-venus`):
 *
 * - The driver declares no `target_power` or `target_power_mode`, so Homey's
 *   standard binding finds nothing to claim. Control is the driver's own Flow
 *   action cards, run with the owner's Homey API key.
 * - `marstek_passive_mode` (args `device`, `power` number step 1 with no
 *   title, `seconds` number min 1 step 60) puts the battery in Passive mode
 *   at that power for that many seconds. The card refuses a non-number and
 *   seconds below 1.
 * - `marstek_auto_mode` (no args besides `device`) returns the battery to
 *   Auto, its own self-consumption mode. PELS selects it for unrestricted
 *   meter balancing under its claim, and on hand-back.
 * - `measure_power` is positive while charging: Homey's sign, so the
 *   executor's verification and sign check read it unchanged.
 *
 * The passive `power` is negative to charge and positive to discharge, the
 * opposite of PELS's sign: the device's convention, as the same app titles
 * its Manual-mode `power` "Watt (negative = charge)" and its store
 * description states negative passive power.
 *
 * `seconds` is a countdown: the command lasts that long, and the storage
 * lane sends the setpoint in force again at a third of it. A battery whose
 * countdown runs out stays in Passive mode at 0 W; it does not return to
 * Auto. So a 0 W hold gets an hour (`MARSTEK_HOLD_SECONDS`, sent again every
 * 20 minutes), and a charge or discharge 15 minutes
 * (`MARSTEK_PASSIVE_SECONDS`): long enough to keep the writes few, short
 * enough that a battery PELS stops driving does not keep charging or
 * discharging for long.
 *
 * The app's API takes few writes: it gets stuck when it is sent many, and two
 * commands within seconds can crash it. So a new setpoint waits at least
 * `MARSTEK_MIN_COMMAND_INTERVAL_MS` after the last command, and one that
 * raises grid import waits `MARSTEK_IMPORT_RAISING_INTERVAL_MS`
 * (`commandPacing`).
 *
 * Range: the app declares none. ±2500 W is the Venus's own range as
 * `com.kaoh.marstek`, the other Marstek app, declares it on the same hardware
 * (`target_power` min -2500, max 2500). A battery that delivers less teaches
 * PELS its plateau (`lib/battery/batteryVerification.ts`).
 *
 * The cloud driver `marstek-venus-cloud` offers no cards (every card is for
 * `driver_id=marstek-venus`), and the Bluetooth driver `marstek-venus-ble`
 * offers only an on/off work mode: PELS only watches either, and tells the
 * owner that the local driver is the one it controls.
 *
 * The local driver reads the battery over its Local API. With that API off,
 * the app lists the battery's readings and fills none, which PELS reads as
 * the Local API being off (`noReadingsCause`).
 *
 * A battery whose status answer leaves out the battery power (seen on a
 * Venus E 3.0) is read from its AC ports instead (`gridSidePower.ts`).
 */
const MARSTEK_CONNECTOR_APP_ID = 'com.niewold.marstek';
const MARSTEK_LOCAL_DRIVER_ID = 'marstek-venus';
/**
 * The app's Bluetooth and cloud drivers take no power setpoint: its store page
 * says Bluetooth sets only an on/off work mode, and the cloud driver offers no
 * cards. The app controls the same battery through the local driver.
 */
const MARSTEK_WATCH_ONLY_DRIVER_IDS = ['marstek-venus-ble', 'marstek-venus-cloud'] as const;
const isLocalDriver = deviceOfAppDriver(MARSTEK_CONNECTOR_APP_ID, MARSTEK_LOCAL_DRIVER_ID);
const watchOnlyDrivers = MARSTEK_WATCH_ONLY_DRIVER_IDS.map((driverId) => (
  deviceOfAppDriver(MARSTEK_CONNECTOR_APP_ID, driverId)
));

/** How long a charge or discharge command lasts, s (a multiple of the card's 60 s step). */
export const MARSTEK_PASSIVE_SECONDS = 900;
/** How long a 0 W hold lasts, s: the battery stays in Passive at 0 W when it runs out anyway. */
export const MARSTEK_HOLD_SECONDS = 3600;
/** The least time between two commands to one battery, ms. */
const MARSTEK_MIN_COMMAND_INTERVAL_MS = 5_000;
/** How long a setpoint that raises grid import waits after the last setpoint sent, ms. */
const MARSTEK_IMPORT_RAISING_INTERVAL_MS = 30_000;

/** The countdown a passive command for `setpointW` (either sign) carries, s. */
const passiveSecondsFor = (setpointW: number): number => (
  setpointW === 0 ? MARSTEK_HOLD_SECONDS : MARSTEK_PASSIVE_SECONDS
);

const MARSTEK_RANGE_W = 2500;

const marstekActions = (deviceId: string): HomeBatteryActions => ({
  target: { appUri: `homey:app:${MARSTEK_CONNECTOR_APP_ID}`, deviceId },
  range: { minW: -MARSTEK_RANGE_W, maxW: MARSTEK_RANGE_W, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
  // PELS's charge is the app's negative power.
  forcedLeases: {
    charge: { quantumMs: 1000, maximumMs: MARSTEK_PASSIVE_SECONDS * 1000 },
    discharge: { quantumMs: 1000, maximumMs: MARSTEK_PASSIVE_SECONDS * 1000 },
  },
  command: (setpointW, leaseMs) => [{
    deviceId,
    actionId: 'marstek_passive_mode',
    args: { power: setpointW === 0 ? 0 : -setpointW,
      seconds: leaseMs === undefined ? passiveSecondsFor(setpointW) : leaseMs / 1000 },
  }],
});

const BATTERY_MODE = 'battery_mode';
const MARSTEK_MODES = new Set(['auto', 'ai', 'manual', 'passive', 'ups', 'unknown']);

const MARSTEK_BINDING: HomeBatteryActionBinding = {
  kind: 'app_actions',
  ownModeBalancesMeter: true,
  appUri: `homey:app:${MARSTEK_CONNECTOR_APP_ID}`,
  // The local driver reads the battery over its Local API, and reports nothing while that API is off.
  noReadingsCause: 'local_api_off',
  commandLifetime: (setpointW) => ({ kind: 'expires', lifetimeMs: passiveSecondsFor(setpointW) * 1000 }),
  commandPacing: {
    kind: 'paced',
    importRaisingIntervalMs: MARSTEK_IMPORT_RAISING_INTERVAL_MS,
    minimumIntervalMs: MARSTEK_MIN_COMMAND_INTERVAL_MS,
  },
  resolveTarget: (device) => ({
    kind: 'resolved', target: { appUri: `homey:app:${MARSTEK_CONNECTOR_APP_ID}`, deviceId: device.id },
  }),
  handBack: (target) => [{ deviceId: target.deviceId, actionId: 'marstek_auto_mode', args: {} }],
  // The read card refreshes battery_mode; a successful mode write may leave the old report.
  modeObservation: (target) => ({ deviceId: target.deviceId, actionId: 'marstek_get_mode', args: {} }),
  readControlMode: (target, devices) => {
    const report = devices.find(({ id }) => id === target.deviceId)?.capabilitiesObj?.[BATTERY_MODE];
    const observedAtMs = toCapabilityTimestampMs(report?.lastUpdated);
    const value = report?.value;
    const mode = typeof value === 'string' && MARSTEK_MODES.has(value) ? value : 'unknown';
    if (mode === 'unknown') return { kind: 'unreported' };
    const dated = observedAtMs === undefined ? {} : { observedAtMs };
    return mode === 'passive' ? { kind: 'homey', ...dated } : { kind: 'own', mode, ...dated };
  },
  resolve: (device) => ({ kind: 'resolved', actions: marstekActions(device.id) }),
};

const MARSTEK_WATCH_ONLY_BINDING: HomeBatteryWatchOnlyBinding = {
  kind: 'watch_only', reason: 'controlled_through_local_device',
};

export const marstekConnectorAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => {
    if (isLocalDriver(device)) return true;
    for (const matches of watchOnlyDrivers) {
      if (matches(device)) return true;
    }
    return false;
  },
  readRules: (device): DeviceReadRules => isLocalDriver(device) ? { [BATTERY_MODE]: 'string' } : {},
  projectRead: (device) => [isLocalDriver(device) ? projectGridSideBatteryPower(device) : device],
  routeReport: (device, capabilityId, value) => (
    isLocalDriver(device)
      ? routeGridSideBatteryPowerReport(device, capabilityId, value)
      : standardDeviceAdapter.routeReport(device, capabilityId, value)
  ),
  homeBatteryBinding: (device) => (isLocalDriver(device) ? MARSTEK_BINDING : MARSTEK_WATCH_ONLY_BINDING),
};
