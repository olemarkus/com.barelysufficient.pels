/**
 * The Smappee app's EV Wall charger (`com.smappee`, `ev-wall` driver, Smappee
 * cloud and MQTT) at the SDK seam. See `notes/native-wiring/smappee.md`.
 *
 * The setable `charging_mode` (`normal`, `smart`, `paused`) is the only
 * control: a write PUTs the connector's mode to the Smappee cloud, and the
 * charger's MQTT charging state publishes the mode back. `cable_connected`
 * and a "the connector is charging now" reading carry the IEC state: the 1.3
 * app names that reading `charging`; the 1.4 app removes `charging` and
 * publishes it as its own `evcharger_charging`. The adapter reads both as
 * `charging` and derives the plug state from the connector, cable and mode.
 * PELS reads its switch from the mode and writes `normal` or `paused`. The
 * adapter recognizes EV Walls paired under Homey's `other` class.
 *
 * The app offers no current control (`dim` is the charger LED's brightness):
 * PELS starts and stops this charger only.
 */
import type { CapabilityUpdate, DeviceAdapter, DeviceEvOverlay, SwitchWrite } from '../deviceAdapter';
import { whileBuiltInControlEnabled } from '../deviceAdapter';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from '../managerControl';
import type { CapabilityValue, HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const DRIVER_IDS = new Set(['homey:app:com.smappee:ev-wall', 'com.smappee:ev-wall']);
const MODE_CAPABILITY = 'charging_mode';
const CONNECTED_CAPABILITY = 'cable_connected';
/** Connector observation in the accepted read. The 1.3 app already uses this ID. */
const CHARGING_CAPABILITY = 'charging';
/** PELS's mode-derived switch, also the app's connector observation on 1.4. */
const SWITCH_CAPABILITY = 'evcharger_charging';
const PLUG_STATE_CAPABILITY = 'evcharger_charging_state';
const PAUSED_MODE = 'paused';
/** The mode PELS resumes a session in: standard charging, which follows PELS's start and stop. */
const RESUME_MODE = 'normal';
const MODES: ReadonlySet<string> = new Set(['normal', 'smart', PAUSED_MODE]);

function isSmappeeEvWall(device: HomeyDeviceLike): boolean {
  return DRIVER_IDS.has(device.driverId.trim().toLowerCase());
}

type CapabilityReadings = Readonly<Partial<DeviceCapabilityMap>>;

function readMode(values: CapabilityReadings): CapabilityValue<string> | undefined {
  const mode = values[MODE_CAPABILITY];
  return typeof mode?.value === 'string' && MODES.has(mode.value) ? { ...mode, value: mode.value } : undefined;
}

function readBoolean(values: CapabilityReadings, capabilityId: string): CapabilityValue<boolean> | undefined {
  const capability = values[capabilityId];
  return typeof capability?.value === 'boolean' ? { ...capability, value: capability.value } : undefined;
}

/**
 * Read the app's connector separately from PELS's mode-derived switch, even
 * when the connector is unset after migration. Live reports use the same ID
 * so an accepted value survives a later read that still has no connector value.
 */
function projectConnectorRead(device: HomeyDeviceLike): HomeyDeviceLike {
  if (!device.capabilities.includes(SWITCH_CAPABILITY)) return device;
  const { [SWITCH_CAPABILITY]: connector, ...readings } = device.capabilitiesObj;
  return {
    ...device,
    capabilities: [
      ...device.capabilities.filter((id) => id !== SWITCH_CAPABILITY && id !== CHARGING_CAPABILITY),
      CHARGING_CAPABILITY,
    ],
    capabilitiesObj: {
      ...readings,
      [CHARGING_CAPABILITY]: connector && { ...connector, id: CHARGING_CAPABILITY, setable: false },
    },
  };
}

function newestDate(readings: readonly CapabilityValue<unknown>[]): string | undefined {
  const dates = readings.flatMap((reading) => {
    const at = toCapabilityTimestampMs(reading.lastUpdated);
    return at === undefined ? [] : [at];
  });
  return dates.length === 0 ? undefined : new Date(Math.max(...dates)).toISOString();
}

/**
 * The plug state from the cable, the connector reading and the mode. No cable
 * is no car; a charging connector charges; a paused mode holds the car off;
 * otherwise the car is connected and takes nothing. A missing reading leaves
 * the state unread.
 */
function resolvePlugState(
  values: CapabilityReadings, mode: CapabilityValue<string> | undefined,
): CapabilityValue<string> | undefined {
  const connected = readBoolean(values, CONNECTED_CAPABILITY);
  if (!connected) return undefined;
  if (!connected.value) return { value: 'plugged_out', lastUpdated: newestDate([connected]) };
  const charging = readBoolean(values, CHARGING_CAPABILITY);
  if (!charging || !mode) return undefined;
  let value = 'plugged_in';
  if (charging.value) value = 'plugged_in_charging';
  else if (mode.value === PAUSED_MODE) value = 'plugged_in_paused';
  return { value, lastUpdated: newestDate([connected, charging, mode]) };
}

function withSmappeeObservation(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const mode = readMode(values);
  const plugState = resolvePlugState(values, mode);
  const {
    [SWITCH_CAPABILITY]: _switch, [PLUG_STATE_CAPABILITY]: _plugState, ...readings
  } = values;
  return {
    ...readings,
    ...(mode ? { [SWITCH_CAPABILITY]: { ...mode, value: mode.value !== PAUSED_MODE } } : {}),
    ...(plugState ? { [PLUG_STATE_CAPABILITY]: plugState } : {}),
  };
}

function smappeeOverlay(device: HomeyDeviceLike, capabilities: string[], values: DeviceCapabilityMap): DeviceEvOverlay {
  if (!isSmappeeEvWall(device)) return { kind: 'standard', capabilities, capabilityObj: values };
  const capabilityObj = withSmappeeObservation(values);
  const derived = [SWITCH_CAPABILITY, PLUG_STATE_CAPABILITY];
  return {
    kind: 'adapted',
    capabilities: [
      ...capabilities.filter((id) => !derived.includes(id)),
      ...derived.filter((id) => capabilityObj[id] !== undefined),
    ],
    capabilityObj,
    controlAdapter: { kind: 'capability_adapter', activationRequired: false, activationEnabled: true },
    binaryTarget: { kind: 'capability', writeCapabilityId: MODE_CAPABILITY,
      observationCapabilityId: SWITCH_CAPABILITY },
  };
}

/** The accepted raw read already contains the live report under its projected ID. */
function normalizeReport(capabilityId: string, value: unknown, device: HomeyDeviceLike): CapabilityUpdate[] {
  if (capabilityId === PLUG_STATE_CAPABILITY) return [];
  const connectorReport = capabilityId === CHARGING_CAPABILITY;
  if (connectorReport && typeof value !== 'boolean') return [];
  if (!connectorReport && capabilityId !== MODE_CAPABILITY && capabilityId !== CONNECTED_CAPABILITY) {
    return [{ capabilityId, value }];
  }
  const values = device.capabilitiesObj;
  const plugState = resolvePlugState(values, readMode(values));
  return [
    { capabilityId, value },
    ...(capabilityId === MODE_CAPABILITY && typeof value === 'string' && MODES.has(value)
      ? [{ capabilityId: SWITCH_CAPABILITY, value: value !== PAUSED_MODE }] : []),
    ...(plugState ? [{ capabilityId: PLUG_STATE_CAPABILITY, value: plugState.value }] : []),
  ];
}

/**
 * A switch request becomes the connector's mode. The app sets the mode on
 * Homey as soon as the cloud accepts it, before the charger reports it, so the
 * write is no observation: the switch is read from the reported mode.
 */
function switchWrite(...args: Parameters<DeviceAdapter['switchWrite']>): SwitchWrite {
  const [snapshot, request] = args;
  const plain = standardDeviceAdapter.switchWrite(snapshot, request);
  if (plain.kind !== 'write' || plain.write.capabilityId !== MODE_CAPABILITY || typeof request.value !== 'boolean') {
    return plain;
  }
  return {
    kind: 'write',
    write: { capabilityId: MODE_CAPABILITY, value: request.value ? RESUME_MODE : PAUSED_MODE },
    readBackAsWritten: false,
  };
}

export const smappeeAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isSmappeeEvWall,
  matchesCapabilities: (capabilities) => [MODE_CAPABILITY, CONNECTED_CAPABILITY]
    .every((id) => capabilities.includes(id))
    && (capabilities.includes(CHARGING_CAPABILITY) || capabilities.includes(SWITCH_CAPABILITY)),
  // The 1.3 app files the EV Wall under Homey's `other` class.
  identity: (device) => isSmappeeEvWall(device)
    ? { ...device, class: 'evcharger', virtualClass: 'evcharger' } : device,
  projectRead: (device) => [projectConnectorRead(device)],
  routeReport: (device, capabilityId, value) => ({
    deviceId: device.id, capabilityId: capabilityId === SWITCH_CAPABILITY ? CHARGING_CAPABILITY : capabilityId, value,
  }),
  overlay: smappeeOverlay,
  observation: (device) => withSmappeeObservation(standardDeviceAdapter.observation(device)),
  normalize: whileBuiltInControlEnabled((_snapshot, capabilityId, value, device) => (
    normalizeReport(capabilityId, value, device)
  )),
  readRules: () => ({
    [MODE_CAPABILITY]: 'string', [CONNECTED_CAPABILITY]: 'boolean', [CHARGING_CAPABILITY]: 'boolean',
  }),
  switchWrite,
  recoverSwitchWrite: (snapshot, _raw, request) => switchWrite(snapshot, request),
};
