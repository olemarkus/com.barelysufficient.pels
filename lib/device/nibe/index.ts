import type { CapabilityWrite, DeviceAdapter } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// Nibe heatpumps exposes a room pair on the legacy drivers and the 2.0 model drivers.
const NIBE_APP_URI = 'homey:app:com.nibe.myuplink';
const NIBE_DRIVER_IDS: ReadonlySet<string> = new Set([
  'heatpump', 's-series',
  'f1145', 'f1155', 'f1245', 'f1255', 'f1345', 'f1355', 'f370', 'f470', 'f730', 'f750',
  'f-smo20', 'f-smo40', 'f-vvm225', 'f-vvm310', 'f-vvm320', 'f-vvm325', 'f-vvm500',
  's1155', 's1156', 's1255', 's1256', 's735', 'smo-s40', 'vvm-s320', 'vvm-s325', 'vvm-s500',
].map((id) => `${NIBE_APP_URI}:${id}`));

const ROOM_TARGET = 'target_temperature.room';
const ROOM_MEASURE = 'measure_temperature.room';
const TARGET = 'target_temperature';
const MEASURE = 'measure_temperature';
// Marks the projected device view, including when validation withholds a reading.
const PROJECTED_ROOM_PAIR = Symbol('projectedNibeRoomPair');
/** Vendor capability → the standard one PELS reads it as. */
const STANDARD_BY_VENDOR: Readonly<Record<string, string>> = { [ROOM_TARGET]: TARGET, [ROOM_MEASURE]: MEASURE };

const isNibePump = (device: HomeyDeviceLike): boolean => device.ownerUri === NIBE_APP_URI
  && NIBE_DRIVER_IDS.has(device.driverId);

/** The vendor pair is read as the standard one only when the app declares both halves and no standard pair. */
const declaresRoomPair = (device: HomeyDeviceLike): boolean => device.capabilities.includes(ROOM_TARGET)
  && device.capabilities.includes(ROOM_MEASURE)
  && !device.capabilities.includes(TARGET) && !device.capabilities.includes(MEASURE)
  && device.capabilitiesObj[ROOM_TARGET]?.setable === true;

const readsRoomPair = (device: HomeyDeviceLike): boolean => PROJECTED_ROOM_PAIR in device;

function projectRoomPair(device: HomeyDeviceLike) {
  if (!declaresRoomPair(device)) return device;
  const capabilitiesObj = Object.fromEntries(Object.entries(device.capabilitiesObj).map(([capabilityId, entry]) => {
    const standard = STANDARD_BY_VENDOR[capabilityId];
    if (standard === undefined || entry === undefined) return [capabilityId, entry];
    return [standard, { ...entry, id: standard }];
  }));
  return {
    ...device,
    [PROJECTED_ROOM_PAIR]: true,
    capabilities: device.capabilities.map((capabilityId) => STANDARD_BY_VENDOR[capabilityId] ?? capabilityId),
    capabilitiesObj,
  };
}

const reportedRoomCapabilityId = (device: HomeyDeviceLike, capabilityId: string): string => (
  readsRoomPair(device) ? STANDARD_BY_VENDOR[capabilityId] ?? capabilityId : capabilityId
);

const writeRoomSetpoint = (device: HomeyDeviceLike, request: CapabilityWrite): CapabilityWrite => (
  request.capabilityId === TARGET && readsRoomPair(device) ? { ...request, capabilityId: ROOM_TARGET } : request
);

export const nibeMyUplinkAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isNibePump,
  projectRead: (device) => [projectRoomPair(device)],
  routeReport: (device, capabilityId, value) => ({
    deviceId: device.id, capabilityId: reportedRoomCapabilityId(device, capabilityId), value,
  }),
  capabilityWrite: writeRoomSetpoint,
};

const NIBE_LIVE_DRIVER_IDS: ReadonlySet<string> = new Set([
  'homey:app:com.nibe.local:nibe_s',
  'homey:app:com.nibe.local:nibe_f',
]);

export const nibeLiveMainAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.class === 'heatpump' && (
    NIBE_LIVE_DRIVER_IDS.has(device.driverId)
    || (device.realDriverId !== undefined && NIBE_LIVE_DRIVER_IDS.has(device.realDriverId))
  ),
  // Main reports pump status. The function devices expose the actual controls.
  projectRead: () => [],
};
