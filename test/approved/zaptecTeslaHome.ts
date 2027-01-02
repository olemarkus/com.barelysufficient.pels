/**
 * The home both charging specs run in, as its owner has it set up.
 *
 * A Zaptec Go on the EV 3-phase control model, 6-16 A, is the only managed device.
 * PELS sets its current and its switch; the charger reports every 30 seconds and
 * starts a session by itself when a car is plugged in. A Tesla is selected as its
 * car and is the only source of a battery level. Prices are Homey's own, per
 * quarter hour. The capacity limit and the daily budget are off and the grid
 * import limit is 17.25 kW. "Avoid charging breaks" is on.
 *
 * Only the Homey SDK seam is simulated. Prices, house load and battery levels are made up.
 */
import { expect, vi } from 'vitest';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_ENABLED,
  CONTROLLABLE_DEVICES,
  DAILY_BUDGET_ENABLED,
  DEVICE_POWER_CONTROL_MODES,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_TARGET_POWER_REACHABILITY,
  EV_CAR_ASSOCIATIONS,
  EV_CHARGER_CURRENT_LIMITS,
  EV_CHARGING_SESSION_SMOOTHING,
  GRID_IMPORT_ENABLED,
  GRID_IMPORT_LIMIT_KW,
  MANAGED_DEVICES,
  OPERATING_MODE_SETTING,
  PRICE_SCHEME,
} from '../../lib/utils/settingsKeys';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';
import {
  MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers, setMockGeolocation,
} from '../mocks/homey';
import { cleanupApps, createApp, seedStoredPowerTrackerForTests } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const HOUR_MS = 3_600_000;
const QUARTER_MS = HOUR_MS / 4;
const TIME_ZONE = 'Europe/Stockholm';
const HOME = { latitude: 59.33, longitude: 18.07 };
const CHARGER = 'zaptec-go';
const CAR = 'tesla';
const LOCATION = 'tesla-location';
const VOLTS = 230;
export const TOP_A = 16;
const TOP_W = TOP_A * 3 * VOLTS;
export const TOP_QUARTER_KWH = TOP_W / 4000;
const KWH_PER_PERCENT = 0.75;
const HOUSE_W = 2_500;
const LADDER = 'off=0,6a=4140,8a=5520,10a=6900,12a=8280,14a=9660,16a=11040,20a=13800,24a=16560,28a=19320,32a=22080';

/** A Homey device whose own `data` holds more than its id. */
class DeviceWithData extends MockDevice {
  constructor(id: string, name: string, capabilities: string[], deviceClass: string, private readonly data: object) {
    super(id, name, capabilities, deviceClass);
  }

  override toHomeyApiDevice(): Record<string, unknown> {
    return { ...super.toHomeyApiDevice(), data: this.data };
  }
}

const buildCharger = (): MockDevice => {
  const values: Record<string, unknown> = {
    measure_power: 0,
    evcharger_charging: false,
    evcharger_charging_state: 'plugged_out',
    'alarm_generic.car_connected': false,
    available_installation_current: 6,
    target_power: 0,
    target_power_mode: 'device',
    'measure_current.phase1': 0,
    'measure_current.phase2': 0,
    'measure_current.phase3': 0,
    'measure_voltage.phase1': VOLTS,
    'measure_voltage.phase2': VOLTS,
    'measure_voltage.phase3': VOLTS,
  };
  const charger = new DeviceWithData(CHARGER, 'Zaptec Go', Object.keys(values), 'evcharger', {
    id: CHARGER, installationId: 'installation',
  });
  charger.setDriverIdentity({ ownerUri: 'homey:app:com.zaptec', driverId: 'homey:app:com.zaptec:go' });
  charger.setCapabilityMetadata('available_installation_current', { units: 'A', min: 0, max: 40, step: 1, setable: true });
  charger.setCapabilityMetadata('target_power', {
    units: 'W', min: 0, max: 22_080, step: VOLTS, excludeMin: 0, excludeMax: 6 * 3 * VOLTS, setable: true,
  });
  for (const [capabilityId, value] of Object.entries(values)) charger.setActualCapabilityValue(capabilityId, value);
  return charger;
};

const buildCar = (percent: number): MockDevice[] => {
  const part = (id: string, name: string, deviceClass: string, role: string, values: Record<string, unknown>) => {
    const device = new DeviceWithData(id, name, Object.keys(values), deviceClass, { id: 'vehicle' });
    device.setDriverIdentity({ ownerUri: 'homey:app:com.tesla.car', driverId: `homey:app:com.tesla.car:${role}` });
    for (const [capabilityId, value] of Object.entries(values)) device.setActualCapabilityValue(capabilityId, value);
    return device;
  };
  return [
    part(CAR, 'Tesla', 'car', 'car', { ev_charging_state: 'plugged_out', measure_battery: percent, car_state: 'online' }),
    part(LOCATION, 'Tesla location', 'sensor', 'location', {
      measure_location_latitude: HOME.latitude, measure_location_longitude: HOME.longitude,
    }),
  ];
};

