import type { DeviceAdapter } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { carChargeLimitBinding } from '../carChargeLimit';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { carCoordinateBindings } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// A Tesla read through Tessie (`com.adamnoren.tessie`, driver `car`,
// `notes/native-wiring/tessie.md`). The car publishes its battery level as
// `measure_battery` and its plug state as `charging_status`, with the Tesla
// charging states (Disconnected, Starting, Charging, Stopped, Complete,
// NoPower) instead of Homey's `ev_charging_state`. PELS reads that state as
// `ev_charging_state`, so the car can be matched to the charger it is plugged
// into like any other car. PELS sends it nothing but the app's wake card
// (`carWakeAction`).
const TESSIE_CAR_DRIVER_IDS: ReadonlySet<string> = new Set(['homey:app:com.adamnoren.tessie:car']);

const VENDOR_STATE = 'charging_status';
const STANDARD_STATE = 'ev_charging_state';
const car = bindCarCapabilities([
  carChargeLimitBinding('charge_limit', (value) => (
    typeof value === 'number' && value >= 0.5 && value <= 1 ? Math.round(value * 1_000) / 10 : undefined
  )),
  ...carCoordinateBindings('measure_latitude', 'measure_longitude'),
]);

const isTessieCar = (device: HomeyDeviceLike): boolean => TESSIE_CAR_DRIVER_IDS.has(device.driverId);

/** The plug state a Tesla charging state reports; null where it reports none (NoPower or unknown). */
export const resolveTessiePlugState = (value: unknown): string | null => {
  switch (value) {
    case 'Disconnected': return 'plugged_out';
    case 'Charging': return 'plugged_in_charging';
    case 'Starting': case 'Stopped': return 'plugged_in_paused';
    case 'Complete': return 'plugged_in_finished';
    default: return null;
  }
};

/** Only a read that declares the vendor state and not the standard one is renamed. */
const readsVendorState = (device: HomeyDeviceLike): boolean => (
  device.capabilities.includes(VENDOR_STATE) && !device.capabilities.includes(STANDARD_STATE)
);

function projectTessieRead(device: HomeyDeviceLike): HomeyDeviceLike {
  if (!readsVendorState(device)) return device;
  const capabilitiesObj = Object.fromEntries(Object.entries(device.capabilitiesObj).map(([capabilityId, entry]) => (
    capabilityId === VENDOR_STATE && entry !== undefined
      ? [STANDARD_STATE, { ...entry, id: STANDARD_STATE, value: resolveTessiePlugState(entry.value) }]
      : [capabilityId, entry]
  )));
  return {
    ...device,
    capabilities: device.capabilities.map((capabilityId) => (
      capabilityId === VENDOR_STATE ? STANDARD_STATE : capabilityId
    )),
    capabilitiesObj,
  };
}

export const tessieCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isTessieCar,
  carWakeAction: (device) => ({
    kind: 'app_action', appUri: 'homey:app:com.adamnoren.tessie',
    step: { deviceId: device.id, actionId: 'wake', args: {} },
  }),
  projectRead: (device) => [car.project(projectTessieRead(device))],
  // `device` is the accepted read: once renamed, a live state report reads as the standard one.
  routeReport: (device, capabilityId, value) => (
    capabilityId === VENDOR_STATE && device.capabilities.includes(STANDARD_STATE)
    && !device.capabilities.includes(VENDOR_STATE)
      ? { deviceId: device.id, capabilityId: STANDARD_STATE, value: resolveTessiePlugState(value) }
      : car.route(device, capabilityId, value)
  ),
};
