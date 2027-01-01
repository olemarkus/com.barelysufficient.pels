import { createApp, cleanupApps, getTransportSnapshotForTests } from '../utils/appTestUtils';
import { declareFlowBackedCards, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import type { TargetDeviceSnapshot, EvObservedProbe, MeasuredPowerObservedProbe } from '../../packages/contracts/src/types';
import { FLOW_REPORTED_DEVICE_CAPABILITIES } from '../../lib/utils/settingsKeys';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'] });

const flushPromises = () => new Promise((resolve) => process.nextTick(resolve));

// Homey dates every capability value it reports, at the time it observed it.
const nowIso = () => new Date().toISOString();

const buildBinaryApiDevice = (overrides?: Partial<{
  id: string;
  name: string;
  onoff: boolean;
  onoffLastUpdated: string;
  measurePower: number;
  measurePowerLastUpdated: string;
  measurePowerCapabilityId: string;
  capabilities: string[];
}>) => ({ ...HOMEY_DEVICE_FIELDS,
  id: overrides?.id ?? 'binary-1',
  name: overrides?.name ?? 'Binary Relay',
  class: 'socket',
  virtualClass: null,
  capabilities: overrides?.capabilities ?? ['onoff'],
  capabilitiesObj: {
    onoff: {
      id: 'onoff',
      value: overrides?.onoff ?? true,
      lastUpdated: overrides?.onoffLastUpdated ?? nowIso(),
    },
    ...(typeof overrides?.measurePower === 'number' ? {
      [overrides?.measurePowerCapabilityId ?? 'measure_power']: {
        id: overrides?.measurePowerCapabilityId ?? 'measure_power',
        value: overrides.measurePower,
        lastUpdated: overrides?.measurePowerLastUpdated ?? nowIso(),
      },
    } : {}),
  },
  settings: {},
});

const buildEvApiDevice = (overrides?: Partial<{
  id: string;
  name: string;
  capabilities: string[];
  evchargerCharging: boolean;
  evchargerChargingState: string;
  carConnected: boolean;
}>) => ({ ...HOMEY_DEVICE_FIELDS,
  id: overrides?.id ?? 'ev-1',
  name: overrides?.name ?? 'Garage Charger',
  class: 'evcharger',
  virtualClass: null,
  capabilities: overrides?.capabilities ?? ['evcharger_charging'],
  capabilitiesObj: {
    evcharger_charging: { id: 'evcharger_charging', value: overrides?.evchargerCharging ?? false, lastUpdated: nowIso() },
    ...(typeof overrides?.evchargerChargingState === 'string' ? {
      evcharger_charging_state: {
        id: 'evcharger_charging_state',
        value: overrides.evchargerChargingState,
        lastUpdated: nowIso(),
      },
    } : {}),
    ...(typeof overrides?.carConnected === 'boolean' ? {
      'alarm_generic.car_connected': {
        id: 'alarm_generic.car_connected',
        value: overrides.carConnected,
        lastUpdated: nowIso(),
      },
    } : {}),
  },
  settings: {},
});

function getSnapshot(): (TargetDeviceSnapshot & EvObservedProbe & MeasuredPowerObservedProbe)[] {
  // The TRANSPORT's snapshot: these specs assert admission AND the parse's own
  // `binaryCapabilityId`, which the plan-input view no longer carries (stage 6
  // of the snapshot decomposition). Admission is identical through either.
  return (getTransportSnapshotForTests()) ?? [];
}

function withoutSnapshotFreshness(snapshot: TargetDeviceSnapshot[]): Array<Omit<
TargetDeviceSnapshot,
'lastFreshDataMs' | 'lastUpdated'
>> {
  return snapshot.map((entry) => {
    const {
      lastFreshDataMs: _lastFreshDataMs,
      lastUpdated: _lastUpdated,
      ...rest
    } = entry;
    return rest;
  });
}

async function runAction(cardId: string, args: Record<string, unknown>): Promise<void> {
  await mockHomeyInstance.flow._actionCardListeners[cardId](args);
  await flushPromises();
}

describe('Flow-backed device support', () => {
  beforeEach(() => {
    setMockDrivers({});
    resetMockHomey();
    declareFlowBackedCards();
    vi.clearAllTimers();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
  });

  it('admits binary devices only after reported onoff when native power exists', async () => {
    const get = vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'binary-1': buildBinaryApiDevice({
        capabilities: ['measure_power'],
        measurePower: 1200,
      }),
    });
    const app = createApp();
    await app.onInit();
    await app.refreshTargetDevicesSnapshot();

    expect(getSnapshot().find((device) => device.id === 'binary-1')).toBeUndefined();

    get.mockClear();
    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'on' });
    expect(get.mock.calls.filter(([path]) => String(path).startsWith('manager/devices/device'))).toEqual([]);
    const entry = getSnapshot().find((device) => device.id === 'binary-1');
    expect(entry).toEqual(expect.objectContaining({
      id: 'binary-1',
      flowBacked: true,
      binaryControl: { on: true },
      measuredPowerKw: 1.2,
      binaryCapabilityId: 'onoff',
      canSetControl: true,
    }));
  });

  it('admits a newly discovered Flow target using one scoped Homey read', async () => {
    const rawDevice = buildBinaryApiDevice({
      capabilities: ['measure_power'], measurePower: 1200,
    });
    const get = vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path) => {
      if (path === 'manager/devices/device/binary-1') return rawDevice;
      return {};
    });
    const app = createApp();
    await app.onInit();
    get.mockClear();

    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'on' });

    expect(get.mock.calls.filter(([path]) => String(path).startsWith('manager/devices/device')))
      .toEqual([['manager/devices/device/binary-1']]);
    expect(getSnapshot().find((device) => device.id === 'binary-1')).toEqual(expect.objectContaining({
      flowBacked: true, binaryControl: { on: true }, measuredPowerKw: 1.2,
    }));
  });

  it('treats a Flow-reported outside off as a capability observation', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'binary-1': buildBinaryApiDevice({ capabilities: ['measure_power'], measurePower: 1200 }),
    });
    mockHomeyInstance.settings.set('managed_devices', { 'binary-1': true });
    mockHomeyInstance.settings.set('controllable_devices', { 'binary-1': true });
    mockHomeyInstance.settings.set('respect_external_off_devices', { 'binary-1': true });
    const app = createApp();
    await app.onInit();
    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'on' });

    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'off' });

    expect(mockHomeyInstance.settings.get('external_off_hold.binary-1')).toBe(true);
    expect(app.observer.getObservedState('binary-1')).toEqual(expect.objectContaining({ binaryControl: { on: false } }));
  });

  it('ignores flow reports for capabilities already present natively', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'binary-1': buildBinaryApiDevice({
        capabilities: ['onoff', 'measure_power'],
        measurePower: 850,
      }),
    });
    const app = createApp();
    await app.onInit();
    await app.refreshTargetDevicesSnapshot();

    const initialEntry = getSnapshot().find((device) => device.id === 'binary-1');
    expect(initialEntry).toEqual(expect.objectContaining({
      id: 'binary-1',
      measuredPowerKw: 0.85,
    }));
    expect(initialEntry?.flowBacked).toBeUndefined();

    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'on' });

    expect(getSnapshot().find((device) => device.id === 'binary-1')).toEqual(expect.objectContaining({
      id: 'binary-1',
      binaryControl: { on: true },
      measuredPowerKw: 0.85,
    }));
    expect(getSnapshot().find((device) => device.id === 'binary-1')?.flowBacked).toBeUndefined();
  });

  it('does not admit a binary device when only dotted native power exists and flow reports onoff', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'binary-1': buildBinaryApiDevice({
        capabilities: ['measure_power.l1'],
        measurePowerCapabilityId: 'measure_power.l1',
        measurePower: 400,
      }),
    });
    const app = createApp();
    await app.onInit();
    await app.refreshTargetDevicesSnapshot();

    expect(getSnapshot().find((device) => device.id === 'binary-1')).toBeUndefined();

    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'on' });

    expect(getSnapshot().find((device) => device.id === 'binary-1')).toBeUndefined();
  });

  it('admits EV chargers only after reported charging, car connected, and resumable when native power exists', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'ev-1': {
        ...buildEvApiDevice({ capabilities: ['measure_power'] }),
        capabilitiesObj: {
          ...buildEvApiDevice({ capabilities: ['measure_power'] }).capabilitiesObj,
          measure_power: { id: 'measure_power', value: 7200, lastUpdated: nowIso() },
        },
      },
    });
    const app = createApp();
    await app.onInit();
    await app.refreshTargetDevicesSnapshot();

    expect(getSnapshot().find((device) => device.id === 'ev-1')).toBeUndefined();

    await runAction('report_flow_backed_device_evcharger_charging', { device: 'ev-1', state: 'on' });
    expect(getSnapshot().find((device) => device.id === 'ev-1')).toBeUndefined();

    await runAction('report_flow_backed_device_evcharger_car_connected', {
      device: 'ev-1',
      state: 'connected',
    });
    expect(getSnapshot().find((device) => device.id === 'ev-1')).toBeUndefined();

    await runAction('report_flow_backed_device_evcharger_resumable', {
      device: 'ev-1',
      state: 'yes',
    });
    const entry = getSnapshot().find((device) => device.id === 'ev-1');
    expect(entry).toEqual(expect.objectContaining({
      id: 'ev-1',
      flowBacked: true,
      binaryControl: { on: true },
      evChargingState: 'plugged_in_charging',
      measuredPowerKw: 7.2,
      binaryCapabilityId: 'evcharger_charging',
      canSetControl: true,
    }));
  });

  it('synthesizes a paused EV charging state from car connected plus charging off plus resumable yes', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'ev-1': {
        ...buildEvApiDevice({ capabilities: ['measure_power'] }),
        capabilitiesObj: {
          ...buildEvApiDevice({ capabilities: ['measure_power'] }).capabilitiesObj,
          measure_power: { id: 'measure_power', value: 0, lastUpdated: nowIso() },
        },
      },
    });
    const app = createApp();
    await app.onInit();

    await runAction('report_flow_backed_device_evcharger_charging', { device: 'ev-1', state: 'off' });
    await runAction('report_flow_backed_device_evcharger_car_connected', { device: 'ev-1', state: 'connected' });
    await runAction('report_flow_backed_device_evcharger_resumable', { device: 'ev-1', state: 'yes' });

    expect(getSnapshot().find((device) => device.id === 'ev-1')).toEqual(expect.objectContaining({
      id: 'ev-1',
      binaryControl: { on: false },
      evChargingState: 'plugged_in_paused',
      measuredPowerKw: 0,
    }));
  });

  it('synthesizes a connected EV charging state from car connected plus charging off plus resumable no', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'ev-1': {
        ...buildEvApiDevice({ capabilities: ['measure_power'] }),
        capabilitiesObj: {
          ...buildEvApiDevice({ capabilities: ['measure_power'] }).capabilitiesObj,
          measure_power: { id: 'measure_power', value: 0, lastUpdated: nowIso() },
        },
      },
    });
    const app = createApp();
    await app.onInit();

    await runAction('report_flow_backed_device_evcharger_charging', { device: 'ev-1', state: 'off' });
    await runAction('report_flow_backed_device_evcharger_car_connected', { device: 'ev-1', state: 'connected' });
    await runAction('report_flow_backed_device_evcharger_resumable', { device: 'ev-1', state: 'no' });

    expect(getSnapshot().find((device) => device.id === 'ev-1')).toEqual(expect.objectContaining({
      id: 'ev-1',
      binaryControl: { on: false },
      evChargingState: 'plugged_in',
      measuredPowerKw: 0,
    }));
  });

  it('does not acknowledge native car-connected support unless flow reports it', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'ev-1': {
        ...buildEvApiDevice({
          capabilities: ['measure_power', 'alarm_generic.car_connected'],
          carConnected: true,
        }),
        capabilitiesObj: {
          ...buildEvApiDevice({
            capabilities: ['measure_power', 'alarm_generic.car_connected'],
            carConnected: true,
          }).capabilitiesObj,
          measure_power: { id: 'measure_power', value: 7200, lastUpdated: nowIso() },
        },
      },
    });
    const app = createApp();
    await app.onInit();
    await app.refreshTargetDevicesSnapshot();

    expect(getSnapshot().find((device) => device.id === 'ev-1')).toBeUndefined();

    await runAction('report_flow_backed_device_evcharger_charging', { device: 'ev-1', state: 'on' });
    expect(getSnapshot().find((device) => device.id === 'ev-1')).toBeUndefined();

    await runAction('report_flow_backed_device_evcharger_car_connected', { device: 'ev-1', state: 'connected' });
    expect(getSnapshot().find((device) => device.id === 'ev-1')).toBeUndefined();

    await runAction('report_flow_backed_device_evcharger_resumable', { device: 'ev-1', state: 'yes' });

    expect(getSnapshot().find((device) => device.id === 'ev-1')).toEqual(expect.objectContaining({
      id: 'ev-1',
      flowBacked: true,
      binaryControl: { on: true },
      evChargingState: 'plugged_in_charging',
      measuredPowerKw: 7.2,
    }));
  });

  it('updates stored flow-backed state over time while power remains native', async () => {
    const get = vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'binary-1': buildBinaryApiDevice({
        capabilities: ['measure_power'],
        measurePower: 1200,
      }),
    });
    const app = createApp();
    await app.onInit();

    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'on' });

    const reportedState = mockHomeyInstance.settings.get(FLOW_REPORTED_DEVICE_CAPABILITIES) as Record<string, Record<string, { value: unknown }>>;
    expect(reportedState['binary-1']?.onoff?.value).toBe(true);

    let entry = getSnapshot().find((device) => device.id === 'binary-1');
    expect(entry).toEqual(expect.objectContaining({
      binaryControl: { on: true },
      measuredPowerKw: 1.2,
    }));

    get.mockClear();
    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'off' });
    expect(get.mock.calls.filter(([path]) => String(path).startsWith('manager/devices/device'))).toEqual([]);

    entry = getSnapshot().find((device) => device.id === 'binary-1');
    expect(entry).toEqual(expect.objectContaining({
      binaryControl: { on: false },
      measuredPowerKw: 1.2,
    }));
  });

  it('keeps native capability values even when a newer flow report exists', async () => {
    mockHomeyInstance.settings.set(FLOW_REPORTED_DEVICE_CAPABILITIES, {
      'binary-1': {
        onoff: { value: false, reportedAt: Date.parse('2026-03-20T11:00:00Z'), source: 'flow' },
      },
    });
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'binary-1': buildBinaryApiDevice({
        capabilities: ['onoff', 'measure_power'],
        onoff: true,
        measurePower: 200,
      }),
    });
    const app = createApp();
    await app.onInit();
    await app.refreshTargetDevicesSnapshot();

    expect(getSnapshot().find((device) => device.id === 'binary-1')).toEqual(expect.objectContaining({
      id: 'binary-1',
      binaryControl: { on: true },
      measuredPowerKw: 0.2,
    }));
    expect(getSnapshot().find((device) => device.id === 'binary-1')?.flowBacked).toBeUndefined();
  });

  it('publishes changed EV battery reports to the observer without a device read', async () => {
    const native = buildEvApiDevice({
      capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
      evchargerChargingState: 'plugged_in',
    });
    const get = vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'ev-1': {
        ...native,
        capabilitiesObj: {
          ...native.capabilitiesObj,
          measure_power: { id: 'measure_power', value: 0, lastUpdated: nowIso() },
        },
      },
    });
    mockHomeyInstance.settings.set('managed_devices', { 'ev-1': true });
    const app = createApp();
    await app.onInit();
    await app.refreshTargetDevicesSnapshot();

    const prior = getSnapshot().find((device) => device.id === 'ev-1');
    expect(prior).toBeDefined();
    get.mockClear();
    await runAction('report_evcharger_battery_level', { device: 'ev-1', battery_percent: 42 });
    await runAction('report_evcharger_battery_level', { device: 'ev-1', battery_percent: 43 });

    expect(get.mock.calls.filter(([path]) => String(path).startsWith('manager/devices/device'))).toEqual([]);
    expect(app.observer.getObservedStateOfCharge('ev-1')).toEqual(expect.objectContaining({
      kind: 'observed',
      value: { level: expect.objectContaining({ kind: 'known', percent: 43 }) },
    }));
    expect(getSnapshot().find((device) => device.id === 'ev-1')).toEqual(expect.objectContaining({
      measuredPowerObservedAtMs: prior?.measuredPowerObservedAtMs,
      evChargingStateObservedAtMs: prior?.evChargingStateObservedAtMs,
    }));
  });

  it('does not replace a native EV battery reading with a Flow report', async () => {
    const native = buildEvApiDevice({
      capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
      evchargerChargingState: 'plugged_in',
    });
    const get = vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'ev-1': {
        ...native,
        capabilitiesObj: {
          ...native.capabilitiesObj,
          measure_power: { id: 'measure_power', value: 0, lastUpdated: nowIso() },
          measure_battery: { id: 'measure_battery', value: 62, lastUpdated: nowIso() },
        },
      },
    });
    mockHomeyInstance.settings.set('managed_devices', { 'ev-1': true });
    const app = createApp();
    await app.onInit();
    await app.refreshTargetDevicesSnapshot();
    const prior = app.observer.getObservedStateOfCharge('ev-1');
    expect(prior).toEqual(expect.objectContaining({
      kind: 'observed',
      value: { level: expect.objectContaining({ kind: 'known', percent: 62 }) },
    }));
    get.mockClear();
    await runAction('report_evcharger_battery_level', { device: 'ev-1', battery_percent: 43 });

    expect(get.mock.calls.filter(([path]) => String(path).startsWith('manager/devices/device'))).toEqual([]);
    expect(app.observer.getObservedStateOfCharge('ev-1')).toEqual(prior);
  });

  it('does not admit EV charging reports without native power support', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'ev-1': buildEvApiDevice(),
    });
    const app = createApp();
    await app.onInit();

    await runAction('report_flow_backed_device_evcharger_charging', { device: 'ev-1', state: 'on' });
    await runAction('report_flow_backed_device_evcharger_car_connected', { device: 'ev-1', state: 'connected' });
    await runAction('report_flow_backed_device_evcharger_resumable', { device: 'ev-1', state: 'yes' });

    expect(getSnapshot().find((device) => device.id === 'ev-1')).toBeUndefined();
  });

  it('emits refresh requests without mutating reported flow-backed state', async () => {
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'binary-1': buildBinaryApiDevice({
        capabilities: ['measure_power'],
        measurePower: 1200,
      }),
    });
    const app = createApp();
    await app.onInit();

    await runAction('report_flow_backed_device_onoff', { device: 'binary-1', state: 'on' });

    const beforeStore = structuredClone(
      mockHomeyInstance.settings.get(FLOW_REPORTED_DEVICE_CAPABILITIES) as Record<string, unknown>,
    );
    const beforeSnapshot = structuredClone(withoutSnapshotFreshness(getSnapshot()));

    await app.refreshTargetDevicesSnapshot({ targeted: true });

    expect(mockHomeyInstance.flow._triggerCardTriggers.flow_backed_device_refresh_requested).toEqual([
      { tokens: {}, state: { deviceId: 'binary-1' } },
    ]);
    expect(mockHomeyInstance.settings.get(FLOW_REPORTED_DEVICE_CAPABILITIES)).toEqual(beforeStore);
    expect(withoutSnapshotFreshness(getSnapshot())).toEqual(beforeSnapshot);
  });

  it('does not emit flow-backed refresh requests for reports that duplicate native capabilities', async () => {
    mockHomeyInstance.settings.set(FLOW_REPORTED_DEVICE_CAPABILITIES, {
      'binary-1': {
        onoff: { value: true, reportedAt: Date.parse('2026-03-20T11:00:00Z'), source: 'flow' },
      },
    });
    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({
      'binary-1': buildBinaryApiDevice({
        capabilities: ['onoff', 'measure_power'],
        onoff: true,
        measurePower: 1200,
      }),
    });
    const app = createApp();
    await app.onInit();
    mockHomeyInstance.flow._triggerCardTriggers = {};

    await app.refreshTargetDevicesSnapshot({ targeted: true });

    expect(mockHomeyInstance.flow._triggerCardTriggers.flow_backed_device_refresh_requested).toBeUndefined();
  });
});