type Session = 'plugged_out' | 'plugged_in' | 'plugged_in_charging' | 'plugged_in_paused';

/** The charger and the car on it: what PELS writes takes effect at once and is reported at the next 30 seconds. */
const simulateCharging = (charger: MockDevice, car: MockDevice, startPercent: number) => {
  let session: Session = 'plugged_out';
  let limitA = 6;
  let percent = startPercent;
  let chargingSinceMs = 0;
  const start = (): void => { session = 'plugged_in_charging'; chargingSinceMs = Date.now(); };
  // A car draws almost nothing in the first seconds of a session.
  const drawA = (): number => {
    if (session !== 'plugged_in_charging') return 0;
    return Date.now() - chargingSinceMs < 20_000 ? 0.24 : limitA;
  };
  const publish = (): void => {
    const charging = session === 'plugged_in_charging';
    charger.setActualCapabilityValue('alarm_generic.car_connected', session !== 'plugged_out');
    charger.setActualCapabilityValue('evcharger_charging', charging);
    charger.setActualCapabilityValue('evcharger_charging_state', session);
    charger.setActualCapabilityValue('available_installation_current', limitA);
    charger.setActualCapabilityValue('measure_power', Math.round(drawA() * 3 * VOLTS));
    for (const phase of [1, 2, 3]) charger.setActualCapabilityValue(`measure_current.phase${phase}`, drawA());
    car.setActualCapabilityValue('ev_charging_state', session);
    car.setActualCapabilityValue('measure_battery', Math.floor(percent));
  };
  setInterval(() => {
    percent += (drawA() * 3 * VOLTS) / 120_000 / KWH_PER_PERCENT;
    publish();
  }, 30_000);

  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    const value = (body as { value?: unknown }).value;
    if (path === `manager/devices/device/${CHARGER}/capability/available_installation_current`) limitA = Number(value);
    if (path !== `manager/devices/device/${CHARGER}/capability/evcharger_charging`) return;
    if (value === true && session === 'plugged_in_paused') start();
    if (value === false && session === 'plugged_in_charging') session = 'plugged_in_paused';
  });
  let poll = 0;
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path !== 'manager/energy/live') return originalGet(path);
    poll += 1;
    // A live meter moves by a few watts from reading to reading.
    const W = Math.round(HOUSE_W + (poll % 5) * 4 + drawA() * 3 * VOLTS);
    return { items: [{ type: 'cumulative', id: 'meter-main', values: { W } }] };
  });
  return {
    read: () => ({ charging: session === 'plugged_in_charging', amps: limitA, percent }),
    /** The charger finds the car at once and starts a session by itself 15 seconds later. */
    plugIn: (): void => {
      session = 'plugged_in';
      publish();
      setTimeout(() => { start(); publish(); }, 15_000);
    },
    /** The car is driven away and comes back with `nextPercent`. */
    driveTo: (nextPercent: number): void => {
      session = 'plugged_out';
      percent = nextPercent;
      publish();
    },
  };
};

/** Ten days in which the house drew its usual load in every hour and the charger nothing. */
const seedHistory = (bootMs: number, percent: number): void => {
  const lastHour = Math.floor(bootMs / HOUR_MS) * HOUR_MS;
  const buckets = Object.fromEntries(Array.from({ length: 240 }, (_, index) => (
    [new Date(lastHour - (index + 1) * HOUR_MS).toISOString(), HOUSE_W / 1000]
  )));
  seedStoredPowerTrackerForTests({
    lastTimestamp: bootMs - 30_000,
    buckets,
    controlledBuckets: Object.fromEntries(Object.keys(buckets).map((key) => [key, 0])),
    uncontrolledBuckets: { ...buckets },
    objectiveProfiles: {
      [CHARGER]: {
        updatedAtMs: bootMs,
        lastSample: { observedAtMs: bootMs, value: percent },
        kwhPerUnit: {
          sampleCount: 8, mean: KWH_PER_PERCENT, m2: 0, min: KWH_PER_PERCENT, max: KWH_PER_PERCENT,
          confidence: 'high', lastUpdatedMs: bootMs,
        },
        acceptedSamples: 8,
        rejectedSamples: 0,
      },
    },
  });
};

