import { inventoryRead } from '../helpers/inventoryRead';
import type { DeviceTransport } from '../../lib/device/deviceTransport';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import type { PelsDeviceDebugState } from '../../setup/appDebugTypes';
import {
  listHomeyDevicesFromApp,
  getHomeyEnergyMetersFromApp,
  logHomeyDeviceForDebug,
  logHomeyDeviceForDebugFromApp,
} from '../../setup/appDebugHelpers';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';
import { withGetSnapshotByDeviceId } from '../utils/deviceObservationMock';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import { buildPlanDevice, fixtureControlPosture } from '../utils/planTestUtils';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { deviceDiagnosticConfigurationFixture } from '../helpers/deviceDiagnosticConfigurationFixture';

const buildDeviceManager = (params: {
  devices?: HomeyDeviceLike[];
  snapshot?: unknown[];
  observedSources?: unknown;
} = {}): DeviceTransport => {
  const {
    devices = [],
    snapshot = [],
    observedSources = null,
  } = params;
  const manager = {
    readDeviceInventory: inventoryRead(devices),
    getSnapshot: vi.fn().mockReturnValue(snapshot as TargetDeviceSnapshot[]),
    getDebugObservedSources: vi.fn().mockReturnValue(observedSources),
  };
  return withGetSnapshotByDeviceId(manager) as unknown as DeviceTransport;
};

type DumpSectionEvent = { dumpId?: string; section?: string; payload?: string };

const noPelsDeviceState: PelsDeviceDebugState = {
  present: false,
  targetSnapshot: null,
  planDevice: null,
};

const findDumpSections = (capture: LoggerCapture): DumpSectionEvent[] => (
  capture.findEvents('homey_device_dump') as DumpSectionEvent[]
);

/**
 * The dump is emitted one line per section (so no single line is long enough to
 * be truncated by a log viewer). Reassembles them into the whole-dump shape the
 * assertions read, and asserts along the way that the sections really do share
 * one `dumpId`.
 */
const parseDumpPayload = (
  capture: LoggerCapture,
): { homey: Record<string, unknown>; pels: unknown } => {
  const sections = findDumpSections(capture);
  expect(sections.length).toBeGreaterThan(0);
  expect(new Set(sections.map((entry) => entry.dumpId)).size).toBe(1);
  const bySection = new Map(sections.map((entry) => [entry.section, JSON.parse(entry.payload ?? '{}')]));
  expect(bySection.has('pels')).toBe(true);
  return {
    homey: {
      summary: bySection.get('summary'),
      settings: bySection.get('settings'),
      energyApproximation: bySection.get('energy'),
      comparison: bySection.get('comparison'),
    },
    pels: bySection.get('pels'),
  };
};

