import { isCarLatitude, isCarLongitude, resolvePresenceAt, CAR_LATITUDE_CAPABILITY_ID,
  CAR_LONGITUDE_CAPABILITY_ID } from '../carPresence';
import { readCoordinates } from '../deviceCoordinates';
import type { HubHomeLocation } from '../hubHomeLocation';
import { toCapabilityTimestampMs } from '../managerControl';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import type { DeviceAdapterSession } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { ACKNOWLEDGED_CURRENT_CAPABILITY_ID } from '../deviceAdapter';
import { TESSIE_CURRENT, TESSIE_POWER, TESSIE_STATE, TESSIE_SWITCH, tessieChargingRules,
  resolveTessiePlugState, projectTessieRunningStep, tessieCurrentObservations, tessieMaximumCurrent } from './charging';

const observations = {
  ...tessieChargingRules,
  [CAR_LATITUDE_CAPABILITY_ID]: isCarLatitude,
  [CAR_LONGITUDE_CAPABILITY_ID]: isCarLongitude,
};

function observedValue(id: string, value: unknown): boolean {
  const rule = observations[id as keyof typeof observations];
  return typeof rule === 'function' ? rule(value) : rule !== undefined && typeof value === rule;
}

function readValue(values: HomeyDeviceLike['capabilitiesObj'], id: string) {
  const entry = values[id];
  const stamp = toCapabilityTimestampMs(entry?.lastUpdated);
  return stamp !== undefined && stamp <= Date.now() ? entry?.value : undefined;
}

function stationaryHomeSession(device: HomeyDeviceLike, home: HubHomeLocation): boolean {
  const values = device.capabilitiesObj;
  const state = readValue(values, TESSIE_STATE);
  const reachability = readValue(values, 'vehicle_state_status');
  const connected = state === 'Stopped' || state === 'Starting' || state === 'Charging';
  const reachable = reachability === 'Awake' || reachability === 'Asleep';
  if (!device.available || !connected || !reachable || readValue(values, 'shift_state') !== 'P') return false;
  const point = readCoordinates(readValue(values, CAR_LATITUDE_CAPABILITY_ID),
    readValue(values, CAR_LONGITUDE_CAPABILITY_ID));
  const homePoint = home.coordinates();
  return point !== undefined && homePoint !== undefined && resolvePresenceAt(point, homePoint) === 'home';
}

function mergeRead(
  previous: HomeyDeviceLike | undefined, device: HomeyDeviceLike, readAtMs: number,
): HomeyDeviceLike {
  const nowMs = Date.now();
  const observationsToKeep = Object.keys(observations).flatMap((id) => {
    const entry = device.capabilitiesObj[id];
    const prior = previous?.capabilitiesObj[id];
    const priorAt = toCapabilityTimestampMs(prior?.lastUpdated);
    const stamp = toCapabilityTimestampMs(entry?.lastUpdated);
    const validPrior = priorAt !== undefined && priorAt <= nowMs;
    if (validPrior && priorAt > (stamp ?? readAtMs)) return [[id, prior] as const];
    if (entry && stamp !== undefined && stamp > nowMs) {
      return [[id, validPrior ? prior : { ...entry, lastUpdated: undefined, value: undefined }] as const];
    }
    return [];
  });
  return { ...device, capabilitiesObj: { ...device.capabilitiesObj, ...Object.fromEntries(observationsToKeep) } };
}

function activityOffEvidence(
  device: HomeyDeviceLike | undefined, lastOnAt: number | undefined,
): number | 'awaiting_state' | 'other' {
  const state = device?.capabilitiesObj[TESSIE_STATE];
  if (state?.value === 'Charging' || state?.value === 'Starting') return 'awaiting_state';
  const at = toCapabilityTimestampMs(state?.lastUpdated);
  if (state?.value !== 'Stopped' || at === undefined || lastOnAt === undefined) return 'other';
  return at >= lastOnAt ? lastOnAt : 'awaiting_state';
}

