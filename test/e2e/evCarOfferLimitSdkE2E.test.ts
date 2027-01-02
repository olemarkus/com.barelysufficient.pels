/**
 * SDK-boundary e2e: a car that keeps to a limit below what its charger offers
 * is offered that limit, which PELS saves for the car (or for the charger when
 * no car is matched on it) and tries again above on the probe back-off and at
 * every plug-in. A car that takes a share of any offer, or takes its offer
 * once, is never limited.
 *
 * An amp-controlled Easee on the EV 1-phase control mode (6 to 32 A) reports
 * every current PELS sets. The car answers through the charger's phase
 * currents (`measure_current.p1` to `l3`), read again every 10 s. Nothing inside
 * PELS is mocked: inputs are Homey settings, capabilities, whole-home power and
 * the clock; outputs are SDK writes and the persisted limits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_TARGET_POWER_REACHABILITY, EV_CAR_ASSOCIATIONS, EV_CAR_OFFER_LIMITS,
  EV_CHARGER_CURRENT_LIMITS, MANAGED_DEVICES, NATIVE_EV_WIRING_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const CHARGER_ID = 'ev-charger';
const CHARGER_CURRENT_PATH = `manager/devices/device/${CHARGER_ID}/capability/target_charger_current`;
const PHASES = ['measure_current.p1', 'measure_current.p2', 'measure_current.p3'] as const;
const READING_MS = 10_000;
const MINUTE_MS = 60_000;
/** Plus or minus 0.3 A, one value a reading. */
const NOISE_A = [0.3, -0.3, 0.1, -0.2, 0.3, 0, -0.3, 0.2, -0.1, 0.25];
/** The rest of the home; a case may raise it to leave the charger less room. */
let backgroundW = 1_000;

/** What the car draws of the current it is offered, `nowMs` into the case. */
type Car = (offeredA: number, nowMs: number) => number;
type SavedLimit = { limitA: number; retryCount: number; nextRetryAtMs: number };
type SavedLimits = { cars: Record<string, SavedLimit>; chargers: Record<string, SavedLimit> };

const noise = (nowMs: number): number => NOISE_A[Math.floor(nowMs / READING_MS) % NOISE_A.length] ?? 0;
const capped = (capA: number): Car => (offeredA) => Math.min(offeredA, capA);
const full: Car = (offeredA) => offeredA;

const buildCharger = async (reportsPhaseCurrents: boolean, plugged: boolean): Promise<MockDevice> => {
  const charger = new MockDevice(CHARGER_ID, 'EV charger', [
    'onoff', 'measure_power', 'target_charger_current', 'evcharger_charging', 'evcharger_charging_state',
    ...(reportsPhaseCurrents ? PHASES : []),
  ], 'evcharger');
  charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: 40, step: 1, setable: true });
  await charger.setCapabilityValue('onoff', true);
  await charger.setCapabilityValue('evcharger_charging', plugged);
  await charger.setCapabilityValue('evcharger_charging_state', plugged ? 'plugged_in_charging' : 'plugged_out');
  return charger;
};

const buildCar = async (id: string, plugged: boolean): Promise<MockDevice> => {
  const car = new MockDevice(id, id, ['ev_charging_state', 'measure_battery'], 'car');
  await car.setCapabilityValue('ev_charging_state', plugged ? 'plugged_in' : 'plugged_out');
  await car.setCapabilityValue('measure_battery', 40);
  return car;
};

/** The charger takes every current; the car on it draws `car(offer)` on the first phase. */
const simulate = (charger: MockDevice, initialCar: Car, reportsPhaseCurrents: boolean, startMs: number) => {
  let car = initialCar;
  let plugged = true;
  const draw = async (): Promise<void> => {
    const offeredA = Number(charger.getActualCapabilityValue('target_charger_current') ?? 0);
    const drawA = plugged ? Math.max(0, car(offeredA, Date.now() - startMs)) : 0;
    await charger.setCapabilityValue('measure_power', Math.round(drawA * 230));
    if (reportsPhaseCurrents) {
      await charger.setCapabilityValue('measure_current.p1', drawA);
      await charger.setCapabilityValue('measure_current.p2', 0);
      await charger.setCapabilityValue('measure_current.p3', 0);
    }
  };
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const writes: { atS: number; currentA: number }[] = [];
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    if (path !== CHARGER_CURRENT_PATH) return;
    writes.push({ atS: (Date.now() - startMs) / 1000, currentA: (body as { value: number }).value });
    await draw();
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
    writes,
    currents: (): number[] => writes.map(({ currentA }) => currentA),
    changeCar: (next: Car): void => { car = next; },
    setPlugged: (next: boolean): void => { plugged = next; },
  };
};

