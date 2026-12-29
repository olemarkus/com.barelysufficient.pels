/**
 * The OCPP Bridge app's charger (`com.wisse.ocppbridge`, `charger` driver),
 * which connects an OCPP 1.6 charger to Homey, at the SDK seam. See
 * `notes/native-wiring/ocpp-bridge.md`.
 *
 * A write to the app's `evcharger_charging` starts a session (or resumes a
 * paused one) and ends it. The app publishes the switch as on only while the
 * charger draws, so a session the car holds open without drawing reads off.
 * Its `evcharger_charging_state` tells these apart: `plugged_in_charging` and
 * `plugged_in_paused` are an open session, `plugged_in` is a car with none.
 * A session Homey paused through a 0 A limit is held by the charger, not by
 * the car, so it reads off and PELS's start resumes it. So the switch is read
 * from the state and the limit.
 *
 * The charging current is the charger's current limit. The app's
 * `set_charging_current_limit` card sets it, kept between the `minCurrent` and
 * `maxCurrent` device settings, and the app publishes the limit it set on
 * `charging_limit`. The limit stays in force across sessions.
 */
import type { ChargerPhaseReport, DeviceAdapter, DeviceEvOverlay, SwitchWrite } from '../deviceAdapter';
import { whileBuiltInControlEnabled } from '../deviceAdapter';
import type { DeviceCapabilityMap } from '../managerControl';
import type { CapabilityValue, HomeyDeviceLike } from '../../utils/types';
import { deviceOfAppDriver } from '../homeBatteryBinding';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import {
  cardOnlyCurrentBinding, newestDate, readChargerCurrentA, withInstallationCurrentReading,
  withInstallationCurrentReport, type ChargerCurrentCard,
} from '../switchedChargerReadings';
import type { TargetPowerConfigWithReachability } from '../targetPowerReachability';
import { resolveTargetPowerPresetPhaseCount } from '../targetPowerStepping';

const APP_ID = 'com.wisse.ocppbridge';
const matchesCharger = deviceOfAppDriver(APP_ID, 'charger');
const STATE_CAPABILITY = 'evcharger_charging_state';
const LIMIT_CAPABILITY = 'charging_limit';
const PHASE_VOLTAGE = 230;
const MIN_CHARGING_CURRENT_A = 6;
const MAX_CHARGING_CURRENT_A = 32;
const CURRENT_CARD: ChargerCurrentCard = {
  appUri: `homey:app:${APP_ID}`,
  actionId: 'set_charging_current_limit',
  currentArguments: (currentA) => ({ amps: currentA }),
  // The app's other cards that write the same current limit; its start and stop cards are the switch.
  additionalFlowWrites: [
    'pause_charging', 'resume_charging', 'adjust_to_available_power', 'adjust_to_available_current',
    'protect_main_fuse', 'limit_grid_import', 'charge_from_solar', 'charge_from_solar_protect_fuse',
    'protect_fuses',
  ],
};

/**
 * An open session PELS lets run: drawing, or held open by the car. A pause at
 * a 0 A limit is held by the charger and reads off, so a start resumes it.
 */
function isRunning(state: string, limit: unknown): boolean {
  return state === 'plugged_in_charging' || (state === 'plugged_in_paused' && limit !== 0);
}

type Reading = CapabilityValue<unknown>;

/** The switch stands on the limit only in a paused session, and is then as new as the newer reading. */
function switchDate(state: Reading, limit: Reading | undefined): Reading['lastUpdated'] {
  if (state.value !== 'plugged_in_paused' || limit === undefined) return state.lastUpdated;
  return newestDate([state, limit]) ?? state.lastUpdated;
}

/** The switch read from the charging state and limit, and the limit as the charger's current reading. */
function withBridgeObservation(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const state = values[STATE_CAPABILITY];
  const charging = values.evcharger_charging;
  const limit = values[LIMIT_CAPABILITY];
  const currentA = readChargerCurrentA(limit?.value);
  return withInstallationCurrentReading({
    ...values,
    ...(charging !== undefined && state !== undefined && typeof state.value === 'string' ? {
      evcharger_charging: {
        ...charging, value: isRunning(state.value, limit?.value), lastUpdated: switchDate(state, limit),
      },
    } : {}),
  }, currentA === undefined ? undefined : { currentA, lastUpdated: limit?.lastUpdated });
}

function bridgeOverlay(device: HomeyDeviceLike, capabilities: string[], values: DeviceCapabilityMap): DeviceEvOverlay {
  if (!matchesCharger(device)) return { kind: 'standard', capabilities, capabilityObj: values };
  return {
    kind: 'adapted', capabilities, capabilityObj: withBridgeObservation(values),
    // The charger keeps its current limit across a stop, so the planned
    // current goes out before the switch: an old high limit cannot start the session.
    controlAdapter: { activationEnabled: true, activationOrder: 'current_before_start' },
    binaryTarget: { kind: 'canonical' },
  };
}

