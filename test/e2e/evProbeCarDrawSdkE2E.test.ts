/**
 * SDK-boundary e2e: a charger level starts at the top of its range and comes
 * down only when the charger refuses a level. A car that takes less than its
 * offer leaves the level where it is; the limit it keeps is its own
 * (`ev_car_offer_limits`).
 *
 * An amp-controlled Easee on the EV 1-phase control mode (6 to 32 A) starts a
 * session at 6 A with nothing learned. The charger reports every current PELS
 * sets, or the highest it takes when a case gives it a ceiling. The car answers
 * through the charger's phase currents (`measure_current.l1` to `l3`): it takes
 * its whole offer, a fixed share of it, or no more than a cap. Nothing inside
 * PELS is mocked: inputs are Homey settings, capabilities, whole-home power and
 * the clock; outputs are SDK writes and the persisted learned level.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_TARGET_POWER_REACHABILITY,
  EV_CAR_OFFER_LIMITS,
  MANAGED_DEVICES,
  NATIVE_EV_WIRING_DEVICES,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const CHARGER_ID = 'ev-charger';
const CHARGER_CURRENT_PATH = `manager/devices/device/${CHARGER_ID}/capability/target_charger_current`;
const PHASES = ['measure_current.l1', 'measure_current.l2', 'measure_current.l3'] as const;
/** The rest of the home; a case may raise it to leave the charger less room. */
let backgroundW = 1_000;
/** The highest current the charger takes; above it, it keeps this current and reports it. */
let chargerCeilingA = Number.POSITIVE_INFINITY;

type Car = (offeredA: number) => number;

const buildCharger = async (reportsPhaseCurrents: boolean): Promise<MockDevice> => {
  const charger = new MockDevice(
    CHARGER_ID,
    'EV charger',
    [
      'onoff', 'measure_power', 'target_charger_current', 'evcharger_charging', 'evcharger_charging_state',
      ...(reportsPhaseCurrents ? PHASES : []),
    ],
    'evcharger',
  );
  charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: 40, step: 1, setable: true });
  await charger.setCapabilityValue('onoff', true);
  await charger.setCapabilityValue('evcharger_charging', true);
  await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
  return charger;
};

/** The charger takes every current; the car draws `car(offer)` on the first phase. */
const simulate = (charger: MockDevice, initialCar: Car, reportsPhaseCurrents: boolean) => {
  let car = initialCar;
  const draw = async (offeredA: number): Promise<void> => {
    const drawA = car(offeredA);
    await charger.setCapabilityValue('measure_power', Math.round(drawA * 230));
    if (reportsPhaseCurrents) {
      await charger.setCapabilityValue('measure_current.l1', drawA);
      await charger.setCapabilityValue('measure_current.l2', 0);
      await charger.setCapabilityValue('measure_current.l3', 0);
    }
  };
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const putSpy = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    if (path !== CHARGER_CURRENT_PATH) return;
    const offeredA = Math.min((body as { value: number }).value, chargerCeilingA);
    if (offeredA !== (body as { value: number }).value) await charger.setCapabilityValue('target_charger_current', offeredA);
    await draw(offeredA);
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      const chargerW = Number(charger.getActualCapabilityValue('measure_power') ?? 0);
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + chargerW } }] };
    }
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });
  return {
    draw,
    /** The car on the charger changes how much it takes of the current it is offered. */
    changeCar: async (next: Car): Promise<void> => {
      car = next;
      await draw(Number(charger.getActualCapabilityValue('target_charger_current')));
    },
    currents: (): number[] => putSpy.mock.calls
      .filter(([path]) => path === CHARGER_CURRENT_PATH)
      .map(([, body]) => (body as { value: number }).value),
  };
};

const configureRuntime = (): void => {
  const enabled = { [CHARGER_ID]: true };
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 20);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, enabled);
  mockHomeyInstance.settings.set(MANAGED_DEVICES, enabled);
  mockHomeyInstance.settings.set(NATIVE_EV_WIRING_DEVICES, enabled);
  mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, {
    [CHARGER_ID]: { enabled: true, preset: 'ev_charger_1_phase', max: 7_360 },
  });
};

const readReachability = (): TargetPowerReachabilityState | undefined => {
  const stored = mockHomeyInstance.settings.get(DEVICE_TARGET_POWER_REACHABILITY) as unknown;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return undefined;
  return (stored as Record<string, TargetPowerReachabilityState>)[CHARGER_ID];
};

/** Starts a charging session at `startA` with `saved` as the learned evidence, and runs it for `forMs`. */
const runSession = async (
  car: Car, reportsPhaseCurrents: boolean, forMs: number, saved?: TargetPowerReachabilityState, startA = 6,
) => {
  // The charger reported its values well before PELS starts, as Homey dates a value by its last change.
  const startMs = Date.now();
  vi.setSystemTime(startMs - 10 * 60_000);
  const charger = await buildCharger(reportsPhaseCurrents);
  await charger.setCapabilityValue('target_charger_current', startA);
  setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
  configureRuntime();
  if (saved) mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_REACHABILITY, { [CHARGER_ID]: saved });
  const easee = simulate(charger, car, reportsPhaseCurrents);
  await easee.draw(startA);
  vi.setSystemTime(startMs);
  const app = createApp();
  await app.onInit();
  await vi.advanceTimersByTimeAsync(forMs);
  await drainPending();
  return { app, charger, easee };
};

