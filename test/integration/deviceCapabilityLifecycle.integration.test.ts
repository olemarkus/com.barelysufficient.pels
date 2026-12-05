import {
  mockHomeyInstance,
  resetMockHomey,
  setMockDrivers,
} from '../mocks/homey';
import * as homeyApi from '../../lib/device/transport/managerHomeyApi';
import { createApp, cleanupApps, getTransportSnapshotForTests } from '../utils/appTestUtils';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

// Use fake timers to prevent resource leaks from periodic refresh and control
// timing deterministically.
vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'] });

type ApiCapabilityObj = Record<string, { id: string; value?: unknown; lastUpdated?: string }>;

// A capability entry as Homey reports it: the value and the time it was observed.
const stamped = (id: string, value: unknown): ApiCapabilityObj[string] => ({
  id, value, lastUpdated: new Date().toISOString(),
});
type ApiDevice = {
  id: string;
  name: string;
  class: string;
  virtualClass: string | null;
  capabilities: string[];
  capabilitiesObj: ApiCapabilityObj;
  settings: Record<string, unknown>;
  energyObj?: Record<string, unknown> | null;
};

type SnapshotEntry = {
  id: string;
  deviceType?: string;
  binaryCapabilityId?: string;
  powerCapable?: boolean;
  measuredPowerKw?: number;
  evChargingState?: string;
  binaryControl?: { on: boolean };
  steppedLoadProfile?: unknown;
  targets?: unknown[];
};

const DEVICE_ID = 'device-a';
const onoffCap = (id: string) => `manager/devices/device/${id}/capability/onoff`;

// These specs assert what the PARSE produced — including `binaryCapabilityId`,
// the transport's own binding — so they read the transport's snapshot rather
// than the plan-input view, which carries no binding since stage 6 of the
// snapshot decomposition.
const findEntry = (id: string): SnapshotEntry | undefined => (
  (getTransportSnapshotForTests() as SnapshotEntry[]).find((entry) => entry.id === id)
);