/** A whole-amp current the charger can charge at from its device settings, or none. */
function readSettingCurrentA(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= MIN_CHARGING_CURRENT_A && value <= MAX_CHARGING_CURRENT_A ? value : undefined;
}

/**
 * The EV preset's range between `minCurrent` and `maxCurrent`: the app moves a
 * request outside them to the nearer one without an error, so PELS plans none
 * there. A minimum above the maximum says nothing and is left out. The maximum
 * stays a ceiling in `max`, so the ladder gains no step of its own at the top.
 */
function configureTargetPower(
  device: HomeyDeviceLike, config: TargetPowerConfigWithReachability,
): TargetPowerConfigWithReachability {
  if (!matchesCharger(device)) return config;
  const phases = resolveTargetPowerPresetPhaseCount(config.preset);
  if (config.enabled === false || !phases) return config;
  const minA = readSettingCurrentA(device.settings.minCurrent);
  const maxA = readSettingCurrentA(device.settings.maxCurrent);
  const ceilingW = maxA === undefined ? undefined : maxA * phases * PHASE_VOLTAGE;
  const hasFloor = minA !== undefined && minA > MIN_CHARGING_CURRENT_A && minA <= (maxA ?? MAX_CHARGING_CURRENT_A);
  return {
    ...config,
    ...(ceilingW !== undefined ? { max: Math.min(config.max ?? ceilingW, ceilingW) } : {}),
    ...(hasFloor ? { currentLimits: { minA, maxA: MAX_CHARGING_CURRENT_A } } : {}),
  };
}

// `carPhases` holds the app's default of 3 unless the owner sets one phase,
// so only single-phase charging is reported.
function resolvePhaseReport(device: HomeyDeviceLike): ChargerPhaseReport {
  return matchesCharger(device) && device.settings.carPhases === '1'
    ? { kind: 'reported', preset: 'ev_charger_1_phase' }
    : { kind: 'not_reported' };
}

/**
 * The device has the limit, whether or not it holds one yet: a freshly paired
 * charger leaves it empty until a limit is first set, and its read is then
 * withheld. A live limit report then restores its entry before the next
 * whole-device read restores its declaration.
 */
function hasLimit(device: HomeyDeviceLike): boolean {
  return device.capabilities.includes(LIMIT_CAPABILITY)
    || device.withheldCapabilityIds?.includes(LIMIT_CAPABILITY) === true
    || device.capabilitiesObj[LIMIT_CAPABILITY] !== undefined;
}

export const ocppBridgeAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: matchesCharger,
  matchesCapabilities: (capabilities) => ['evcharger_charging', STATE_CAPABILITY, 'charging_activity',
    'measure_current.offered'].every((id) => capabilities.includes(id)),
  overlay: bridgeOverlay,
  observation: (device) => {
    const values = standardDeviceAdapter.observation(device);
    return matchesCharger(device) ? withBridgeObservation(values) : values;
  },
  configureTargetPower,
  normalize: whileBuiltInControlEnabled((_snapshot, capabilityId, value, device) => {
    // The app's switch says "the charger draws now", not whether PELS lets the session run.
    if (capabilityId === 'evcharger_charging') return [];
    if (capabilityId === STATE_CAPABILITY && typeof value === 'string') {
      const limit = device.capabilitiesObj[LIMIT_CAPABILITY]?.value;
      return [{ capabilityId, value }, { capabilityId: 'evcharger_charging', value: isRunning(value, limit) }];
    }
    if (capabilityId !== LIMIT_CAPABILITY) return [{ capabilityId, value }];
    // A limit of 0 or back above it changes what an unchanged `plugged_in_paused` means.
    const paused = device.capabilitiesObj[STATE_CAPABILITY]?.value === 'plugged_in_paused';
    return [
      ...withInstallationCurrentReport({ capabilityId, value }, readChargerCurrentA(value)),
      ...(paused ? [{ capabilityId: 'evcharger_charging', value: isRunning('plugged_in_paused', value) }] : []),
    ];
  }),
  // Kept in the device's accepted read, so a state report is read against the current limit.
  readRules: () => ({ [LIMIT_CAPABILITY]: 'number' }),
  phaseReport: resolvePhaseReport,
  // Read from the charging state, the switch is no observation of PELS's own write.
  switchWrite: (snapshot, request): SwitchWrite => {
    const plain = standardDeviceAdapter.switchWrite(snapshot, request);
    return plain.kind === 'write' && typeof request.value === 'boolean'
      ? { ...plain, readBackAsWritten: false } : plain;
  },
  recoverSwitchWrite: (snapshot, _raw, request) => ocppBridgeAdapter.switchWrite(snapshot, request),
  currentBindings: (device) => (matchesCharger(device) && hasLimit(device)
    ? [cardOnlyCurrentBinding(device.id, CURRENT_CARD)] : []),
};
