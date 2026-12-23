/**
 * The WARP Charger app (`com.andresensoft.warp`, before that published as
 * `com.glumpf.warp`; `wallbox` driver, local HTTP) at the SDK seam. A home can
 * run either. See `notes/native-wiring/warp.md`.
 *
 * A write to the app's `evcharger_charging` starts or stops charging, and the
 * app publishes the switch as on only while current flows, which a released
 * session waiting for a full car never is. Its `evcharger_charging_state`
 * tells those apart: `plugged_in` and `plugged_in_charging` are a session
 * PELS lets run, `plugged_in_paused` is one that waits for its release. So
 * the switch is read from the state. The app also publishes `plugged_in` for
 * a charger in error with a car connected, with `alarm_generic` on; that one
 * is not running.
 *
 * The charging current is the charger's external current limit. The app's
 * `wb_set_current` card sets it, and the app's poll publishes it on
 * `warp_current_limit`, or on the `warp_current_limit_pick` picker when the
 * owner shows that one instead. A charger that shows neither has no current
 * reading and gets no built-in current control.
 */
import type { DeviceAdapter, DeviceEvOverlay, SwitchWrite } from '../deviceAdapter';
import { whileBuiltInControlEnabled } from '../deviceAdapter';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from '../managerControl';
import type { CapabilityValue, HomeyDeviceLike } from '../../utils/types';
import { deviceOfAppDriver } from '../homeBatteryBinding';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import {
  cardOnlyCurrentBinding, readChargerCurrentA, withInstallationCurrentReading, withInstallationCurrentReport,
  type ChargerCurrentCard,
} from '../switchedChargerReadings';

/** The app under its present and its former id. */
const APPS = ['com.andresensoft.warp', 'com.glumpf.warp'].map((appId) => ({
  appUri: `homey:app:${appId}`, matches: deviceOfAppDriver(appId, 'wallbox'),
}));
const STATE_CAPABILITY = 'evcharger_charging_state';
/** The external current limit, in amps: as a number, or as the picker's string. */
const LIMIT_CAPABILITIES = ['warp_current_limit', 'warp_current_limit_pick'] as const;
const ALARM_CAPABILITY = 'alarm_generic';
const CURRENT_CARD: Omit<ChargerCurrentCard, 'appUri'> = {
  actionId: 'wb_set_current',
  currentArguments: (currentA) => ({ current: currentA }),
};

/**
 * A session PELS lets run: drawing, or released and waiting for the car. A
 * charger in error with a car connected publishes `plugged_in` too, with its
 * alarm on, and runs nothing.
 */
function isRunning(state: string, alarm: unknown): boolean {
  return state === 'plugged_in_charging' || (state === 'plugged_in' && alarm !== true);
}

function warpAppOf(device: HomeyDeviceLike): (typeof APPS)[number] | undefined {
  return APPS.find(({ matches }) => matches(device));
}

function isWarpCharger(device: HomeyDeviceLike): boolean {
  return warpAppOf(device) !== undefined;
}

function isLimitCapability(capabilityId: string): boolean {
  return LIMIT_CAPABILITIES.some((id) => id === capabilityId);
}

/** The picker holds the current as a digit string. */
function readCurrentA(value: unknown): number | undefined {
  return readChargerCurrentA(typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value);
}

type CurrentReading = { currentA: number; lastUpdated: CapabilityValue<unknown>['lastUpdated'] };

/** The first limit capability that holds a current the charger accepts. */
function readLimit(values: Readonly<Partial<DeviceCapabilityMap>>): CurrentReading | undefined {
  for (const capabilityId of LIMIT_CAPABILITIES) {
    const currentA = readCurrentA(values[capabilityId]?.value);
    if (currentA !== undefined) return { currentA, lastUpdated: values[capabilityId]?.lastUpdated };
  }
  return undefined;
}

/**
 * The switch is as new as the newer of the two readings it is read from: an
 * alarm that comes or goes changes it while the charging state stays the same.
 */