/** Advances the clock 10 s at a time until `predicate` holds, at most `maxSteps` times. */
const advanceUntil = async (predicate: () => boolean, maxSteps: number): Promise<void> => {
  for (let step = 0; step < maxSteps && !predicate(); step += 1) await vi.advanceTimersByTimeAsync(10_000);
  await drainPending();
  if (!predicate()) throw new Error(`advanceUntil: not satisfied after ${maxSteps} steps`);
};

const readCarLimits = (): unknown => mockHomeyInstance.settings.get(EV_CAR_OFFER_LIMITS) ?? undefined;

const amps = (powerW: number | undefined): number | undefined => (powerW === undefined ? undefined : powerW / 230);

describe('EV probe judged on the car draw (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate',
        'performance',
      ],
    });
    vi.setSystemTime(Date.UTC(2026, 11, 27, 22, 2, 0));
    resetMockHomey();
    setMockDrivers({});
    backgroundW = 1_000;
    chargerCeilingA = Number.POSITIVE_INFINITY;
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const unplug = async (charger: MockDevice, easee: { draw: (offeredA: number) => Promise<void> }) => {
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await easee.draw(0);
  };
  const plugIn = async (charger: MockDevice, easee: { draw: (offeredA: number) => Promise<void> }, atA: number) => {
    await charger.setCapabilityValue('target_charger_current', atA);
    await charger.setCapabilityValue('evcharger_charging', true);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await easee.draw(atA);
  };

  it('runs a car that takes its whole offer at the top of the range at once, and saves nothing', async () => {
    const { easee } = await runSession((offeredA) => offeredA, true, 60 * 60_000);
    expect(easee.currents()).toEqual([32]);
    expect(readReachability()).toBeUndefined();
  });

  it('tries the level above the minimum for a car that always draws 75 % of its offer, sees it follow, and offers it the top', async () => {
    const { easee } = await runSession((offeredA) => offeredA * 0.75, true, 60 * 60_000);
    expect(easee.currents()).toEqual([8, 32]);
    expect(readReachability()).toBeUndefined();
    expect(readCarLimits()).toBeUndefined();
  });

  it('holds a car capped at 10 A to the limit it keeps, for the car, and leaves the charger level alone', async () => {
    const { easee } = await runSession((offeredA) => Math.min(offeredA, 10), true, 15 * 60_000);
    expect(easee.currents()).toEqual([32, 10]);
    expect(readCarLimits()).toMatchObject({ chargers: { [CHARGER_ID]: { limitA: 10, retryCount: 0 } } });
    expect(readReachability()).toBeUndefined();
  });

  it.each([
    ['reports phase currents', true],
    ['reports no phase currents', false],
  ] as const)('lowers the level to what a charger that %s keeps when it refuses a current', async (_case, phases) => {
    chargerCeilingA = 16;
    const { easee } = await runSession((offeredA) => offeredA, phases, 0);
    expect(easee.currents()).toEqual([32]);
    await advanceUntil(() => readReachability()?.probeFailureCount === 1, 30);
    const refusedAtMs = Date.now();
    expect(amps(readReachability()?.maxReachedPowerW)).toBe(16);
    expect(readReachability()?.nextProbeAtMs).toBeGreaterThan(refusedAtMs + 14 * 60_000);

    await advanceUntil(() => readReachability()?.probeFailureCount === 2, 120);
    expect(easee.currents()).toEqual([32, 20]);
    expect(amps(readReachability()?.maxReachedPowerW)).toBe(16);
  });

  it('brings a charger that sets itself to 32 A at plug-in down to a capped car\'s limit', async () => {
    const { app, charger, easee } = await runSession(
      (offeredA) => Math.min(offeredA, 10), true, 0, undefined, 32,
    );
    await advanceUntil(() => readCarLimits() !== undefined, 120);
    expect(easee.currents()).toEqual([10]);
    await unplug(charger, easee);
    await app.refreshTargetDevicesSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    // The charger starts the session at 32 A itself; the level above the car's limit is tried at once.
    await plugIn(charger, easee, 32);
    await app.refreshTargetDevicesSnapshot();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await drainPending();
    expect(easee.currents()).toEqual([10, 12, 10]);
    expect(readCarLimits()).toMatchObject({ chargers: { [CHARGER_ID]: { limitA: 10, retryCount: 0 } } });
    expect(readReachability()).toBeUndefined();
  });

  it('raises a level the charger refused on its own report at the next plug-in, and saves a new refusal at the settle', async () => {
    chargerCeilingA = 16;
    const { app, charger, easee } = await runSession((offeredA) => offeredA, true, 0);
    await advanceUntil(() => readReachability()?.probeFailureCount === 1, 30);
    expect(amps(readReachability()?.maxReachedPowerW)).toBe(16);
    await unplug(charger, easee);
    await app.refreshTargetDevicesSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    // The new session starts at the 32 A PELS asked for before; it answers no command, and the
    // charger's own report is the charger's answer.
    await plugIn(charger, easee, 32);
    await app.refreshTargetDevicesSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();
    expect(readReachability()).toMatchObject({ maxReachedPowerW: 7_360, probeFailureCount: 0 });

    // The home leaves room for less, then for the top again: the charger still stays at 16 A.
    const writesBefore = easee.currents().length;
    backgroundW = 17_000;
    await advanceUntil(() => easee.currents().length > writesBefore, 60);
    backgroundW = 1_000;
    await advanceUntil(() => readReachability()?.probeFailureCount === 1, 120);
    expect(amps(readReachability()?.maxReachedPowerW)).toBe(16);
    expect(easee.currents().slice(writesBefore)).toEqual([20, 32]);
  });

  it('keeps a charger level of 25 A through a capped car, and holds the next car to it', async () => {
    chargerCeilingA = 25;
    const { app, charger, easee } = await runSession((offeredA) => offeredA, true, 0);
    await advanceUntil(() => readReachability()?.probeFailureCount === 1, 30);
    const refused = readReachability();
    expect(amps(refused?.maxReachedPowerW)).toBe(25);
    const reconnect = async (car: Car, atA: number) => {
      await unplug(charger, easee);
      await app.refreshTargetDevicesSnapshot();
      await vi.advanceTimersByTimeAsync(60_000);
      await easee.changeCar(car);
      await plugIn(charger, easee, atA);
      await app.refreshTargetDevicesSnapshot();
    };

    await reconnect((offeredA) => Math.min(offeredA, 10), 25);
    await advanceUntil(() => readCarLimits() !== undefined, 120);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(easee.currents()).toEqual([32, 10]);
    expect(readReachability()?.maxReachedPowerW).toBe(refused?.maxReachedPowerW);

    const writesBefore = easee.currents().length;
    await reconnect((offeredA) => offeredA, 10);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await drainPending();
    // The plug-in retries the car's limit at 12 A and the charger's level at the 28 A above it, never
    // the top: the charger answers 25 A again, and its car took the retry, so its limit is gone.
    expect(easee.currents().slice(writesBefore)).toEqual([12, 28]);
    expect(readReachability()).toMatchObject({ maxReachedPowerW: refused?.maxReachedPowerW, probeFailureCount: 1 });
    expect(readCarLimits()).toEqual({ cars: {}, chargers: {} });
    expect(await charger.getCapabilityValue('target_charger_current')).toBe(25);
  });

  it('judges a charger that reports no phase currents on its report alone', async () => {
    const { easee } = await runSession((offeredA) => Math.min(offeredA, 10), false, 60 * 60_000);
    expect(easee.currents()).toEqual([32]);
    expect(readReachability()).toBeUndefined();
  });

  it('raises the level again, one level per try, once the charger takes more and its car takes it', async () => {
    chargerCeilingA = 16;
    await runSession((offeredA) => offeredA, true, 0);
    await advanceUntil(() => readReachability()?.probeFailureCount === 1, 30);
    expect(amps(readReachability()?.maxReachedPowerW)).toBe(16);
    chargerCeilingA = Number.POSITIVE_INFINITY;
    await advanceUntil(() => amps(readReachability()?.maxReachedPowerW) === 20, 120);
    expect(readReachability()).toMatchObject({ probeFailureCount: 0 });
    expect(readReachability()?.nextProbeAtMs).toBeUndefined();
    await advanceUntil(() => amps(readReachability()?.maxReachedPowerW) === 24, 60);
  });

  it('steps a charger with room up to the top of its range within one meter cycle', async () => {
    backgroundW = 17_000;
    const { easee } = await runSession((offeredA) => offeredA, true, 10 * 60_000);
    expect(easee.currents()).toEqual([14]);
    backgroundW = 1_000;
    const roomAtMs = Date.now();
    await advanceUntil(() => easee.currents().includes(32), 30);
    expect(Date.now() - roomAtMs).toBeLessThanOrEqual(30_000);
    expect(easee.currents()).toEqual([14, 32]);
  });

  it.each([
    ['climbed to without a refused try is dropped, so the charger starts at the top', 0, [32]],
    ['held by a refused try is kept', 1, [10]],
  ] as const)('reads a level saved before: one %s', async (_case, probeFailureCount, currents) => {
    const { easee } = await runSession((offeredA) => offeredA, true, 60_000, {
      profileFingerprint: 'ev_charger_1_phase:off=0,6a=1380,8a=1840,10a=2300,12a=2760,14a=3220,16a=3680,'
        + '20a=4600,24a=5520,28a=6440,32a=7360',
      maxReachedPowerW: 2_300,
      probeFailureCount,
      ...(probeFailureCount > 0 ? { nextProbeAtMs: Date.now() + 15 * 60_000 } : {}),
    });
    expect(easee.currents()).toEqual(currents);
  });
});
