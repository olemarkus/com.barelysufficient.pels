/**
 * The community Alfen Pro-line/ACE app (`Alfen.ProlineSingle`, `alfen-ace`
 * driver, Modbus TCP) at the SDK seam. See `notes/native-wiring/alfen.md`.
 *
 * `max_current` is the socket's Modbus charging current, in whole amps. The app
 * reads it back and refreshes the setpoint before it expires. A write lifts
 * either kind of pause. The app can pause at 5 A under its own load balancing
 * or solar control and resume by itself. A write of `evcharger_charging = false`
 * sets `charging_paused` before setting 5 A and stops that automatic resume.
 */
import { isNativeSteppedLoadControlEnabled, type DeviceAdapter } from '../deviceAdapter';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from '../managerControl';
import type { HomeyDeviceLike } from '../../utils/types';
import {
  createCurrentSwitchChargerAdapter, CURRENT_SWITCH_MIN_CHARGING_A, readCurrentA,
} from '../currentSwitchCharger';

const CURRENT_CAPABILITY_ID = 'max_current';
const CURRENT_FLOW_CARD_ID = 'set_max_current';
/** Declared by every `alfen-ace` device; pairs with the current to tell this driver apart. */
const PAUSE_CAPABILITY_ID = 'charging_paused';
const PAUSE_CURRENT_A = 5;
const DRIVER_IDS = new Set(['homey:app:alfen.prolinesingle:alfen-ace', 'alfen.prolinesingle:alfen-ace']);

function isProlineCharger(device: HomeyDeviceLike): boolean {
  return DRIVER_IDS.has(device.driverId.trim().toLowerCase());
}

/** The charger's own phase register (`charge_phases`, '1' or '3'), else the `grid_phases` setting. */
function phases(device: HomeyDeviceLike, values: DeviceCapabilityMap | undefined): 1 | 3 | undefined {
  const reported = values?.charge_phases?.value;
  if (reported === '1' || reported === '3') return reported === '1' ? 1 : 3;
  const setting = device.settings.grid_phases;
  const parsed = typeof setting === 'string' ? Number(setting) : setting;
  return parsed === 1 || parsed === 3 ? parsed : undefined;
}

const currentSwitch = createCurrentSwitchChargerAdapter({
  currentCapabilityId: CURRENT_CAPABILITY_ID,
  currentFlowCardId: CURRENT_FLOW_CARD_ID,
  matches: isProlineCharger,
  matchesCapabilities: (capabilities) => capabilities.includes(CURRENT_CAPABILITY_ID)
    && (capabilities.includes(PAUSE_CAPABILITY_ID)
      || capabilities.every((id) => id === CURRENT_CAPABILITY_ID || id === CURRENT_FLOW_CARD_ID)),
  phases,
});

/** The switch tracks permission to charge. The current still reports the physical off step at 5 A. */
function readSwitch(values: HomeyDeviceLike['capabilitiesObj']) {
  const pause = values[PAUSE_CAPABILITY_ID];
  if (pause?.value === true) return { value: false, lastUpdated: toCapabilityTimestampMs(pause.lastUpdated) };
  const current = values[CURRENT_CAPABILITY_ID];
  if (!current) return undefined;
  const currentA = readCurrentA(current.value);
  if (currentA === undefined) return undefined;
  const on = currentA >= CURRENT_SWITCH_MIN_CHARGING_A
    || (currentA === PAUSE_CURRENT_A && pause?.value === false);
  if (!on || pause?.value !== false) return { value: on, lastUpdated: current.lastUpdated };
  const currentAt = toCapabilityTimestampMs(current.lastUpdated);
  const pauseAt = toCapabilityTimestampMs(pause.lastUpdated);
  const lastUpdated = pauseAt !== undefined && (currentAt === undefined || pauseAt > currentAt) ? pauseAt : currentAt;
  return { value: true, lastUpdated };
}

export const alfenProlineAdapter: DeviceAdapter = {
  ...currentSwitch,
  readRules: (device) => isProlineCharger(device)
    ? { ...currentSwitch.readRules(device), [PAUSE_CAPABILITY_ID]: 'boolean' }
    : {},
  finalizeObservation: (controlAdapter, capabilities, values) => {
    if (!isNativeSteppedLoadControlEnabled({ controlAdapter }) || !capabilities.includes(CURRENT_CAPABILITY_ID)) {
      return values;
    }
    const charging = values.evcharger_charging;
    const observation = readSwitch(values);
    return charging && observation
      ? { ...values, evcharger_charging: { ...charging, ...observation } }
      : values;
  },
  normalize: (snapshot, capabilityId, value, device) => {
    const readsCurrent = capabilityId === CURRENT_CAPABILITY_ID && readCurrentA(value) !== undefined;
    const readsPause = capabilityId === PAUSE_CAPABILITY_ID && typeof value === 'boolean';
    if (!isNativeSteppedLoadControlEnabled(snapshot) || !snapshot.capabilities?.includes(CURRENT_CAPABILITY_ID)
      || (!readsCurrent && !readsPause)) return currentSwitch.normalize(snapshot, capabilityId, value, device);
    // Transport has already committed the typed source report to this raw read.
    const observation = readSwitch(device.capabilitiesObj);
    const report = { capabilityId, value };
    return observation ? [report, { capabilityId: 'evcharger_charging', value: observation.value }] : [report];
  },
};