const configureRuntime = (carIds: readonly string[]): void => {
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
  if (carIds.length > 0) mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds } });
};

const readLimits = (): SavedLimits | undefined => (mockHomeyInstance.settings.get(EV_CAR_OFFER_LIMITS) ?? undefined) as
  SavedLimits | undefined;
const chargerLimit = (): SavedLimit | undefined => readLimits()?.chargers[CHARGER_ID];

type Session = {
  car: Car;
  phases?: boolean;
  plugged?: boolean;
  saved?: SavedLimits;
  startA?: number;
  carIds?: readonly string[];
  /** The charging range the owner chose for the charger. */
  range?: { minA: number; maxA: number };
};

/** Starts PELS with the charger at `startA` and `saved` as the learnt limits. */
const startSession = async ({
  car, phases = true, plugged = true, saved, startA = 6, carIds = [], range,
}: Session) => {
  // The charger reported its values well before PELS starts, as Homey dates a value by its last change.
  const startMs = Date.now();
  vi.setSystemTime(startMs - 10 * MINUTE_MS);
  const charger = await buildCharger(phases, plugged);
  await charger.setCapabilityValue('target_charger_current', startA);
  const cars = new Map(await Promise.all(carIds.map(async (id) => [id, await buildCar(id, false)] as const)));
  setMockDrivers({ driverA: new MockDriver('driverA', [charger, ...cars.values()]) });
  configureRuntime(carIds);
  if (range) mockHomeyInstance.settings.set(EV_CHARGER_CURRENT_LIMITS, { [CHARGER_ID]: range });
  if (saved) mockHomeyInstance.settings.set(EV_CAR_OFFER_LIMITS, saved);
  const easee = simulate(charger, car, phases, startMs);
  easee.setPlugged(plugged);
  await easee.draw();
  vi.setSystemTime(startMs);
  const app = createApp();
  await app.onInit();
  /** Runs the clock `forMs` on, the car answering its offer again every 10 s. */
  const advance = async (forMs: number): Promise<void> => {
    for (let elapsed = 0; elapsed < forMs; elapsed += READING_MS) {
      await easee.draw();
      await vi.advanceTimersByTimeAsync(READING_MS);
    }
    await drainPending();
  };
  /** Runs the clock on until `predicate` holds, failing after `maxMs`. */
  const advanceUntil = async (predicate: () => boolean, maxMs: number): Promise<void> => {
    for (let elapsed = 0; elapsed < maxMs && !predicate(); elapsed += READING_MS) await advance(READING_MS);
    if (!predicate()) throw new Error(`advanceUntil: not satisfied after ${maxMs / 1000} s`);
  };
  const unplug = async (): Promise<void> => {
    easee.setPlugged(false);
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await easee.draw();
    await app.refreshTargetDevicesSnapshot();
    await advance(MINUTE_MS);
  };
  /** The car plugs in with the charger at `atA`, its own choice. */
  const plugIn = async (atA: number, next?: Car): Promise<void> => {
    if (next) easee.changeCar(next);
    easee.setPlugged(true);
    await charger.setCapabilityValue('target_charger_current', atA);
    await charger.setCapabilityValue('evcharger_charging', true);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await easee.draw();
  };
  const sinceS = (fromS: number): number[] => easee.writes.filter(({ atS }) => atS >= fromS)
    .map(({ currentA }) => currentA);
  const nowS = (): number => (Date.now() - startMs) / 1000;
  return { app, charger, cars, easee, advance, advanceUntil, unplug, plugIn, sinceS, nowS, startMs };
};

/** The charger in the last plan, which marks the level above a car's limit as a trial on spare power. */
const planCharger = (app: ReturnType<typeof createApp>) => (app.planService.getLatestPlanSnapshot()?.devices as
  Array<{ id: string; stepUpSparePowerOnly?: true }> | undefined)?.find(({ id }) => id === CHARGER_ID);

const planHold = (app: ReturnType<typeof createApp>) => {
  const snapshot = (app.latestTargetSnapshot as Array<{
    id: string; desiredStepId?: string; planningPowerKw?: number;
  }>).find(({ id }) => id === CHARGER_ID);
  const diagnostics = app.deviceManager.getEvChargingCurrentDiagnostics(CHARGER_ID, Date.now());
  const steps = diagnostics && 'plannerSteps' in diagnostics ? diagnostics.plannerSteps : [];
  return {
    desiredStepId: snapshot?.desiredStepId,
    planningPowerKw: snapshot?.planningPowerKw,
    ladderTop: steps.at(-1)?.id,
  };
};

