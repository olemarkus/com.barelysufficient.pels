/**
 * SDK-boundary e2e: a charger with nothing learnt is offered its top, or what
 * fits, and keeps nothing learnt unless the charger itself refuses a current.
 *
 * The amp-controlled charger starts at 6 A with nothing learnt. With room for
 * its 32 A top PELS offers 32 A at once; with room for less it offers what fits
 * at that moment. A charger that reports the new current only after the settle
 * is judged at the settle on its old report, and its late report puts back
 * what that settle replaced. A car that ramps up over minutes, takes less than
 * its offer, or whose draw moves by a few tenths of an amp between readings
 * leaves the level at the top. The charger reports through Homey's live feed,
 * and its values are dated by their last change. Nothing inside PELS is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_TARGET_POWER_REACHABILITY, MANAGED_DEVICES, NATIVE_EV_WIRING_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';

const CHARGER_ID = 'ev-charger';
const CHARGER_CURRENT_PATH = `manager/devices/device/${CHARGER_ID}/capability/target_charger_current`;
const START_MS = Date.UTC(2026, 11, 27, 22, 2, 0);
const PHASES = ['measure_current.l1', 'measure_current.l2', 'measure_current.l3'];
/** A few tenths of an amp, repeating; each reading moves by one of these from the car's draw. */
const NOISE_A = [0.2, -0.3, 0.1, 0.3, -0.2, 0.25, -0.1, 0.15, -0.25, 0.05];
const READING_MS = 10_000;

type Session = {
  phases: boolean;
  /** The current the car takes of an offer. */
  car?: (offeredA: number) => number;
  /** The charger reports a new current this long after PELS writes it; at once when absent. */
  echoMs?: number;
  /** The car moves to its new draw over this long, in steps of one reading; at once when absent. */
  rampMs?: number;
  noise?: boolean;
  /** The rest of the home; 1 kW when absent. */
  backgroundW?: number;
  /** The hourly capacity limit; 20 kW when absent. */
  capacityKw?: number;
  /** The rest of the home falls to 1 kW at this time after start; it stays when absent. */
  backgroundFallsAtMs?: number;
  forMs: number;
};

const readReachability = (): TargetPowerReachabilityState | undefined => (
  (mockHomeyInstance.settings.get(DEVICE_TARGET_POWER_REACHABILITY) as Record<string, TargetPowerReachabilityState>
    | undefined)?.[CHARGER_ID]
);

/**
 * Runs a session from 6 A and returns each current PELS wrote with its second,
 * when the charger reached it, and the plan's soft limit behind each write.
 */
const runSession = async (session: Session) => {
  // The charger's values are dated well before PELS starts.
  vi.setSystemTime(START_MS - 10 * 60_000);
  const charger = new MockDevice(CHARGER_ID, 'EV charger', [
    'onoff', 'measure_power', 'target_charger_current', 'evcharger_charging', 'evcharger_charging_state',
    ...(session.phases ? PHASES : []),
  ], 'evcharger');
  charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: 40, step: 1, setable: true });
  charger.configureCapabilityBehavior('target_charger_current', { onApiWrite: {
    accept: true, updateActual: false, updateApi: false, emitCapabilityEvent: false, emitDeviceUpdate: false,
  } });
  const car = session.car ?? ((offeredA: number) => offeredA);
  let drawA = car(6);
  const report = (capabilityId: string, value: unknown) => charger.setActualCapabilityValue(capabilityId, value);
  const reportDraw = (amps: number) => {
    report('measure_power', Math.round(amps * 230));
    if (!session.phases) return;
    report('measure_current.l1', amps);
    report('measure_current.l2', 0);
    report('measure_current.l3', 0);
  };
  report('onoff', true);
  report('evcharger_charging', true);
  report('evcharger_charging_state', 'plugged_in_charging');
  report('target_charger_current', 6);
  reportDraw(drawA);
  vi.setSystemTime(START_MS);

  let reading = 0;
  let ramp: ReturnType<typeof setInterval> | undefined;
  const takeOffer = (offeredA: number) => {
    const from = drawA;
    const to = car(offeredA);
    const steps = Math.max(1, Math.round((session.rampMs ?? 0) / READING_MS));
    let step = 0;
    clearInterval(ramp);
    const next = () => {
      step += 1;
      drawA = from + ((to - from) * Math.min(step, steps)) / steps;
      if (step >= steps) clearInterval(ramp);
      reportDraw(drawA);
    };
    if (steps === 1) next();
    else ramp = setInterval(next, READING_MS);
  };
  const noise = session.noise ? setInterval(() => {
    reading += 1;
    reportDraw(drawA + (NOISE_A[reading % NOISE_A.length] ?? 0));
  }, READING_MS) : undefined;

  const writes: string[] = [];
  const reached: string[] = [];
  const softLimitsKw: (number | null | undefined)[] = [];
  const started: { app?: ReturnType<typeof createApp> } = {};
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    if (path !== CHARGER_CURRENT_PATH) return;
    const offeredA = (body as { value: number }).value;
    writes.push(`${(Date.now() - START_MS) / 1000}s:${offeredA}`);
    softLimitsKw.push(started.app?.planService.getLatestPlanSnapshotForUi()?.meta?.softLimitKw);
    const apply = () => {
      report('target_charger_current', offeredA);
      reached.push(`${(Date.now() - START_MS) / 1000}s:${offeredA}`);
      takeOffer(offeredA);
    };
    if (session.echoMs) setTimeout(apply, session.echoMs);
    else apply();
  });
  let backgroundW = session.backgroundW ?? 1_000;
  if (session.backgroundFallsAtMs !== undefined) {
    setTimeout(() => { backgroundW = 1_000; }, session.backgroundFallsAtMs);
  }
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      const chargerW = Number(charger.getActualCapabilityValue('measure_power') ?? 0);
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + chargerW } }] };
    }
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });

  setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(CAPACITY_LIMIT_KW, session.capacityKw ?? 20);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CONTROLLABLE_DEVICES, { [CHARGER_ID]: true });
  settings.set(MANAGED_DEVICES, { [CHARGER_ID]: true });
  settings.set(NATIVE_EV_WIRING_DEVICES, { [CHARGER_ID]: true });
  settings.set(DEVICE_TARGET_POWER_CONFIGS, {
    [CHARGER_ID]: { enabled: true, preset: 'ev_charger_1_phase', max: 7_360 },
  });
  connectLiveFeed();
  started.app = createApp();
  await started.app.onInit();
  await vi.advanceTimersByTimeAsync(session.forMs);
  clearInterval(ramp);
  clearInterval(noise);
  return { writes, reached, softLimitsKw };
};