const seedSettings = (): void => {
  const { settings } = mockHomeyInstance;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_ENABLED, false);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(GRID_IMPORT_ENABLED, true);
  settings.set(GRID_IMPORT_LIMIT_KW, 17.25);
  settings.set(DAILY_BUDGET_ENABLED, false);
  settings.set(PRICE_SCHEME, 'homey');
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, { [CHARGER]: true });
  settings.set(CONTROLLABLE_DEVICES, { [CHARGER]: true });
  settings.set(DEVICE_POWER_CONTROL_MODES, { [CHARGER]: 'manual' });
  settings.set('charging_current_control', { [CHARGER]: { method: 'built_in', confirmation: 'single_charger' } });
  settings.set(DEVICE_TARGET_POWER_CONFIGS, {
    [CHARGER]: { enabled: true, preset: 'ev_charger_3_phase', max: 32 * 3 * VOLTS },
  });
  settings.set(EV_CHARGER_CURRENT_LIMITS, { [CHARGER]: { minA: 6, maxA: TOP_A } });
  settings.set(DEVICE_TARGET_POWER_REACHABILITY, {
    [CHARGER]: {
      profileFingerprint: `ev_charger_3_phase:${LADDER}`, maxReachedPowerW: TOP_W, probeFailureCount: 0,
    },
  });
  settings.set(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
  settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER]: { carIds: [CAR] } });
};

/** Homey's own price document for a local day: one entry per quarter hour. */
const servePrices = (priceAt: (startMs: number) => number): void => {
  mockHomeyInstance.api._dynamicElectricityPrices = async ({ date }) => {
    // Stockholm is one hour ahead of UTC in winter.
    const dayStartMs = Date.parse(`${date}T00:00:00.000Z`) - HOUR_MS;
    return {
      interval: 15,
      priceUnit: 'SEK',
      pricesPerInterval: Array.from({ length: 96 }, (_, quarter) => {
        const startMs = dayStartMs + quarter * QUARTER_MS;
        return {
          periodStart: new Date(startMs).toISOString(),
          periodEnd: new Date(startMs + QUARTER_MS).toISOString(),
          value: priceAt(startMs),
        };
      }),
    };
  };
};

export const useHomeClock = (): void => {
  vi.useFakeTimers({
    toFake: [
      'Date', 'setTimeout', 'setInterval', 'setImmediate',
      'clearTimeout', 'clearInterval', 'clearImmediate', 'performance',
    ],
  });
  resetMockHomey();
  setMockGeolocation(HOME.latitude, HOME.longitude);
  vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue(TIME_ZONE);
};

export const leaveHome = async (): Promise<void> => {
  await cleanupApps();
  setMockGeolocation(59.91, 10.75);
  vi.restoreAllMocks();
  vi.useRealTimers();
};

/**
 * Starts PELS with the car away. Hours are counted from `midnightMs`, and `priceAt`
 * gives the price of the quarter that starts at an hour.
 */
export const startHome = async ({ midnightMs, startHour, percent, priceAt }: {
  midnightMs: number; startHour: number; percent: number; priceAt: (hour: number) => number;
}) => {
  const bootMs = midnightMs + startHour * HOUR_MS;
  vi.setSystemTime(bootMs);
  const charger = buildCharger();
  const [car, ...carParts] = buildCar(percent);
  setMockDrivers({ home: new MockDriver('home', [charger, car!, ...carParts]) });
  const session = simulateCharging(charger, car!, percent);
  seedSettings();
  servePrices((startMs) => priceAt((startMs - midnightMs) / HOUR_MS));
  seedHistory(bootMs, percent);
  connectLiveFeed();
  const app = createApp();
  await app.onInit();

  const advanceMinutes = async (minutes: number): Promise<void> => {
    for (let step = 0; step < minutes * 6; step += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
      await drainPending();
    }
  };
  await advanceMinutes(2);
  return {
    ...session,
    advanceMinutes,
    hour: (): number => (Date.now() - midnightMs) / HOUR_MS,
    /** Charge to 80 % by `readyBy`, as the Flow card creates it. */
    addTask: async (readyBy = '07:00'): Promise<void> => {
      const add = mockHomeyInstance.flow._actionCardListeners.set_ev_charge_deadline;
      await expect(add({ device: { id: CHARGER }, target_percent: 80, ready_by: readyBy })).resolves.toBe(true);
    },
    /** The booked quarters of the saved plan. */
    bookings: (): { hour: number; kWh: number }[] => (
      createActivePlanStore(app.getUserdataDatabase()).read()?.plansByDeviceId[CHARGER]?.latest?.hours ?? []
    ).filter((booking) => booking.plannedKWh > 0)
      .map((booking) => ({ hour: (booking.startsAtMs - midnightMs) / HOUR_MS, kWh: booking.plannedKWh })),
  };
};
