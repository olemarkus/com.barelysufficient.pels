/**
 * The KEBA app (`se.cohen.keba`, `keba-p30` driver for the P20 and P30, local
 * UDP) at the SDK seam. See `notes/native-wiring/keba.md`.
 *
 * The app has neither `evcharger_charging` nor `evcharger_charging_state`.
 * Its setable `onoff` enables or disables charging, and the app's 10 s poll
 * publishes the charger's own enabled state on it. The plug and the session
 * arrive as two booleans, `plug_status` and `charge_status`. The adapter
 * reads and writes the switch on `onoff`, publishes it as
 * `evcharger_charging`, and derives the plug state from the booleans and the
 * switch.
 *
 * The charging current is `charge_power`, in amps and read-only: the app's
 * `set_charge_power` card sets the charger's current and the next poll
 * publishes the charger's own limit back on `charge_power`.
 *
 * The `keba-p40` driver has no switch, so it is not adapted.
 */
import { currentBeforeStartOverlay } from '../currentBeforeStartOverlay';
import type { DeviceAdapter, DeviceEvOverlay } from '../deviceAdapter';
import { whileBuiltInControlEnabled } from '../deviceAdapter';
import type { DeviceCapabilityMap } from '../managerControl';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import {
  cardOnlyCurrentBinding, newestDate, readBoolean, readChargerCurrentA, withInstallationCurrentReport,
  withSwitchAndPlugReport, withSwitchedChargerObservation, type ChargerCurrentCard, type DerivedPlugState,
} from '../switchedChargerReadings';

const DRIVER_IDS = new Set(['homey:app:se.cohen.keba:keba-p30', 'se.cohen.keba:keba-p30']);
const SWITCH_CAPABILITY = 'onoff';
const PLUG_CAPABILITY = 'plug_status';
const CHARGING_CAPABILITY = 'charge_status';
const CURRENT_CAPABILITY = 'charge_power';
const CURRENT_CARD: ChargerCurrentCard = {
  appUri: 'homey:app:se.cohen.keba',
  actionId: 'set_charge_power',
  currentArguments: (currentA) => ({ charge_power: currentA }),
};

function isKebaCharger(device: HomeyDeviceLike): boolean {
  return DRIVER_IDS.has(device.driverId.trim().toLowerCase());
}

type CapabilityReadings = Readonly<Partial<DeviceCapabilityMap>>;

/**
 * The plug state from the plug and session booleans and the switch: no car, a
 * car drawing, a car the switch holds off, or a connected car that takes
 * nothing. A missing or malformed reading leaves the state unread.
 */
function resolvePlugState(values: CapabilityReadings): DerivedPlugState | undefined {
  const plugged = readBoolean(values, PLUG_CAPABILITY);
  if (!plugged) return undefined;
  if (!plugged.value) return { value: 'plugged_out', lastUpdated: newestDate([plugged]) };
  const charging = readBoolean(values, CHARGING_CAPABILITY);
  const enabled = readBoolean(values, SWITCH_CAPABILITY);
  if (!charging || !enabled) return undefined;
  let value = 'plugged_in';
  if (charging.value) value = 'plugged_in_charging';
  else if (!enabled.value) value = 'plugged_in_paused';
  return { value, lastUpdated: newestDate([plugged, charging, enabled]) };
}

function withKebaObservation(device: HomeyDeviceLike, values: DeviceCapabilityMap): DeviceCapabilityMap {
  if (!isKebaCharger(device)) return values;
  const current = values[CURRENT_CAPABILITY];
  const currentA = readChargerCurrentA(current?.value);
  return withSwitchedChargerObservation(values, SWITCH_CAPABILITY, resolvePlugState(values),
    currentA === undefined ? undefined : { currentA, lastUpdated: current?.lastUpdated });
}

function kebaOverlay(device: HomeyDeviceLike, capabilities: string[], values: DeviceCapabilityMap): DeviceEvOverlay {
  if (!isKebaCharger(device)) return { kind: 'standard', capabilities, capabilityObj: values };
  const capabilityObj = withKebaObservation(device, values);
  return currentBeforeStartOverlay(capabilities, capabilityObj, SWITCH_CAPABILITY);
}

export const kebaAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isKebaCharger,
  matchesCapabilities: (capabilities) => [SWITCH_CAPABILITY, PLUG_CAPABILITY, CHARGING_CAPABILITY, CURRENT_CAPABILITY,
    'charge_power_selector'].every((id) => capabilities.includes(id)),
  overlay: kebaOverlay,
  observation: (device) => withKebaObservation(device, standardDeviceAdapter.observation(device)),
  normalize: whileBuiltInControlEnabled((_snapshot, capabilityId, value, device) => {
    if (capabilityId === CURRENT_CAPABILITY) {
      return withInstallationCurrentReport({ capabilityId, value }, readChargerCurrentA(value));
    }
    if (capabilityId !== SWITCH_CAPABILITY && capabilityId !== PLUG_CAPABILITY
      && capabilityId !== CHARGING_CAPABILITY) return [{ capabilityId, value }];
    return withSwitchAndPlugReport({ capabilityId, value }, SWITCH_CAPABILITY,
      resolvePlugState(device.capabilitiesObj));
  }),
  readRules: () => ({
    [PLUG_CAPABILITY]: 'boolean', [CHARGING_CAPABILITY]: 'boolean', [CURRENT_CAPABILITY]: 'number',
  }),
  currentBindings: (device) => isKebaCharger(device) ? [cardOnlyCurrentBinding(device.id, CURRENT_CARD)] : [],
};
