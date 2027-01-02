/**
 * SDK-boundary e2e: a night's charging task in a home limited only by its grid
 * import limit.
 *
 * A three-phase 6-16 A charger is the only managed device. The capacity limit and
 * the daily budget are off, the grid import limit is 17.25 kW and the house has
 * drawn 1.5 kW in every hour of the last ten days, so 16 A fits beside it. Prices
 * come per quarter hour. The task books 16 A in the cheapest quarters, the charger
 * stays off until the first of them and then charges in one run until the car
 * reaches its target.
 *
 * Only the Homey SDK seam is mocked; assertions read the saved plan and the
 * capabilities PELS writes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';
import { buildCombinedPricePayload } from '../../lib/price/priceServiceCombined';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_ENABLED,
  COMBINED_PRICES,
  CONTROLLABLE_DEVICES,
  DAILY_BUDGET_ENABLED,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_TARGET_POWER_REACHABILITY,
  EV_CHARGING_SESSION_SMOOTHING,
  FLOW_PRICES_TODAY,
  FLOW_PRICES_TOMORROW,
  GRID_IMPORT_ENABLED,
  GRID_IMPORT_LIMIT_KW,
  MANAGED_DEVICES,
  NATIVE_EV_WIRING_DEVICES,
  OPERATING_MODE_SETTING,
  PRICE_SCHEME,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import {
  cleanupApps, createApp, seedStoredPowerTrackerForTests, seedStoredPriceCacheForTests,
} from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const HOUR_MS = 3_600_000;
const QUARTER_MS = HOUR_MS / 4;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * HOUR_MS;
// Midnight of the night the car charges in. Times below are hours from here.
const NIGHT = Date.UTC(2026, 0, 3);
const CHARGER = 'night-charger';
const WATTS_PER_AMP = 3 * 230;
const TOP_A = 16;
const TOP_QUARTER_KWH = (TOP_A * WATTS_PER_AMP) / 4000;
const KWH_PER_PERCENT = 0.75;
const HOUSE_KW = 1.5;
const TARGET_PERCENT = 80;
const CURRENT_PATH = `manager/devices/device/${CHARGER}/capability/target_charger_current`;
const PHASES = ['measure_current.p1', 'measure_current.p2', 'measure_current.p3'];

type App = ReturnType<typeof createApp>;

// Dear until midnight and from 05:00, a middle price from 00:00 and from 04:00,
// and the cheapest block from 02:00 to 04:00.
const priceAtHour = (hour: number): number => {
  if (hour >= 2 && hour < 4) return 2;
  if (hour >= 0 && hour < 5) return 2.5;
  return 3;
};

const dateKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const seedQuarterPrices = (bootMs: number): void => {
  mockHomeyInstance.settings.set(PRICE_SCHEME, 'flow');
  const dayStarts = [Math.floor(bootMs / DAY_MS) * DAY_MS, Math.floor(bootMs / DAY_MS) * DAY_MS + DAY_MS];
  for (const [index, key] of ([FLOW_PRICES_TODAY, FLOW_PRICES_TOMORROW] as const).entries()) {
    const dayStart = dayStarts[index]!;
    seedStoredPriceCacheForTests(key, {
      dateKey: dateKey(dayStart),
      pricesByHour: {},
      pricesByPeriod: Array.from({ length: 96 }, (_, quarter) => ({
        startsAt: new Date(dayStart + quarter * QUARTER_MS).toISOString(),
        totalPrice: priceAtHour((dayStart + quarter * QUARTER_MS - NIGHT) / HOUR_MS),
        durationMinutes: 15,
      })),
      updatedAt: new Date(bootMs).toISOString(),
    });
  }
  seedStoredPriceCacheForTests(COMBINED_PRICES, buildCombinedPricePayload(
    Array.from({ length: 48 }, (_, hour) => ({
      startsAt: new Date(dayStarts[0]! + hour * HOUR_MS).toISOString(),
      totalPrice: priceAtHour((dayStarts[0]! + hour * HOUR_MS - NIGHT) / HOUR_MS),
    })),
    'flow', 'price units', 25, 0, new Date(bootMs), 'UTC',
  ));
};

// Ten days in which the house drew 1.5 kW in every hour and the charger nothing.
const seedHouseLoadAndChargeRate = (bootMs: number, percent: number): void => {
  const buckets: Record<string, number> = {};
  const lastHour = Math.floor(bootMs / HOUR_MS) * HOUR_MS;
  for (let hourStart = lastHour - 240 * HOUR_MS; hourStart < lastHour; hourStart += HOUR_MS) {
    buckets[new Date(hourStart).toISOString()] = HOUSE_KW;
  }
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

const boot = async (bootMs: number, percent: number) => {
  vi.setSystemTime(bootMs);
  const charger = new MockDevice(CHARGER, 'Charger', [
    'onoff', 'measure_battery', 'measure_power', 'target_charger_current',
    'evcharger_charging', 'evcharger_charging_state', ...PHASES,
  ], 'evcharger');
  charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: TOP_A, step: 1, setable: true });
  // Below 6 A the session pauses; from 6 A the car takes the offered current on all three phases.
  const setCurrent = async (amps: number): Promise<void> => {
    const charging = amps >= 6;
    await charger.setCapabilityValue('target_charger_current', amps);
    await charger.setCapabilityValue('evcharger_charging', charging);
    await charger.setCapabilityValue('evcharger_charging_state', charging ? 'plugged_in_charging' : 'plugged_in_paused');
    await charger.setCapabilityValue('measure_power', charging ? amps * WATTS_PER_AMP : 0);
    for (const phase of PHASES) await charger.setCapabilityValue(phase, charging ? amps : 0);
  };
  await charger.setCapabilityValue('onoff', true);
  await charger.setCapabilityValue('measure_battery', percent);
  await setCurrent(0);
  setMockDrivers({ ev: new MockDriver('ev', [charger]) });

  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    if (path === CURRENT_PATH) await setCurrent(Number((body as { value?: unknown }).value));
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path !== 'manager/energy/live') return originalGet(path);
    const chargerW = Number(await charger.getCapabilityValue('measure_power') ?? 0);
    return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: HOUSE_KW * 1000 + chargerW } }] };
  });

  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_ENABLED, false);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(GRID_IMPORT_ENABLED, true);
  settings.set(GRID_IMPORT_LIMIT_KW, 17.25);
  settings.set(DAILY_BUDGET_ENABLED, false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, { [CHARGER]: true });
  settings.set(CONTROLLABLE_DEVICES, { [CHARGER]: true });
  settings.set(NATIVE_EV_WIRING_DEVICES, { [CHARGER]: true });
  settings.set(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
  settings.set(DEVICE_TARGET_POWER_CONFIGS, {
    [CHARGER]: { enabled: true, preset: 'ev_charger_3_phase', max: TOP_A * WATTS_PER_AMP },
  });
  settings.set(DEVICE_TARGET_POWER_REACHABILITY, {
    [CHARGER]: {
      profileFingerprint: 'ev_charger_3_phase:off=0,6a=4140,8a=5520,10a=6900,12a=8280,14a=9660,16a=11040',
      maxReachedPowerW: TOP_A * WATTS_PER_AMP,
      probeFailureCount: 0,
    },
  });
  seedQuarterPrices(bootMs);
  seedHouseLoadAndChargeRate(bootMs, percent);

  const app = createApp();
  await app.onInit();
  const addTask = mockHomeyInstance.flow._actionCardListeners.set_ev_charge_deadline;
  await expect(addTask({ device: { id: CHARGER }, target_percent: TARGET_PERCENT, ready_by: '07:00' }))
    .resolves.toBe(true);
  return { app, charger };
};

const advanceMinutes = async (minutes: number): Promise<void> => {
  for (let minute = 0; minute < minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    await drainPending();
  }
};

const bookings = (app: App) => (
  createActivePlanStore(app.getUserdataDatabase()).read()?.plansByDeviceId[CHARGER]?.latest?.hours ?? []
).filter((booking) => booking.plannedKWh > 0)
  .map((booking) => ({ hour: (booking.startsAtMs - NIGHT) / HOUR_MS, kWh: booking.plannedKWh }));

type Minute = { hour: number; charging: boolean; amps: number };

/** Runs minute by minute until `untilHour`; the car's level follows the energy the charger delivers. */
const chargeUntil = async (
  app: App, charger: MockDevice, startPercent: number, untilHour: number,
): Promise<{ minutes: Minute[]; percent: number }> => {
  let percent = startPercent;
  const minutes: Minute[] = [];
  while (Date.now() < NIGHT + untilHour * HOUR_MS) {
    const charging = Boolean(await charger.getCapabilityValue('evcharger_charging'));
    const amps = Number(await charger.getCapabilityValue('target_charger_current'));
    minutes.push({ hour: (Date.now() - NIGHT) / HOUR_MS, charging, amps });
    if (charging) percent += (amps * WATTS_PER_AMP) / 60_000 / KWH_PER_PERCENT;
    const level = Math.floor(percent);
    if (level !== await charger.getCapabilityValue('measure_battery')) {
      await charger.setCapabilityValue('measure_battery', level);
      await api.ui_refresh_devices({ homey: app.homey });
    }
    await advanceMinutes(1);
  }
  return { minutes, percent };
};