describe('EV charger that answers slowly (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [
      'Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate',
      'performance',
    ] });
    vi.setSystemTime(START_MS);
    resetMockHomey();
    setMockDrivers({});
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([true, false])(
    'keeps nothing learnt for a charger that reports 32 A only two minutes after the write (phase currents: %s)',
    async (phases) => {
      const { writes, reached } = await runSession({ phases, echoMs: 120_000, forMs: 30 * 60_000 });
      // At the 90 s settle the charger still reports 6 A, so the level falls to
      // it; the 32 A report at 120 s puts back nothing learnt before PELS writes
      // anything lower, as the charger still reports the 6 A the plan holds.
      expect(writes).toEqual(['0s:32']);
      expect(reached).toEqual(['120s:32']);
      expect(readReachability()).toBeUndefined();
    },
  );

  it('keeps nothing learnt for a slow charger with room for only 12 A', async () => {
    const { writes } = await runSession({
      phases: true, echoMs: 120_000, backgroundW: 5_200, capacityKw: 8, forMs: 200_000,
    });
    expect(writes).toEqual(['0s:12']);
    expect(readReachability()).toBeUndefined();
  });

  it('raises a slow charger straight to what fits once the room grows, never a rung at a time', async () => {
    const { writes, softLimitsKw } = await runSession({
      phases: true, echoMs: 120_000, backgroundW: 5_200, capacityKw: 8, backgroundFallsAtMs: 600_000,
      forMs: 30 * 60_000,
    });
    // Each step-up is judged at its settle, and the late report puts back what
    // that settle replaced, so no back-off holds the next step.
    expect(writes).toEqual(['0s:12', '600s:28', '900s:32']);
    // The plan's soft limit behind each write, after the home falls to 1 kW at 600 s.
    expect(softLimitsKw.map((limitKw) => Number(limitKw?.toFixed(1)))).toEqual([8.3, 8.4, 8.7]);
    expect(readReachability()).toBeUndefined();
  });

  it.each([
    ['ramps up to its offer over two and a half minutes', { rampMs: 150_000 }],
    ['ramps up over two and a half minutes with draw readings that move by a few tenths of an amp',
      { rampMs: 150_000, noise: true }],
    ['takes its whole offer with draw readings that move by a few tenths of an amp', { noise: true }],
  ] as const)('keeps the top for a car that %s', async (_case, car) => {
    const { writes } = await runSession({ phases: true, ...car, forMs: 30 * 60_000 });
    expect(writes).toEqual(['0s:32']);
    expect(readReachability()).toBeUndefined();
  });

  it.each([
    // Kept through the retry 15 minutes after the limit was confirmed.
    ['', { car: (offeredA: number) => Math.min(offeredA, 10) }, ['0s:32', '90s:10', '1200s:12', '1290s:10']],
    // The noise lifts the limit at the retry; once a reading shows the car taking 12 A in full it is
    // offered the top, on spare power, and lowered to its limit again.
    [' with draw readings that move by a few tenths of an amp',
      { car: (offeredA: number) => Math.min(offeredA, 10), noise: true },
      ['0s:32', '90s:10', '1200s:12', '1560s:32', '1650s:10']],
  ] as const)('holds a car capped at 10 A to its own limit, not the charger level%s', async (_case, car, expected) => {
    const { writes } = await runSession({ phases: true, ...car, forMs: 30 * 60_000 });
    expect(writes).toEqual(expected);
    expect(readReachability()).toBeUndefined();
  });

  it('offers a charger with nothing learnt what fits under the limit, not its top', async () => {
    const { writes, softLimitsKw } = await runSession({
      phases: true, backgroundW: 5_200, capacityKw: 8, forMs: 30 * 60_000,
    });
    // Each rung PELS offers is the highest on the 6, 8, 10, 12, 14, 16 A ladder
    // that fits beside the 5.2 kW home under the plan's soft limit at that
    // moment: 12 A at 8.3 kW, and 14 A once the safe pace has risen to 8.6 kW.
    expect(writes).toEqual(['0s:12', '1800s:14']);
    expect(softLimitsKw).toEqual([8.3, 8.6]);
    expect(readReachability()).toBeUndefined();
  });
});