type Reading = DeviceCapabilityMap[string];

function newestLastUpdated(state: Reading, alarm: Reading | undefined): Reading['lastUpdated'] {
  const stateMs = toCapabilityTimestampMs(state.lastUpdated);
  const alarmMs = toCapabilityTimestampMs(alarm?.lastUpdated);
  return alarmMs !== undefined && (stateMs === undefined || alarmMs > stateMs) ? alarm?.lastUpdated : state.lastUpdated;
}

/** The switch read from the charging state, and the external limit as the charger's current reading. */
function withWarpObservation(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const state = values[STATE_CAPABILITY];
  const charging = values.evcharger_charging;
  const limit = readLimit(values);
  return withInstallationCurrentReading({
    ...values,
    ...(charging !== undefined && typeof state?.value === 'string' ? {
      evcharger_charging: {
        ...charging,
        value: isRunning(state.value, values[ALARM_CAPABILITY]?.value),
        lastUpdated: newestLastUpdated(state, values[ALARM_CAPABILITY]),
      },
    } : {}),
  }, limit);
}

function warpOverlay(device: HomeyDeviceLike, capabilities: string[], values: DeviceCapabilityMap): DeviceEvOverlay {
  if (!isWarpCharger(device)) return { kind: 'standard', capabilities, capabilityObj: values };
  return {
    kind: 'adapted', capabilities, capabilityObj: withWarpObservation(values),
    // The charger keeps its external limit across a stop, so the planned
    // current goes out before the switch: an old 32 A limit cannot start the session.
    controlAdapter: { activationEnabled: true,
      activationOrder: 'current_before_start' },
    binaryTarget: { kind: 'canonical' },
  };
}

export const warpAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isWarpCharger,
  matchesCapabilities: (capabilities) => capabilities.includes('evcharger_charging')
    && capabilities.includes(STATE_CAPABILITY) && capabilities.some((id) => id.startsWith('warp_')),
  overlay: warpOverlay,
  normalize: whileBuiltInControlEnabled((_snapshot, capabilityId, value, device) => {
    // The app's switch says "current flows now", not whether PELS lets the session run.
    if (capabilityId === 'evcharger_charging') return [];
    if (capabilityId === STATE_CAPABILITY && typeof value === 'string') {
      const alarm = device.capabilitiesObj[ALARM_CAPABILITY]?.value;
      return [{ capabilityId, value }, { capabilityId: 'evcharger_charging', value: isRunning(value, alarm) }];
    }
    // The alarm coming or going changes what an unchanged `plugged_in` means.
    const state = device.capabilitiesObj[STATE_CAPABILITY]?.value;
    if (capabilityId === ALARM_CAPABILITY && typeof value === 'boolean' && typeof state === 'string') {
      return [{ capabilityId, value }, { capabilityId: 'evcharger_charging', value: isRunning(state, value) }];
    }
    return withInstallationCurrentReport({ capabilityId, value },
      isLimitCapability(capabilityId) ? readCurrentA(value) : undefined);
  }),
  // Kept in the device's accepted read, so a state report is read against the current alarm.
  readRules: () => ({ [ALARM_CAPABILITY]: 'boolean' }),
  // Read from the charging state, the switch is no observation of PELS's own write.
  switchWrite: (snapshot, request): SwitchWrite => {
    const plain = standardDeviceAdapter.switchWrite(snapshot, request);
    return plain.kind === 'write' && typeof request.value === 'boolean'
      ? { ...plain, readBackAsWritten: false } : plain;
  },
  recoverSwitchWrite: (snapshot, _raw, request) => warpAdapter.switchWrite(snapshot, request),
  currentBindings: (device) => {
    const app = warpAppOf(device);
    return app !== undefined && LIMIT_CAPABILITIES.some((id) => device.capabilities.includes(id))
      ? [cardOnlyCurrentBinding(device.id, { ...CURRENT_CARD, appUri: app.appUri })] : [];
  },
};