export function createTessieSession(
  home: HubHomeLocation, matches: (device: HomeyDeviceLike) => boolean,
): DeviceAdapterSession {
  const devices = new Map<string, HomeyDeviceLike>();
  const lastOn = new Map<string, number>();
  let trustEpoch: string | undefined;
  const observeDevice = (device: HomeyDeviceLike, readAtMs: number) => {
    if (!matches(device)) return;
    const merged = mergeRead(devices.get(device.id), device, readAtMs);
    devices.set(device.id, merged);
    const binary = merged.capabilitiesObj[TESSIE_SWITCH];
    const at = toCapabilityTimestampMs(binary?.lastUpdated);
    if (binary?.value === true && at !== undefined) lastOn.set(device.id, at);
  };
  const eligible = (device: HomeyDeviceLike | undefined): boolean => {
    if (!device || !stationaryHomeSession(device, home)) return false;
    const power = readValue(device.capabilitiesObj, TESSIE_POWER);
    const charging = readValue(device.capabilitiesObj, TESSIE_SWITCH);
    // Keep pause available if the ceiling fell below the smallest current we can request.
    return typeof power === 'number' && typeof charging === 'boolean'
      && device.capabilitiesObj[TESSIE_SWITCH]?.setable === true
      && (charging || tessieMaximumCurrent(device) !== undefined);
  };
  return {
    ...standardDeviceAdapter.createSession(home),
    observeDevice,
    observeCapability: (id, capabilityId, value, pelsEcho) => {
      const device = devices.get(id);
      if (pelsEcho || !device || !Object.hasOwn(observations, capabilityId)) return;
      const previous = device.capabilitiesObj[capabilityId];
      const now = Date.now();
      observeDevice({ ...device, capabilitiesObj: { ...device.capabilitiesObj,
        [capabilityId]: observedValue(capabilityId, value)
          ? { ...previous, value, lastUpdated: new Date(now).toISOString() }
          : undefined,
      } }, now);
    },
    retainDevices: (inventory, completeness) => {
      if (completeness !== 'complete') return;
      const ids = new Set(inventory.map((device) => device.id));
      for (const id of devices.keys()) {
        if (ids.has(id)) continue;
        devices.delete(id);
        lastOn.delete(id);
      }
    },
    setTrustEpoch: (epoch) => {
      if (epoch === trustEpoch) return;
      trustEpoch = epoch;
      devices.clear();
      lastOn.clear();
    },
    observedIds: () => [...devices.keys()],
    observes: (id) => devices.has(id),
    controls: (snapshot) => snapshot.controlAdapter !== undefined
      && snapshot.capabilities?.includes(TESSIE_CURRENT) === true,
    assertAllowed: (device, readSetup, connected) => {
      if (!matches(device)) return;
      if (!connected || readSetup().confirmation !== 'vehicle' || !eligible(devices.get(device.id))) {
        throw new Error('Tessie charging requires a confirmed stationary charging session at home.');
      }
    },
    project: (snapshot, readSetup) => {
      const device = devices.get(snapshot.id);
      const optedIn = readSetup().confirmation === 'vehicle';
      const allowed = optedIn && eligible(device);
      const controlAdapter = snapshot.controlAdapter && { ...snapshot.controlAdapter,
        activityOffEvidence: activityOffEvidence(device, lastOn.get(snapshot.id)),
        unavailableStatus: allowed ? undefined : {
          kind: 'manual' as const, factText: null,
          reasonText: optedIn ? 'Waiting for the car to report a charging session at home'
            : 'Turn on “Control charging through this car” to let PELS control charging',
        },
      };
      if (!allowed || !device) return { ...snapshot, controlAdapter, available: false, measuredPowerKw: 0 };
      return projectTessieRunningStep({ ...snapshot, controlAdapter, available: device.available }, device);
    },
    controlEvents: (id, capabilityId, value) => {
      const device = devices.get(id);
      const event = { capabilityId, value };
      if (!device || ![TESSIE_CURRENT, TESSIE_STATE, TESSIE_POWER, TESSIE_SWITCH].includes(capabilityId)) {
        return [event];
      }
      const current = tessieCurrentObservations(device.capabilitiesObj);
      return [
        event,
        ...(capabilityId === TESSIE_STATE
          ? [{ capabilityId: 'ev_charging_state', value: resolveTessiePlugState(value) }] : []),
        ...Object.entries(current).flatMap(([id, entry]) => (
          id === ACKNOWLEDGED_CURRENT_CAPABILITY_ID && capabilityId !== TESSIE_CURRENT
            ? [] : [{ capabilityId: id, value: entry.value }]
        )),
      ];
    },
  };
}