describe('appDebugHelpers', () => {
  let capture: LoggerCapture;

  beforeEach(() => {
    capture = captureLogger();
  });

  afterEach(() => {
    capture.restore();
  });

  it('logs a failed Homey device list as a structured event and answers none', async () => {
    const app = {
      deviceManager: {
        readDeviceInventory: vi.fn().mockRejectedValue({ reason: 'boom' }),
        getZoneTree: vi.fn(() => null),
      },
    };

    await expect(listHomeyDevicesFromApp(app as never)).resolves.toEqual([]);
    expect(capture.findEvents('homey_device_list_failed')).toEqual([
      expect.objectContaining({ level: 50, err: expect.objectContaining({ message: '{"reason":"boom"}' }) }),
    ]);
  });

  it('keeps sensor-class meters of either item type, dropping appliances', async () => {
    setRestClient({
      get: vi.fn().mockResolvedValue({
        items: [
          { type: 'cumulative', id: 'han', values: { W: 400 } },
          { type: 'device', id: 'sub', values: { W: 100 } },
          { type: 'device', id: 'charger', values: { W: 3000 } },
        ],
      }),
      put: vi.fn(),
    });
    const app = {
      deviceManager: buildDeviceManager({
        devices: [
          { ...HOMEY_DEVICE_FIELDS, id: 'han', name: 'HAN meter', class: 'sensor' } as HomeyDeviceLike,
          { ...HOMEY_DEVICE_FIELDS, id: 'sub', name: 'Garage submeter', class: 'sensor' } as HomeyDeviceLike,
          { ...HOMEY_DEVICE_FIELDS, id: 'charger', name: 'EV Charger', class: 'evcharger' } as HomeyDeviceLike,
        ],
      }),
      error: vi.fn(),
    };
    await expect(getHomeyEnergyMetersFromApp(app as never)).resolves.toEqual([
      { id: 'han', name: 'HAN meter' },
      { id: 'sub', name: 'Garage submeter' },
    ]);
  });

  it('keeps a cumulative meter whose device class is not controllable (a HAN reader)', async () => {
    // A Tibber Pulse and its kind report the home total while registering under
    // class 'other' — `soleCumulativeMeter`'s own fixtures carry exactly this
    // shape. Requiring `sensor` of cumulative items would drop the meters most
    // whole-home installs read from.
    setRestClient({
      get: vi.fn().mockResolvedValue({ items: [{ type: 'cumulative', id: 'pulse', values: { W: 400 } }] }),
      put: vi.fn(),
    });
    const app = {
      deviceManager: buildDeviceManager({
        devices: [{ ...HOMEY_DEVICE_FIELDS, id: 'pulse', name: 'Pulse', class: 'other' } as HomeyDeviceLike],
      }),
      error: vi.fn(),
    };
    await expect(getHomeyEnergyMetersFromApp(app as never)).resolves.toEqual([
      { id: 'pulse', name: 'Pulse' },
    ]);
  });

  it('excludes an adapter-resolved EV even when Homey classifies it as a sensor', async () => {
    setRestClient({
      get: vi.fn().mockResolvedValue({ items: [{ type: 'cumulative', id: 'tesla', values: { W: 400 } }] }),
      put: vi.fn(),
    });
    const app = {
      deviceManager: buildDeviceManager({
        devices: [{ ...HOMEY_DEVICE_FIELDS,
          id: 'tesla', name: 'Tesla', class: 'sensor', driverId: 'homey:app:com.tesla.car:battery',
          capabilities: ['charging_on', 'charging_state', 'measure_charge_power', 'measure_soc_level'],
        }],
      }),
    };
    await expect(getHomeyEnergyMetersFromApp(app as never)).resolves.toEqual([]);
  });

  it('never offers PELS Insights as a meter', async () => {
    setRestClient({
      get: vi.fn().mockResolvedValue({ items: [
        { type: 'device', id: 'insights', values: { W: null } }, { type: 'cumulative', id: 'han', values: { W: 400 } },
      ] }),
      put: vi.fn(),
    });
    const app = {
      deviceManager: buildDeviceManager({
        devices: [
          { ...HOMEY_DEVICE_FIELDS, id: 'insights', name: 'PELS Insights', class: 'sensor',
            driverId: 'homey:app:com.barelysufficient.pels:pels_insights' },
          { ...HOMEY_DEVICE_FIELDS, id: 'han', name: 'HAN meter', class: 'sensor' },
        ],
      }),
    };
    await expect(getHomeyEnergyMetersFromApp(app as never)).resolves.toEqual([{ id: 'han', name: 'HAN meter' }]);
  });

  it('keeps a cumulative meter the device list cannot place', async () => {
    // An unplaceable device is not one PELS can command, and a cumulative item
    // is the home total by definition, so it stays offerable under its own id.
    setRestClient({
      get: vi.fn().mockResolvedValue({ items: [{ type: 'cumulative', id: 'ghost', values: { W: 400 } }] }),
      put: vi.fn(),
    });
    const app = {
      deviceManager: buildDeviceManager({
        devices: [{ ...HOMEY_DEVICE_FIELDS, id: 'lamp', name: 'Lamp', class: 'light' } as HomeyDeviceLike],
      }),
      error: vi.fn(),
    };
    await expect(getHomeyEnergyMetersFromApp(app as never)).resolves.toEqual([
      { id: 'ghost', name: 'ghost' },
    ]);
  });

  it('drops a cumulative meter whose device is a controllable class', async () => {
    // The case the rule exists for, and the ONLY thing the cumulative arm
    // refuses: a device that both reports the home total and switches load.
    // Keeping it out is what makes the meter set and the controllable set
    // disjoint, which is what lets the actuator apply a plan without asking
    // whether a device is a source.
    setRestClient({
      get: vi.fn().mockResolvedValue({ items: [{ type: 'cumulative', id: 'plug', values: { W: 400 } }] }),
      put: vi.fn(),
    });
    const app = {
      deviceManager: buildDeviceManager({
        devices: [{ ...HOMEY_DEVICE_FIELDS, id: 'plug', name: 'Metering plug', class: 'socket' } as HomeyDeviceLike],
      }),
      error: vi.fn(),
    };
    await expect(getHomeyEnergyMetersFromApp(app as never)).resolves.toEqual([]);
  });

  it('drops a device-type meter whose class is unknown (not confirmed a sensor)', async () => {
    setRestClient({
      get: vi.fn().mockResolvedValue({ items: [{ type: 'device', id: 'mystery', values: { W: 100 } }] }),
      put: vi.fn(),
    });
    const app = {
      deviceManager: buildDeviceManager({ devices: [{ ...HOMEY_DEVICE_FIELDS, id: 'mystery', name: 'Mystery' } as HomeyDeviceLike] }),
      error: vi.fn(),
    };
    await expect(getHomeyEnergyMetersFromApp(app as never)).resolves.toEqual([]);
  });

  it.each([
    ['a metering plug', { capabilities: ['onoff', 'measure_power'] }],
    ['a home total', { energyObj: { cumulative: true } }],
  ])('rejects an empty report while the home has %s, since Homey Energy is not ready', async (_name, fields) => {
    setRestClient({ get: vi.fn().mockResolvedValue({ items: [] }), put: vi.fn() });
    const app = { deviceManager: buildDeviceManager({
      devices: [{ ...HOMEY_DEVICE_FIELDS, id: 'meter', name: 'Meter', class: 'sensor', ...fields } as HomeyDeviceLike],
    }) };
    await expect(getHomeyEnergyMetersFromApp(app as never)).rejects.toThrow('lists no devices yet');
  });

  it.each([
    ['no devices', []],
    ['only PELS Insights', [{ ...HOMEY_DEVICE_FIELDS, id: 'insights', name: 'PELS Insights', class: 'sensor',
      driverId: 'homey:app:com.barelysufficient.pels:pels_insights', capabilities: ['measure_power.pels'] }]],
    ['no device that measures', [{ ...HOMEY_DEVICE_FIELDS, id: 'lamp', name: 'Lamp', class: 'light' }]],
  ])('finds no meter in a home with %s', async (_name, devices) => {
    setRestClient({ get: vi.fn().mockResolvedValue({ items: [] }), put: vi.fn() });
    const app = { deviceManager: buildDeviceManager({ devices: devices as HomeyDeviceLike[] }) };
    await expect(getHomeyEnergyMetersFromApp(app as never)).resolves.toEqual([]);
  });

  it('rejects when the device list comes back empty, since no device item can be classed', async () => {
    // An empty inventory cannot establish which device items are meters.
    setRestClient({
      get: vi.fn().mockResolvedValue({ items: [{ type: 'device', id: 'sub', values: { W: 800 } }] }),
      put: vi.fn(),
    });
    const app = { deviceManager: { readDeviceInventory: inventoryRead([]) }, error: vi.fn() };
    await expect(getHomeyEnergyMetersFromApp(app as never)).rejects.toThrow('Homey device list unavailable');
  });

  it('propagates a failed device inventory read instead of returning an empty picker', async () => {
    setRestClient({
      get: vi.fn().mockResolvedValue({ items: [{ type: 'device', id: 'sub', values: { W: 800 } }] }),
      put: vi.fn(),
    });
    const failure = new Error('Homey device inventory could not be read');
    const app = { deviceManager: { readDeviceInventory: vi.fn().mockRejectedValue(failure) } };
    await expect(getHomeyEnergyMetersFromApp(app as never)).rejects.toBe(failure);
  });

  it('logs the device dump as one line per section when APIs are available', async () => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1',
      name: 'Kitchen Socket',
      capabilities: ['onoff'],
      capabilitiesObj: { onoff: { value: false, lastUpdated: new Date('2026-03-12T10:00:00.000Z') } },
      settings: { load: 12.5 },
      energyObj: null,
    };
    const deviceManager = buildDeviceManager({
      devices: [device],
    });
    const error = vi.fn();
    setRestClient({
      get: vi.fn().mockResolvedValue([
        null,
        { ...HOMEY_DEVICE_FIELDS,
          id: 'dev-1',
          name: 'Kitchen Socket',
          capabilities: ['onoff'],
          capabilitiesObj: {
            onoff: {
              value: true,
              lastUpdated: new Date('2026-03-12T10:02:00.000Z'),
            },
          },
          lastSeenAt: new Date('2026-03-12T10:02:30.000Z'),
        },
      ]),
      put: vi.fn(),
    });

    const ok = await logHomeyDeviceForDebug({
      deviceId: 'dev-1',
      deviceManager,
      getPelsDeviceState: () => noPelsDeviceState,
      error,
    });

    expect(ok).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(findDumpSections(capture).map((entry) => entry.section))
      .toEqual(['summary', 'settings', 'energy', 'comparison', 'pels']);

    const dumpPayload = parseDumpPayload(capture);
    expect(dumpPayload.homey.summary).toEqual(expect.objectContaining({
      available: true,
      source: 'listEntry',
      payload: expect.objectContaining({
        id: 'dev-1',
        capabilityValues: {
          onoff: {
            value: false,
            lastUpdated: '2026-03-12T10:00:00.000Z',
          },
        },
      }),
    }));
    expect(dumpPayload.homey.settings).toEqual({
      available: true,
      source: 'listEntry',
      payload: {
        load: 12.5,
      },
    });
    expect(dumpPayload.homey.comparison).toEqual({
      available: true,
      source: 'side_by_side',
      payload: {
        managerDevices: {
          sourceState: 'on',
          lastSeenAt: '2026-03-12T10:02:30.000Z',
          onoffLastUpdated: '2026-03-12T10:02:00.000Z',
        },
        pelsSnapshot: null,
        pelsPlan: null,
      },
    });
  });

  it('logs settings as unavailable when device has no settings', async () => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1',
      name: 'Kitchen Socket',
      capabilities: ['onoff'],
      capabilitiesObj: { onoff: { value: false } },
      energyObj: null,
    };
    const deviceManager = buildDeviceManager({
      devices: [device],
    });
    const error = vi.fn();

    const ok = await logHomeyDeviceForDebug({
      deviceId: 'dev-1',
      deviceManager,
      getPelsDeviceState: () => noPelsDeviceState,
      error,
    });

    expect(ok).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(findDumpSections(capture).map((entry) => entry.section))
      .toEqual(['summary', 'settings', 'energy', 'comparison', 'pels']);

    const dumpPayload = parseDumpPayload(capture);
    expect(dumpPayload.homey.summary).toEqual(expect.objectContaining({
      available: true,
      source: 'listEntry',
      payload: expect.objectContaining({
        id: 'dev-1',
        capabilities: ['onoff'],
      }),
    }));
    expect(dumpPayload.homey.settings).toEqual({
      available: false,
      payload: null,
    });
  });

  it('includes settings from device list entry when present', async () => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1',
      name: 'Kitchen Socket',
      capabilities: ['onoff'],
      capabilitiesObj: { onoff: { value: false } },
      settings: { load: 12.5 },
      energyObj: null,
    };
    const deviceManager = buildDeviceManager({
      devices: [device],
    });
    const error = vi.fn();

    const ok = await logHomeyDeviceForDebug({
      deviceId: 'dev-1',
      deviceManager,
      getPelsDeviceState: () => noPelsDeviceState,
      error,
    });

    expect(ok).toBe(true);
    expect(error).not.toHaveBeenCalled();

    const dumpPayload = parseDumpPayload(capture);
    expect(dumpPayload.homey.summary).toEqual(expect.objectContaining({
      available: true,
      source: 'listEntry',
    }));
    expect(dumpPayload.homey.settings).toEqual({
      available: true,
      source: 'listEntry',
      payload: { load: 12.5 },
    });
  });

  it('uses listEntry source when device is found in the device list', async () => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1',
      name: 'Kitchen Socket',
      capabilities: ['onoff'],
      capabilitiesObj: { onoff: { value: false } },
      energyObj: null,
    };
    const deviceManager = buildDeviceManager({
      devices: [device],
    });
    const error = vi.fn();

    const ok = await logHomeyDeviceForDebug({
      deviceId: 'dev-1',
      deviceManager,
      getPelsDeviceState: () => noPelsDeviceState,
      error,
    });

    expect(ok).toBe(true);
    expect(error).not.toHaveBeenCalled();

    const dumpPayload = parseDumpPayload(capture);
    expect(dumpPayload.homey.summary).toEqual(expect.objectContaining({
      available: true,
      source: 'listEntry',
    }));
  });

  it.each(['area', 'unknown'] as const)('explains the missing Main decision for %s ownership', async (ownership) => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1', name: 'Area heater', capabilities: ['onoff'], capabilitiesObj: { onoff: { value: false } },
    };
    const configuration = deviceDiagnosticConfigurationFixture();
    configuration.modes = ownership === 'area'
      ? { state: 'resolved', homeId: 'cabin', catalogHomeId: 'main', activeMode: 'Home', modes: [] }
      : { state: 'unavailable' };
    const app = {
      deviceManager: buildDeviceManager({ devices: [device] }),
      homeMembership: {
        isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => ownership === 'unknown',
        getHomeIdForDevice: () => 'cabin',
      },
      readPriceOptimizationSettings: () => ({ state: 'resolved', settings: {} }),
      readDeviceDiagnosticConfiguration: () => configuration,
      planService: { getLatestPlanSnapshot: vi.fn(() => ({ devices: [{ id: 'dev-1' }] })) },
      getPowerCalibrationSnapshot: () => null,
      error: vi.fn(),
    };

    expect(await logHomeyDeviceForDebugFromApp(app as never, 'dev-1')).toBe(true);
    expect(parseDumpPayload(capture).pels).toMatchObject({
      configuration: { state: 'available', configuration },
      planDevice: null,
      planOmission: ownership === 'area'
        ? 'Current device plan is available for Main only.' : 'Current device plan ownership is unavailable.',
    });
    expect(app.error).not.toHaveBeenCalled();
  });

  it.each(['mode', 'configuration'] as const)('preserves the Main plan when the %s read fails', async (failedRead) => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1', name: 'Main heater', capabilities: ['onoff'], capabilitiesObj: { onoff: { value: false } },
    };
    const configuration = deviceDiagnosticConfigurationFixture();
    configuration.modes = { state: 'unavailable' };
    const app = {
      deviceManager: buildDeviceManager({ devices: [device] }),
      homeMembership: {
        isOwnershipReady: () => true, hasPendingOwnershipGeneration: () => false, getHomeIdForDevice: () => 'main',
      },
      readPriceOptimizationSettings: () => ({ state: 'resolved', settings: {} }),
      readDeviceDiagnosticConfiguration: () => {
        if (failedRead === 'configuration') throw new Error('private error');
        return configuration;
      },
      planService: { getLatestPlanSnapshot: () => ({
        generatedAtMs: 1_000, devices: [buildPlanDevice({ id: 'dev-1', priority: 2 })],
      }) },
      getPowerCalibrationSnapshot: () => null,
      error: vi.fn(),
    };
    expect(await logHomeyDeviceForDebugFromApp(app as never, 'dev-1')).toBe(true);
    const dump = parseDumpPayload(capture);
    expect(dump.pels).toMatchObject({ planDevice: { id: 'dev-1', priority: 2 }, planGeneratedAtMs: 1_000 });
    expect(dump.pels).not.toHaveProperty('planOmission');
    expect(JSON.stringify(dump)).not.toContain('private error');
    expect(app.error).not.toHaveBeenCalled();
  });

  it('includes PELS live snapshot and plan state when logging from the app wrapper', async () => {
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1',
      name: 'Kitchen Socket',
      capabilities: ['onoff'],
      capabilitiesObj: { onoff: { value: false } },
      settings: { load: 12.5 },
      energyObj: null,
    };
    const deviceManager = buildDeviceManager({
      devices: [device],
      snapshot: [
        {
          id: 'dev-1',
          name: 'Kitchen Socket',
          targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
          binaryControl: { on: false },
          controllable: true,
          managed: true,
        },
      ],
      observedSources: {
        snapshotRefresh: {
          observedAt: Date.parse('2026-03-12T10:05:00.000Z'),
          path: 'snapshot_refresh',
          fetchSource: 'homey_api_getDevices',
          snapshot: {
            id: 'dev-1',
            name: 'Kitchen Socket',
            binaryControl: { on: false },
            measuredPowerKw: 0.1,
            targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
          },
        },
        deviceUpdate: {
          observedAt: Date.parse('2026-03-12T10:05:10.000Z'),
          path: 'device_update',
          observedControlStateChanged: true,
          changes: [{
            capabilityId: 'onoff',
            previousValue: 'on',
            nextValue: 'off',
          }],
          snapshot: {
            id: 'dev-1',
            name: 'Kitchen Socket',
            binaryControl: { on: false },
            targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
          },
        },
        realtimeCapabilities: {
          target_temperature: {
            observedAt: Date.parse('2026-03-12T10:05:20.000Z'),
            path: 'realtime_capability',
            capabilityId: 'target_temperature',
            value: 20.5,
            observedControlStateChanged: true,
            changes: [{
              capabilityId: 'target_temperature',
              previousValue: '18°C',
              nextValue: '20.5°C',
            }],
            snapshot: {
              id: 'dev-1',
              name: 'Kitchen Socket',
              binaryControl: { on: false },
              measuredPowerKw: 0.1,
              targets: [{ id: 'target_temperature', value: 20.5, unit: '°C' }],
            },
          },
        },
        localWrites: {
          target_temperature: {
            observedAt: Date.parse('2026-03-12T10:05:30.000Z'),
            path: 'local_write',
            capabilityId: 'target_temperature',
            value: 21,
            snapshot: {
              id: 'dev-1',
              name: 'Kitchen Socket',
              binaryControl: { on: false },
              measuredPowerKw: 0.1,
              targets: [{ id: 'target_temperature', value: 20.5, unit: '°C' }],
            },
          },
        },
      },
    });
    const app = {
      deviceManager,
      readPriceOptimizationSettings: () => ({ state: 'resolved', settings: {} }),
      readDeviceDiagnosticConfiguration: vi.fn(deviceDiagnosticConfigurationFixture),
      planService: {
        getLatestPlanSnapshot: vi.fn().mockReturnValue({
          generatedAtMs: 1_000,
          meta: { totalKw: 1, softLimitKw: 5, headroomKw: 4 },
          devices: [
            {
              id: 'dev-1',
              name: 'Kitchen Socket',
              deviceType: 'temperature',
              currentState: 'off',
              plannedState: 'keep',
              currentTarget: 18,
              currentTemperature: 18,
              plannedTarget: 21,
              priority: 2,
              control: fixtureControlPosture({ controllable: true }),
              reason: { code: 'keep', detail: null },
            },
          ],
        }),
      },
      getPowerCalibrationSnapshot: vi.fn().mockReturnValue({
        version: 1,
        devices: {
          'dev-1': {
            lastTouchedMs: Date.parse('2026-03-12T10:04:00.000Z'),
            steps: {
              low: {
                observedKw: 1.1,
                nameplateAtSampleKw: 1.25,
                samples: 6,
                sustainedSeconds: 300,
                lastSampleMs: Date.parse('2026-03-12T10:04:00.000Z'),
              },
            },
          },
        },
      }),
      error: vi.fn(),
    };

    const ok = await logHomeyDeviceForDebugFromApp(app as never, 'dev-1');

    expect(ok).toBe(true);
    expect(app.error).not.toHaveBeenCalled();

    const dumpPayload = parseDumpPayload(capture);
    expect(dumpPayload.pels).toEqual(expect.objectContaining({
      present: true,
      configuration: {
        state: 'available',
        configuration: { ...deviceDiagnosticConfigurationFixture(), priceOptimization: { state: 'absent' } },
      },
      planGeneratedAtMs: 1_000,
      targetSnapshot: expect.objectContaining({
        id: 'dev-1',
        managed: true,
        controllable: true,
      }),
      planDevice: expect.objectContaining({
        id: 'dev-1',
        currentState: 'off',
        plannedState: 'keep',
        currentTarget: 18,
        plannedTarget: 21,
        reason: 'keep',
        reasonDetails: { code: 'keep', detail: null },
        priority: 2,
        controllable: true,
      }),
      powerCalibration: {
        lastTouchedMs: Date.parse('2026-03-12T10:04:00.000Z'),
        steps: {
          low: {
            observedKw: 1.1,
            nameplateAtSampleKw: 1.25,
            samples: 6,
            sustainedSeconds: 300,
            lastSampleMs: Date.parse('2026-03-12T10:04:00.000Z'),
          },
        },
      },
      observedSources: {
        snapshotRefresh: {
          observedAt: '2026-03-12T10:05:00.000Z',
          path: 'snapshot_refresh',
          fetchSource: 'homey_api_getDevices',
          state: {
            sourceState: 'off',
            target: 18,
            powerW: 100,
          },
        },
        deviceUpdate: {
          observedAt: '2026-03-12T10:05:10.000Z',
          path: 'device_update',
          observedControlStateChanged: true,
          changes: [{
            capabilityId: 'onoff',
            previousValue: 'on',
            nextValue: 'off',
          }],
          state: {
            sourceState: 'off',
            target: 18,
          },
        },
        realtimeCapabilities: {
          target_temperature: {
            observedAt: '2026-03-12T10:05:20.000Z',
            path: 'realtime_capability',
            capabilityId: 'target_temperature',
            value: 20.5,
            observedControlStateChanged: true,
            changes: [{
              capabilityId: 'target_temperature',
              previousValue: '18°C',
              nextValue: '20.5°C',
            }],
            state: {
              sourceState: 'off',
              target: 20.5,
              powerW: 100,
            },
          },
        },
        localWrites: {
          target_temperature: {
            observedAt: '2026-03-12T10:05:30.000Z',
            path: 'local_write',
            capabilityId: 'target_temperature',
            value: 21,
            state: {
              sourceState: 'off',
              target: 20.5,
              powerW: 100,
            },
          },
        },
      },
    }));
    expect(dumpPayload.homey.comparison).toEqual(expect.objectContaining({
      available: true,
      source: 'side_by_side',
      payload: expect.objectContaining({
        pelsSnapshot: expect.objectContaining({
          sourceState: 'off',
          target: 18,
        }),
        pelsPlan: expect.objectContaining({
          currentState: 'off',
          plannedState: 'keep',
          currentTarget: 18,
          plannedTarget: 21,
        }),
      }),
    }));
  });

});