describe('night charging task under a grid import limit only', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'Date', 'setTimeout', 'setInterval', 'setImmediate',
        'clearTimeout', 'clearInterval', 'clearImmediate', 'performance',
      ],
    });
    resetMockHomey();
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    {
      // 26 percentage points is 19.5 kWh: seven quarters at 16 A and a little more.
      name: 'a need the cheapest block holds stays inside it',
      plugInHour: 1.1, percent: 54, firstBookedHour: 2, lastBookedHour: 3.75, lastBookingKWh: 0.18, untilHour: 4,
    },
    {
      // 68 percentage points is 51 kWh: the cheapest block and most of the middle-priced quarters.
      name: 'a larger need adds the middle-priced quarters and never the dear evening',
      plugInHour: -0.9, percent: 12, firstBookedHour: 0, lastBookedHour: 4.5, lastBookingKWh: 1.32, untilHour: 4.75,
    },
  ])('books 16 A in the cheapest quarters and charges there in one run: $name', async ({
    plugInHour, percent, firstBookedHour, lastBookedHour, lastBookingKWh, untilHour,
  }) => {
    const { app, charger } = await boot(NIGHT + plugInHour * HOUR_MS, percent);
    await advanceMinutes(3);

    // One unbroken run of quarters, each at the charger's 16 A, the last one holding the rest.
    const booked = bookings(app);
    const quarterCount = (lastBookedHour - firstBookedHour) * 4 + 1;
    expect(booked.map((booking) => booking.hour))
      .toEqual(Array.from({ length: quarterCount }, (_, index) => firstBookedHour + index / 4));
    for (const booking of booked.slice(0, -1)) expect(booking.kWh).toBeCloseTo(TOP_QUARTER_KWH, 2);
    expect(booked.at(-1)?.kWh).toBeCloseTo(lastBookingKWh, 1);

    const { minutes, percent: reached } = await chargeUntil(app, charger, percent, untilHour);
    expect(reached).toBeGreaterThanOrEqual(TARGET_PERCENT);

    // Off until the first booked quarter, then one run: the charger starts once and
    // is at 16 A from the second booked quarter until the car reaches its target.
    const beforeRun = minutes.filter((minute) => minute.hour < firstBookedHour);
    expect(beforeRun.length).toBeGreaterThan(0);
    expect(beforeRun.every((minute) => !minute.charging)).toBe(true);
    const starts = minutes.filter((minute, index) => minute.charging && !minutes[index - 1]?.charging);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.hour).toBeLessThan(firstBookedHour + 2 / 60);
    const lastChargingHour = Math.max(...minutes.filter((minute) => minute.charging).map((minute) => minute.hour));
    const settledRun = minutes.filter((minute) => (
      minute.hour >= firstBookedHour + 0.25 && minute.hour <= lastChargingHour
    ));
    expect(settledRun.every((minute) => minute.charging && minute.amps === TOP_A)).toBe(true);
    expect(minutes.at(-1)?.charging).toBe(false);
  }, 120_000);
});