describe('Device capability lifecycle across SDK pulls', () => {
  let deviceList: Record<string, ApiDevice>;

  beforeEach(() => {
    resetMockHomey();
    setMockDrivers({});
    vi.spyOn(homeyApi, 'getEnergyLiveReport').mockResolvedValue({ items: [] });
    deviceList = {};
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async () => deviceList);
    // Mark the lifecycle device managed/controllable so admission turns purely on
    // capabilities, not on the managed filter.
    mockHomeyInstance.settings.set('managed_devices', { [DEVICE_ID]: true });
    mockHomeyInstance.settings.set('controllable_devices', { [DEVICE_ID]: true });
    vi.clearAllTimers();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.clearAllTimers();
  });

  const pull = async (app: unknown) => {
    await (app as { refreshTargetDevicesSnapshot: () => Promise<void> }).refreshTargetDevicesSnapshot();
  };

  it('admits and drops a binary device as its core capabilities appear and disappear', async () => {
    const app = createApp();
    await app.onInit();
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    // Pull 1 — cold start with no controllable capabilities (only measure_power).
    // A non-EV device with no `onoff` and no target is not manageable: it never
    // enters the snapshot, so nothing is planned or written for it.
    deviceList = {
      [DEVICE_ID]: { ...HOMEY_DEVICE_FIELDS,
        id: DEVICE_ID,
        name: 'Socket',
        class: 'socket',
        virtualClass: 'appliance',
        capabilities: ['measure_power'],
        capabilitiesObj: { measure_power: stamped('measure_power', 0) },
        settings: {},
      },
    };
    await pull(app);
    expect(findEntry(DEVICE_ID)).toBeUndefined();

    // Pull 2 — gains `onoff` + a live `measure_power`. It becomes manageable and
    // power-limit capable: a binary, power-capable shed candidate.
    deviceList = {
      [DEVICE_ID]: { ...HOMEY_DEVICE_FIELDS,
        id: DEVICE_ID,
        name: 'Socket',
        class: 'socket',
        virtualClass: 'appliance',
        capabilities: ['onoff', 'measure_power'],
        capabilitiesObj: {
          onoff: stamped('onoff', true),
          measure_power: stamped('measure_power', 1500),
        },
        settings: {},
      },
    };
    await pull(app);
    const managed = findEntry(DEVICE_ID);
    expect(managed).toBeDefined();
    expect(managed?.deviceType).toBe('onoff');
    expect(managed?.binaryCapabilityId).toBe('onoff');
    expect(managed?.powerCapable).toBe(true);
    expect(managed?.binaryControl?.on).toBe(true);

    // Pull 3 — loses `onoff` again (still has measure_power, no target). It lacks
    // core control capabilities, so it drops back out of the managed snapshot and
    // no binary action is ever issued for it.
    deviceList = {
      [DEVICE_ID]: { ...HOMEY_DEVICE_FIELDS,
        id: DEVICE_ID,
        name: 'Socket',
        class: 'socket',
        virtualClass: 'appliance',
        capabilities: ['measure_power'],
        capabilitiesObj: { measure_power: stamped('measure_power', 1500) },
        settings: {},
      },
    };
    await pull(app);
    expect(findEntry(DEVICE_ID)).toBeUndefined();
    expect(putSpy).not.toHaveBeenCalledWith(onoffCap(DEVICE_ID), expect.anything());

    // Persisted user settings survive the drop (a re-appearing capability returns
    // the device as before — we never delete settings on a missing read).
    const managedSetting = mockHomeyInstance.settings.get('managed_devices') as Record<string, boolean>;
    const controllableSetting = mockHomeyInstance.settings.get('controllable_devices') as Record<string, boolean>;
    expect(managedSetting[DEVICE_ID]).toBe(true);
    expect(controllableSetting[DEVICE_ID]).toBe(true);
  });

  it('reads Homey Energy settings that describe no draw as no power reading, dropping the earlier one', async () => {
    const app = createApp();
    await app.onInit();
    const relay = (energyValueOn: number, watts: number): ApiDevice => ({ ...HOMEY_DEVICE_FIELDS,
      id: DEVICE_ID,
      name: 'Relay',
      class: 'socket',
      virtualClass: null,
      capabilities: ['onoff'],
      capabilitiesObj: { onoff: stamped('onoff', true) },
      settings: { energy_value_on: energyValueOn, energy_value_off: 0 },
      energyObj: { W: watts },
    });

    // "Energy used when on" describes a draw: Homey's figure is the device's reading.
    deviceList = { [DEVICE_ID]: relay(2000, 2000) };
    await pull(app);
    expect(findEntry(DEVICE_ID)).toMatchObject({ powerCapable: true, measuredPowerKw: 2 });

    // Homey cannot clear the field, so 0 is the owner's "no known draw". Homey
    // still reports 0 W, which is no reading, and the earlier one is not kept.
    deviceList = { [DEVICE_ID]: relay(0, 0) };
    await pull(app);
    const unmetered = findEntry(DEVICE_ID);
    expect(unmetered?.powerCapable).toBe(false);
    expect(unmetered?.measuredPowerKw).toBeUndefined();
  });

  it('controls a device without a stepped-load profile as a plain binary load', async () => {
    const app = createApp();
    await app.onInit();

    // Has a binary handle and power, but no stepped-load capability/profile, so it
    // is a binary device: no stepped-load classification, controlled via onoff.
    deviceList = {
      [DEVICE_ID]: { ...HOMEY_DEVICE_FIELDS,
        id: DEVICE_ID,
        name: 'Socket',
        class: 'socket',
        virtualClass: 'appliance',
        capabilities: ['onoff', 'measure_power'],
        capabilitiesObj: {
          onoff: stamped('onoff', true),
          measure_power: stamped('measure_power', 1500),
        },
        settings: {},
      },
    };
    await pull(app);

    const entry = findEntry(DEVICE_ID);
    expect(entry).toBeDefined();
    expect(entry?.deviceType).toBe('onoff');
    expect(entry?.binaryCapabilityId).toBe('onoff');
    expect(entry?.steppedLoadProfile).toBeUndefined();
  });

  it('keeps independent EV telemetry when its plug-state capability goes missing', async () => {
    const evId = 'charger-1';
    mockHomeyInstance.settings.set('managed_devices', { [evId]: true });
    mockHomeyInstance.settings.set('controllable_devices', { [evId]: true });

    const app = createApp();
    await app.onInit();

    // Pull 1 — a well-formed charger with switch and plug-state observations is admitted
    // and controlled through `evcharger_charging`.
    deviceList = {
      [evId]: { ...HOMEY_DEVICE_FIELDS,
        id: evId,
        name: 'Wallbox',
        class: 'evcharger',
        virtualClass: null,
        capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
        capabilitiesObj: {
          evcharger_charging: stamped('evcharger_charging', true),
          evcharger_charging_state: stamped('evcharger_charging_state', 'plugged_in_charging'),
          measure_power: stamped('measure_power', 7000),
        },
        settings: {},
      },
    };
    await pull(app);
    const charger = findEntry(evId);
    expect(charger).toBeDefined();
    expect(charger?.binaryCapabilityId).toBe('evcharger_charging');

    // Pull 2 — loses its plug-state capability. Independent power and control
    // remain visible; no connected/disconnected state or start may be invented.
    deviceList = {
      [evId]: { ...HOMEY_DEVICE_FIELDS,
        id: evId,
        name: 'Wallbox',
        class: 'evcharger',
        virtualClass: null,
        capabilities: ['evcharger_charging', 'measure_power'],
        capabilitiesObj: {
          evcharger_charging: stamped('evcharger_charging', true),
          measure_power: stamped('measure_power', 7000),
        },
        settings: {},
      },
    };
    const put = vi.spyOn(mockHomeyInstance.api, 'put');
    await pull(app);
    expect(findEntry(evId)).toMatchObject({
      id: evId, binaryCapabilityId: 'evcharger_charging', binaryControl: { on: true }, measuredPowerKw: 7,
    });
    expect(findEntry(evId)?.evChargingState).toBeUndefined();
    expect(put.mock.calls.some(([path, body]) => path === `manager/devices/device/${evId}/capability/evcharger_charging`
      && typeof body === 'object' && body !== null && 'value' in body && body.value === true)).toBe(false);
  });

  it('drops a step-only charger whose target-power range stops yielding a ladder', async () => {
    const evId = 'charger-2';
    mockHomeyInstance.settings.set('managed_devices', { [evId]: true });
    mockHomeyInstance.settings.set('controllable_devices', { [evId]: true });

    const app = createApp();
    await app.onInit();

    // Pull 1 — a charger with no binary handle at all: its only control axis is
    // the `target_power` ladder, which is what keeps it in the snapshot.
    const buildCharger = (max: number, step: number): ApiDevice => ({ ...HOMEY_DEVICE_FIELDS,
      id: evId,
      name: 'Step-only wallbox',
      class: 'evcharger',
      virtualClass: null,
      capabilities: ['target_power', 'evcharger_charging_state', 'measure_power'],
      capabilitiesObj: {
        target_power: {
          id: 'target_power', value: 3680, min: 0, max, step, setable: true, lastUpdated: new Date().toISOString(),
        } as ApiCapabilityObj[string],
        evcharger_charging_state: stamped('evcharger_charging_state', 'plugged_in_charging'),
        measure_power: stamped('measure_power', 3600),
      },
      settings: {},
    });

    deviceList = { [evId]: buildCharger(7360, 460) };
    await pull(app);
    const stepped = findEntry(evId);
    expect(stepped).toBeDefined();
    expect(stepped?.steppedLoadProfile).toBeDefined();

    // Pull 2 — the device now reports a range that produces no rung (a step
    // wider than the whole range). There is no such thing as stepped control
    // without a ladder, and this charger has no `onoff` and no
    // `evcharger_charging` to fall back to, so it leaves the snapshot exactly
    // as a binary device that loses `onoff` does.
    deviceList = { [evId]: buildCharger(100, 500) };
    await pull(app);
    expect(findEntry(evId)).toBeUndefined();
  });
});
