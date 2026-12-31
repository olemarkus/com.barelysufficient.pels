// The one operation that clears what PELS holds for a device, run on the booted
// app: by itself 30 days after Homey stopped listing the device, and when the
// owner asks for it. Every store is seeded as its owner reads it, and read back
// from settings and the userdata database after the app has stopped, so a row
// an owner writes back from memory shows.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import api from '../../api';
import { mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { homeyDevice } from '../helpers/homeyDevicePayload';
import { writeLegacyObjective } from '../helpers/legacyObjectiveFixture';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import * as homeyApi from '../../lib/device/transport/managerHomeyApi';
import { createBatteryEfficiencyStoreForApp } from '../../setup/appInit/batteryMeterLearning';
import { createTrackerStore } from '../../lib/power/trackerStore';
import { createEvCarLinkRepository } from '../../lib/device/evCarLinkStore';
import { createHomeMeterFallRepository } from '../../lib/device/homeMeterFallStore';
import { createLearnedPowerPeakRepository } from '../../lib/device/learnedPowerPeakStore';
import { createPowerCalibrationRepository } from '../../lib/device/devicePowerCalibrationStore';
import { openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { DEVICE_DATA_CLEAR_REQUEST } from '../../packages/shared-domain/src/settings/deviceDataClear';
import type { DeviceObjectiveProfile } from '../../packages/contracts/src/objectiveProfileTypes';
import type { HomeyDeviceLike } from '../../lib/utils/types';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const START_MS = Date.UTC(2026, 5, 1, 12);
/** The device that leaves Homey, and one that stays, in every store. */
const GONE = 'device-gone';
const KEPT = 'device-kept';
const AREA = 'h_a';
const SCHEDULE_IDS = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';

const both = <T>(value: T): Record<string, T> => ({ [GONE]: value, [KEPT]: value });

const profile = (nowMs: number): DeviceObjectiveProfile => ({
  updatedAtMs: nowMs,
  lastSample: { observedAtMs: nowMs, value: 50 },
  kwhPerUnit: { sampleCount: 8, mean: 0.5, m2: 0, min: 0.5, max: 0.5, confidence: 'high', lastUpdatedMs: nowMs },
  acceptedSamples: 8,
  rejectedSamples: 0,
});

/** Every settings key that holds something per device, by what it holds for each. */
const PER_DEVICE_SETTINGS: Readonly<Record<string, unknown>> = {
  managed_devices: both(true),
  controllable_devices: both(true),
  budget_exempt_devices: both(true),
  device_power_sources: { [GONE]: 'meter-gone', [KEPT]: 'meter-kept' },
  last_resort_devices: both(2000),
  device_binary_switches: both('onoff.heating'),
  device_temperature_sources: both('sensor'),
  respect_external_off_devices: both(true),
  device_phase_connections: both('L1'),
  device_start_policies: both('pels_only'),
  temperature_control_modes: both('mode'),
  temperature_control_disabled_devices: both(true),
  temperature_boost_settings: both({ enabled: true, boostBelowC: 40 }),
  ev_boost_settings: both({ enabled: true, boostBelowPercent: 30 }),
  ev_charge_target_settings: both({ targetPercent: 80, chargeBeforeLevelKnown: true }),
  ev_charging_session_smoothing: both({ enabled: true }),
  ev_smart_task_settings: both({ usableBatteryKWh: 60 }),
  // The gone device is a charger of its own, one of two cars on the kept charger, and the only car on a third.
  ev_car_associations: {
    [GONE]: { carIds: ['car-a'] },
    [KEPT]: { carIds: [GONE, 'car-b'], assumedCarId: 'car-b' },
    'charger-c': { carIds: [GONE] },
  },
  ev_car_current_limits: both({ minA: 6, maxA: 16 }),
  ev_charger_current_limits: both({ minA: 6, maxA: 32 }),
  native_ev_wiring_devices: both(true),
  device_driver_overrides: both('driver-x'),
  device_control_profiles: both({
    model: 'stepped_load', steps: [{ id: 'off', planningPowerW: 0 }, { id: 'on', planningPowerW: 2000 }],
  }),
  device_power_control_modes: both('manual'),
  overshoot_behaviors: both({ action: 'turn_off' }),
  device_target_power_configs: both({ enabled: false }),
  charging_phase_control: both({ mode: 'single', installationConfirmed: true }),
  charging_current_control: both({ method: 'built_in', confirmation: 'none' }),
  device_expected_power_overrides: both({ kw: 1.5, ts: START_MS }),
  battery_control_devices: both(false),
  inverter_curtailment_devices: both(true),
  appliance_settings: both({ managed: true }),
  price_optimization_settings: both({ enabled: true, cheapDelta: 1, expensiveDelta: -1 }),
  capacity_priorities: { Home: { [GONE]: 1, [KEPT]: 2 }, Away: { [GONE]: 1 } },
  mode_device_targets: { Home: both(21), Away: { [GONE]: 16 } },
  [`capacity_priorities:${AREA}`]: { Home: { [GONE]: 1, [KEPT]: 2 } },
  [`mode_device_targets:${AREA}`]: { Home: both(19) },
  device_home_assignments: both(AREA),
  setup_recommendation_dismissals: { [`shed-temperature:${GONE}`]: true, [`shed-temperature:${KEPT}`]: true },
  ev_car_offer_limits: {
    cars: both({ limitA: 16, retryCount: 0, nextRetryAtMs: START_MS }),
    chargers: both({ limitA: 16, retryCount: 0, nextRetryAtMs: START_MS }),
  },
  device_phase_learning: both({ votes: ['L1', 'L1'], settled: null }),
  [`schedule_task_enabled.${GONE}`]: false,
  [`schedule_task_enabled.${KEPT}`]: false,
  ...Object.fromEntries([GONE, KEPT].map((deviceId, index) => [`schedule.${SCHEDULE_IDS[index]}`, {
    id: SCHEDULE_IDS[index], name: `Heat ${deviceId}`, enabled: true, at: '06:00',
    repeat: { type: 'weekly', days: [1] }, condition: { type: 'any' },
    action: { type: 'task', task: { deviceId, kind: 'temperature', target: 55, readyByLocalTime: '08:00' } },
  }])),
};

const seedSettings = (): void => {
  const { settings } = mockHomeyInstance;
  settings.set('homes_config', { subHomes: [{ homeId: AREA, name: 'Annex', rootZoneId: 'zone-a', meterDeviceId: 'm-a' }] });
  for (const [key, value] of Object.entries(PER_DEVICE_SETTINGS)) settings.set(key, structuredClone(value));
  // Taken into the Smart task store at boot.
  for (const deviceId of [GONE, KEPT]) {
    writeLegacyObjective(settings, deviceId, {
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 55,
      deadlineAtMs: START_MS + 40 * DAY_MS,
    });
  }
};

const seedUserdata = (location: string): void => {
  const database = openUserdataDatabase(location);
  try {
    createLearnedPowerPeakRepository(database).write({
      [GONE]: { kw: 2, observedAtMs: START_MS, sourceDeviceId: 'meter-gone' },
      [KEPT]: { kw: 2, observedAtMs: START_MS, sourceDeviceId: 'meter-kept' },
    });
    createBatteryEfficiencyStoreForApp({ getUserdataDatabase: () => database })
      .write(new Map([[GONE, [0.9]], [KEPT, [0.9]]]));
    createHomeMeterFallRepository(database).write(new Map(
      [GONE, KEPT].map((id) => [id, [{ atMs: START_MS, fallKw: 1.9 }]]),
    ));
    createPowerCalibrationRepository(database).write({ version: 1, devices: both({
      steps: { on: { observedKw: 2, nameplateAtSampleKw: 2, samples: 5, sustainedSeconds: 600, lastSampleMs: START_MS } },
      lastTouchedMs: START_MS,
    }) });
    createEvCarLinkRepository(database).write({
      version: 2,
      pairs: {
        [`${GONE}|${KEPT}`]: { votes: 3, lastVotedAtMs: START_MS },
        [`car-b|${GONE}`]: { votes: 3, lastVotedAtMs: START_MS },
        [`car-b|${KEPT}`]: { votes: 3, lastVotedAtMs: START_MS },
      },
      cars: both({ stopSocPct: [80], lastObservedAtMs: START_MS }),
      sessions: {},
    });
    const profiles = {
      objectiveProfiles: both(profile(START_MS)),
      carObjectiveProfiles: { [GONE]: { [KEPT]: profile(START_MS) }, 'car-b': both(profile(START_MS)) },
    };
    const tracker = createTrackerStore(database);
    tracker.replace('main', profiles);
    tracker.replace(AREA, profiles);
  } finally {
    database.close();
  }
};

/** Every table that holds something per device; the rest that names one is history, which ages out. */
const PER_DEVICE_TABLES = [
  'battery_efficiency_cycles', 'device_home_meter_falls', 'device_power_peaks', 'device_presence', 'ev_car_link_state',
  'power_calibration_devices', 'power_tracker_scalars',
];
type Dump = { settings: Record<string, unknown>; rows: string[] };

/** Every seeded settings key, and every per-device row that names one of the two devices. */
const dump = (location: string): Dump => {
  const database = openUserdataDatabase(location);
  try {
    const rows = PER_DEVICE_TABLES.flatMap((table) => database.prepare(`SELECT * FROM "${table}"`).all()
      .map((row) => `${table} ${JSON.stringify(row)}`)
      .filter((row) => row.includes(GONE) || row.includes(KEPT)));
    return {
      settings: Object.fromEntries(Object.keys(PER_DEVICE_SETTINGS)
        .map((key) => [key, structuredClone(mockHomeyInstance.settings.get(key))])),
      rows: rows.sort(),
    };
  } finally {
    database.close();
  }
};

const heater = (id: string, name: string): HomeyDeviceLike => homeyDevice(
  { id, name, class: 'heater' },
  { onoff: false, measure_power: 0, target_temperature: 20, measure_temperature: 19 },
  new Date(START_MS).toISOString(),
);

/** The home without the device, or with it: every other device the stores name is listed throughout. */
const homeyWith = (...ids: string[]): Record<string, HomeyDeviceLike> => Object.fromEntries(
  [KEPT, 'car-a', 'car-b', 'charger-c', ...ids].map((id) => [id, heater(id, id === GONE ? 'Tank' : id)]),
);

describe('stored device data on the booted app', () => {
  let directory = '';
  let location = '';
  let listed: Record<string, HomeyDeviceLike> = {};
  /** Time that passed without its timers running: a month of device polls is not what this is about. */
  let skippedMs = 0;
  /** What the owner logged, by event. */
  let events: Record<string, unknown>[] = [];

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate',
        'performance',
      ],
      now: START_MS,
    });
    skippedMs = 0;
    const readMonotonicMs = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => readMonotonicMs() + skippedMs);
    events = [];
    resetMockHomey();
    setMockDrivers({});
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pels-device-data-'));
    location = path.join(directory, 'pels.sqlite');
    listed = homeyWith(GONE);
    vi.spyOn(homeyApi, 'getEnergyLiveReport').mockResolvedValue({ items: [] });
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async () => listed);
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const boot = async () => {
    const app = createApp({ userdataDatabase: location });
    const { log, error } = app;
    const collect = (write: typeof log) => (...args: unknown[]) => {
      for (const arg of args) {
        if (typeof arg === 'string' && /"event":"device_(data|with)/.test(arg)) events.push(JSON.parse(arg));
      }
      write.apply(app, args);
    };
    app.log = collect(log);
    app.error = collect(error);
    await app.onInit();
    return app;
  };
  type App = Awaited<ReturnType<typeof boot>>;
  const settle = () => vi.advanceTimersByTimeAsync(50);
  const readList = async (app: App) => {
    await app.refreshTargetDevicesSnapshot();
    await settle();
  };
  const skip = (ms: number) => {
    skippedMs += ms;
    vi.setSystemTime(Date.now() + ms);
  };
  const heldIds = (app: App) => app.readStoredDeviceData().devices.map(({ deviceId }) => deviceId);
  const seed = () => {
    seedSettings();
    seedUserdata(location);
  };

  const taskIds = (app: App) => {
    const roster = app.readUserObjectiveStore().readRoster();
    return roster.status === 'resolved' ? Object.keys(roster.settings.objectivesByDeviceId) : roster;
  };

  it('leaves the same behind whether it clears by itself or on request, with nothing written back', async () => {
    seed();
    const automatic = await boot();
    await readList(automatic);
    // Every store took its seed, so none of them is cleared for having been empty.
    const seeded = dump(location);
    for (const [key, value] of Object.entries(seeded.settings)) {
      expect(`${key} ${JSON.stringify(value)}`).toMatch(/device-gone|\.device-kept|0b /);
    }
    for (const table of PER_DEVICE_TABLES) {
      expect(seeded.rows).toContainEqual(expect.stringMatching(new RegExp(`^${table} .*${GONE}`)));
    }
    expect(taskIds(automatic)).toEqual([GONE, KEPT]);

    listed = homeyWith();
    await readList(automatic);
    skip(31 * DAY_MS);
    await readList(automatic);
    expect(taskIds(automatic)).toEqual([KEPT]);
    await readList(automatic);
    await automatic.onUninit();
    const cleared = dump(location);

    resetMockHomey();
    setMockDrivers({});
    vi.setSystemTime(START_MS);
    listed = homeyWith(GONE);
    location = path.join(directory, 'manual.sqlite');
    seed();
    const manual = await boot();
    await readList(manual);
    skip(31 * DAY_MS);
    listed = homeyWith();
    await readList(manual);
    expect(heldIds(manual)).toContain(GONE);
    mockHomeyInstance.settings.set(DEVICE_DATA_CLEAR_REQUEST, { id: REQUEST_ID, deviceIds: [GONE] });
    await settle();
    // The page's read of it: the devices read answers with this alone, and only when asked.
    const homey = mockHomeyInstance as never;
    const { storedDeviceData } = await api.ui_devices({ homey, query: { deviceData: 'stored' } });
    expect(storedDeviceData).toEqual(manual.readStoredDeviceData());
    expect(storedDeviceData?.clear).toEqual({ state: 'done', requestId: REQUEST_ID });
    expect(storedDeviceData?.devices.map(({ deviceId }) => deviceId)).not.toContain(GONE);
    expect(await api.ui_devices({ homey })).not.toHaveProperty('storedDeviceData');
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(DEVICE_DATA_CLEAR_REQUEST);
    await readList(manual);
    expect(taskIds(manual)).toEqual([KEPT]);
    await manual.onUninit();

    expect(dump(location)).toEqual(cleared);
    expect(JSON.stringify(cleared.settings)).not.toMatch(new RegExp(`${GONE}"(?!:null)`));
    expect(cleared.rows.filter((row) => row.includes(GONE))).toEqual([]);
    expect(cleared.settings).toMatchObject({
      managed_devices: { [KEPT]: true },
      ev_car_associations: { [KEPT]: { carIds: ['car-b'], assumedCarId: 'car-b' } },
      capacity_priorities: { Away: {} },
      mode_device_targets: { Home: { [KEPT]: 21 }, Away: {} },
      setup_recommendation_dismissals: { [`shed-temperature:${KEPT}`]: true },
    });
  });

  it('frees the socket of a device Homey no longer lists in the read that lacks it', async () => {
    const socket = homeyDevice(
      { id: 'socket', name: 'Socket', class: 'socket' }, { onoff: true, measure_power: 100 },
      new Date(START_MS).toISOString(),
    );
    mockHomeyInstance.settings.set('managed_devices', { socket: true });
    mockHomeyInstance.settings.set('device_power_sources', { [GONE]: 'socket' });
    listed = { ...homeyWith(GONE), socket };
    const app = await boot();
    const socketUser = () => (
      app.deviceManager.readDevicePowerSetup()?.meteringSockets.find(({ id }) => id === 'socket')?.usedBy
    );
    await readList(app);
    expect(socketUser()).toBe(GONE);
    expect(app.deviceControlSettings.isManaged('socket')).toBe(false);

    listed = { ...homeyWith(), socket };
    await readList(app);

    expect(socketUser()).toBeNull();
    expect(app.deviceControlSettings.isManaged('socket')).toBe(true);
    expect(app.deviceManager.getSnapshot().map(({ id }) => id)).toContain('socket');
    expect(mockHomeyInstance.settings.get('device_power_sources')).toEqual({ [GONE]: 'socket' });

    // What the page saves when another device is given the socket: the kept entry gives way.
    mockHomeyInstance.settings.set('device_power_sources', { [KEPT]: 'socket' });
    listed = { ...homeyWith(GONE), socket };
    await readList(app);

    expect(socketUser()).toBe(KEPT);
    expect(mockHomeyInstance.settings.get('device_power_sources')).toEqual({ [KEPT]: 'socket' });
  });

  it('keeps a freed socket managed when the device it measured returns', async () => {
    const socket = homeyDevice(
      { id: 'socket', name: 'Socket', class: 'socket' }, { onoff: true, measure_power: 100 },
      new Date(START_MS).toISOString(),
    );
    mockHomeyInstance.settings.set('device_power_sources', { [GONE]: 'socket' });
    listed = { ...homeyWith(), socket };
    const app = await boot();
    await readList(app);

    // What the page saves when the socket is set to Managed: the kept entry goes with it.
    mockHomeyInstance.settings.set('managed_devices', { socket: true });
    mockHomeyInstance.settings.set('device_power_sources', {});
    await settle();
    listed = { ...homeyWith(GONE), socket };
    await readList(app);

    expect(app.deviceControlSettings.isManaged('socket')).toBe(true);
    expect(app.deviceControlSettings.isMeteringSocketReserved('socket')).toBe(false);
    expect(app.deviceManager.getSnapshot().map(({ id }) => id)).toContain('socket');
  });
});