describe('A car\'s own limit, learnt from its answer to the offer (SDK-boundary e2e)', () => {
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
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('a: runs a car that takes its whole offer at 32 A, and saves nothing', async () => {
    const session = await startSession({ car: full });
    await session.advance(10_000);
    // The first offer to a car with nothing learnt is an ordinary step.
    expect(planCharger(session.app)).toMatchObject({ id: CHARGER_ID });
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBeUndefined();
    await session.advance(30 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32]);
    expect(chargerLimit()).toBeUndefined();
  });

  it('b, c: lowers a car capped at 10 A to 10 A, saves it, and keeps it through the retry 15 minutes on', async () => {
    const session = await startSession({ car: capped(10) });
    await session.advanceUntil(() => chargerLimit() !== undefined, 15 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32, 10]);
    expect(chargerLimit()).toMatchObject({ limitA: 10, retryCount: 0 });
    const confirmed = chargerLimit();
    expect(confirmed && confirmed.nextRetryAtMs - Date.now()).toBe(15 * MINUTE_MS);
    await session.advance(300_000 - session.nowS() * 1000);
    expect(planHold(session.app)).toEqual({ desiredStepId: '10a', planningPowerKw: 2.3, ladderTop: '10a' });
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBeUndefined();
    await session.advance(1_200_000 - session.nowS() * 1000);
    // The level above the limit is tried on spare power only, for as long as the try lasts.
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBe(true);
    await session.advance(60_000);
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBe(true);

    await session.advanceUntil(() => chargerLimit()?.retryCount === 1, 30 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32, 10, 12, 10]);
    const retried = chargerLimit();
    expect(retried).toMatchObject({ limitA: 10, retryCount: 1 });
    expect(retried && retried.nextRetryAtMs - Date.now()).toBe(30 * MINUTE_MS);
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBeUndefined();
    expect(mockHomeyInstance.settings.get(DEVICE_TARGET_POWER_REACHABILITY) ?? undefined).toBeUndefined();
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
    'd: counts the retry of a noisy car capped at 10 A, lifted or not, and never steps it up while it draws under its offer (noise from %i)',
    async (from) => {
      const session = await startSession({ car: capped(10) });
      await session.advanceUntil(() => chargerLimit() !== undefined, 15 * MINUTE_MS);
      session.easee.changeCar((offeredA, nowMs) => Math.min(offeredA, 10) + noise(nowMs + from * READING_MS));
      await session.advance(3_000_000 - session.nowS() * 1000);
      const currents = session.easee.currents();
      expect(currents.slice(0, 3)).toEqual([32, 10, 12]);
      const relearnt = chargerLimit();
      if (currents.length === 3) {
        // Lifted at 12 A on a high reading, the car draws under 12 A at the next ones: no step up, and nothing saved.
        expect(relearnt).toBeUndefined();
        return;
      }
      // Kept, it is lowered again; lifted and taking 12 A in full, it is offered what fits and lowered to its level.
      expect([[10], [32, 10], [32, 12]]).toContainEqual(currents.slice(3));
      expect([10, 12]).toContain(relearnt?.limitA);
      expect(currents.at(-1)).toBe(relearnt?.limitA);
      expect(relearnt?.retryCount).toBe(1);
    },
  );

  it('d: offers a noisy car capped at 10 A more, once its retry lifted its limit, only as a trial on spare power', async () => {
    const session = await startSession({ car: capped(10) });
    await session.advanceUntil(() => chargerLimit() !== undefined, 15 * MINUTE_MS);
    session.easee.changeCar((offeredA, nowMs) => Math.min(offeredA, 10) + noise(nowMs));
    await session.advanceUntil(() => session.easee.currents().length === 3 && chargerLimit() === undefined, 30 * MINUTE_MS);
    let trialAtRaise: true | undefined;
    for (let elapsed = 0; elapsed < 10 * MINUTE_MS; elapsed += READING_MS) {
      await session.advance(READING_MS);
      if (session.easee.currents().length > 3) {
        trialAtRaise = planCharger(session.app)?.stepUpSparePowerOnly;
        break;
      }
    }
    expect(session.easee.currents()).toEqual([32, 10, 12, 32]);
    expect(trialAtRaise).toBe(true);
  });

  it('e: lowers a car that takes 80 % of any offer once, sees it follow, and offers it the top again', async () => {
    const session = await startSession({ car: (offeredA) => offeredA * 0.8, startA: 32 });
    await session.advance(30 * MINUTE_MS);
    // Its first reading is at 32 A.
    expect(session.easee.currents()).toEqual([28, 32]);
    expect(chargerLimit()).toBeUndefined();
  });

  it('e: tries 8 A on spare power for a car that takes 75 % of the 6 A it starts on, sees it follow, and offers it the top', async () => {
    const session = await startSession({ car: (offeredA) => offeredA * 0.75 });
    await session.advanceUntil(() => session.easee.currents().length > 0, 15 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([8]);
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBe(true);
    await session.advance(30 * MINUTE_MS);
    // Held at the read that judges it, tried at once, and taken for the connection at the read after.
    expect(session.easee.writes).toEqual([{ atS: 300, currentA: 8 }, { atS: 600, currentA: 32 }]);
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBeUndefined();
    expect(chargerLimit()).toBeUndefined();
  });

  it('e: steps a car that stays 1 A under any offer from 6 A to the top at once, and up again after a lowering to 6 A', async () => {
    const session = await startSession({ car: (offeredA) => Math.max(0, offeredA - 1) });
    await session.advance(10 * MINUTE_MS);
    expect(session.easee.writes).toEqual([{ atS: 0, currentA: 32 }]);
    mockHomeyInstance.settings.set(EV_CHARGER_CURRENT_LIMITS, { [CHARGER_ID]: { minA: 6, maxA: 6 } });
    await session.advance(6 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32, 6]);
    mockHomeyInstance.settings.set(EV_CHARGER_CURRENT_LIMITS, { [CHARGER_ID]: { minA: 6, maxA: 32 } });
    await session.advance(2 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32, 6, 32]);
    expect(chargerLimit()).toBeUndefined();
  });

  it('f: never lowers a noisy car that ramps up to 32 A over 150 s', async () => {
    const session = await startSession({
      car: (offeredA, nowMs) => Math.min(offeredA, 6 + (26 * Math.min(nowMs, 150_000)) / 150_000) + noise(nowMs),
    });
    await session.advance(30 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32]);
    expect(chargerLimit()).toBeUndefined();
  });

  it('g: never lowers a car that took 32 A and then tapers', async () => {
    const session = await startSession({
      car: (offeredA, nowMs) => Math.min(offeredA,
        nowMs <= 10 * MINUTE_MS ? 32 : Math.max(8, 32 - (24 * (nowMs - 10 * MINUTE_MS)) / (20 * MINUTE_MS))),
    });
    await session.advance(40 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32]);
    expect(chargerLimit()).toBeUndefined();
  });

  it('h: tries the level above a saved limit at once at a plug-in, and removes the limit when the car takes it', async () => {
    const session = await startSession({
      car: full, plugged: false,
      saved: { cars: {}, chargers: { [CHARGER_ID]: { limitA: 10, retryCount: 2, nextRetryAtMs: Date.now() + 60 * MINUTE_MS } } },
    });
    await session.advance(MINUTE_MS);
    await session.plugIn(6);
    await session.advanceUntil(() => session.easee.currents().includes(12), 10 * MINUTE_MS);
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBe(true);
    await session.advance(10 * MINUTE_MS);
    // Up to the saved limit it is an ordinary step; the level above is the try.
    expect(session.easee.currents()).toEqual([10, 12, 32]);
    expect(readLimits()).toEqual({ cars: {}, chargers: {} });
  });

  it('i: saves the limit of one of two cars alternating on the charger for that car only', async () => {
    const session = await startSession({
      car: capped(10), plugged: false, carIds: ['car-a', 'car-b'],
      saved: { cars: { 'car-a': { limitA: 10, retryCount: 1, nextRetryAtMs: Date.now() + 60 * MINUTE_MS } }, chargers: {} },
    });
    await session.advance(MINUTE_MS);
    const confirm = async (carId: string) => {
      await session.cars.get(carId)?.setCapabilityValue('ev_charging_state', 'plugged_in');
      await session.app.refreshTargetDevicesSnapshot();
      await api.ui_car_association_confirm({ homey: mockHomeyInstance as never, body: { chargerId: CHARGER_ID, carId } });
    };
    const leave = async (carId: string) => {
      await session.cars.get(carId)?.setCapabilityValue('ev_charging_state', 'plugged_out');
      await session.unplug();
    };
    const sessionA = session.nowS();
    await session.plugIn(6);
    await confirm('car-a');
    await session.advanceUntil(() => readLimits()?.cars['car-a']?.retryCount === 0, 20 * MINUTE_MS);
    expect(session.sinceS(sessionA)).toEqual([10, 12, 10]);
    await leave('car-a');

    const sessionB = session.nowS();
    await session.plugIn(6, full);
    await confirm('car-b');
    await session.advance(10 * MINUTE_MS);
    expect(session.sinceS(sessionB)).toEqual([32]);
    await leave('car-b');

    const againA = session.nowS();
    const firstConfirmAtMs = readLimits()?.cars['car-a']?.nextRetryAtMs;
    await session.plugIn(6, capped(10));
    await confirm('car-a');
    await session.advanceUntil(() => readLimits()?.cars['car-a']?.nextRetryAtMs !== firstConfirmAtMs, 20 * MINUTE_MS);
    expect(session.sinceS(againA)).toEqual([10, 12, 10]);
    expect(readLimits()).toEqual({ cars: { 'car-a': expect.objectContaining({ limitA: 10, retryCount: 0 }) }, chargers: {} });
  });

  it('j: saves the limit of a car capped at 10 A on a charger with no car for the charger', async () => {
    const session = await startSession({ car: capped(10) });
    await session.advance(5 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32, 10]);
    expect(readLimits()).toEqual({ cars: {}, chargers: { [CHARGER_ID]: expect.objectContaining({ limitA: 10 }) } });
    expect(mockHomeyInstance.settings.get(DEVICE_TARGET_POWER_REACHABILITY) ?? undefined).toBeUndefined();
  });

  it('k: brings a charger that sets itself to 32 A at plug-in to the level above the saved limit, then to the limit', async () => {
    const session = await startSession({
      car: capped(10), plugged: false,
      saved: { cars: {}, chargers: { [CHARGER_ID]: { limitA: 10, retryCount: 2, nextRetryAtMs: Date.now() + 60 * MINUTE_MS } } },
    });
    await session.advance(MINUTE_MS);
    await session.plugIn(32);
    await session.advanceUntil(() => chargerLimit()?.retryCount === 0, 20 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([12, 10]);
    expect(chargerLimit()).toMatchObject({ limitA: 10, retryCount: 0 });
    expect(mockHomeyInstance.settings.get(DEVICE_TARGET_POWER_REACHABILITY) ?? undefined).toBeUndefined();
  });

  it('l: judges no car on a charger that reports no phase currents', async () => {
    const session = await startSession({ car: capped(10), phases: false });
    await session.advance(30 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([32]);
    expect(readLimits()).toBeUndefined();
  });

  it('m: lowers a car capped at 10 A judged on the 12 A the home has room for', async () => {
    backgroundW = 17_400;
    const session = await startSession({ car: capped(10) });
    await session.advance(10 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([12, 10]);
    expect(chargerLimit()).toMatchObject({ limitA: 10 });
  });

  it('n: steps a car below its saved limit up to the limit as an ordinary step, and tries only above it on spare power', async () => {
    const session = await startSession({
      car: full, plugged: false,
      saved: { cars: {}, chargers: { [CHARGER_ID]: { limitA: 16, retryCount: 0, nextRetryAtMs: Date.now() + 60 * MINUTE_MS } } },
    });
    // Room for less than the limit.
    backgroundW = 18_500;
    await session.advance(MINUTE_MS);
    await session.plugIn(6);
    await session.app.refreshTargetDevicesSnapshot();
    await session.advance(3 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([8]);
    expect(planCharger(session.app)).toMatchObject({ id: CHARGER_ID });
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBeUndefined();
    backgroundW = 1_000;
    await session.advanceUntil(() => session.easee.currents().includes(20), 20 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([8, 16, 20]);
    expect(planCharger(session.app)?.stepUpSparePowerOnly).toBe(true);
  });

  it('o: holds a car that draws 7 A at the 10 A its range starts at, and offers it more once it takes the 10 A', async () => {
    const session = await startSession({
      car: (offeredA, nowMs) => Math.min(offeredA, nowMs < 10 * MINUTE_MS ? 7 : 32),
      startA: 16, range: { minA: 10, maxA: 16 },
    });
    await session.advance(9 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([10]);
    await session.advance(30 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([10, 16]);
    expect(chargerLimit()).toBeUndefined();
  });

  it('o: judges a lowering afresh when the range moves above the level it waits on', async () => {
    const session = await startSession({
      car: (offeredA, nowMs) => Math.min(offeredA, nowMs < 10 * MINUTE_MS ? 7 : 32), startA: 16,
    });
    await session.advanceUntil(() => session.easee.currents().includes(8), 9 * MINUTE_MS);
    mockHomeyInstance.settings.set(EV_CHARGER_CURRENT_LIMITS, { [CHARGER_ID]: { minA: 10, maxA: 16 } });
    await session.advance(40 * MINUTE_MS);
    expect(session.easee.currents()).toEqual([8, 16, 10, 16]);
  });
});
