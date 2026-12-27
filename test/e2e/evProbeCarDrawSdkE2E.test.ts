/**
 * SDK-boundary e2e: a charger level counts as reached only once the car took it.
 *
 * An amp-controlled Easee on the EV 1-phase control mode starts at 6 A with
 * nothing learned, and PELS climbs it one level at a time, probing each level
 * above the highest one reached. The charger reports every current PELS sets.
 * The car answers through the charger's phase currents (`measure_current.l1`
 * to `l3`): it takes its whole offer, a fixed share of it, or no more than a
 * cap. Nothing inside PELS is mocked: inputs are Homey settings, capabilities,
 * whole-home power and the clock; outputs are SDK writes and the persisted
 * learned maximum.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_TARGET_POWER_REACHABILITY,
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
const BACKGROUND_W = 1_000;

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
    if (path === CHARGER_CURRENT_PATH) await draw((body as { value: number }).value);
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      const chargerW = Number(charger.getActualCapabilityValue('measure_power') ?? 0);
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: BACKGROUND_W + chargerW } }] };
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

/** Starts a charging session at 6 A with nothing learned, and runs it for `forMs`. */
const runSession = async (car: Car, reportsPhaseCurrents: boolean, forMs: number) => {
  const charger = await buildCharger(reportsPhaseCurrents);
  await charger.setCapabilityValue('target_charger_current', 6);
  setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
  configureRuntime();
  const easee = simulate(charger, car, reportsPhaseCurrents);
  await easee.draw(6);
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
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    ['draws its whole offer', (offeredA: number) => offeredA],
    ['always draws 80 % of its offer and follows each raise', (offeredA: number) => offeredA * 0.8],
  ] as const)('raises the learned maximum for a car that %s', async (_case, car) => {
    const { easee } = await runSession(car, true, 60 * 60_000);
    expect(easee.currents()).toEqual([8, 10, 12, 14, 16, 20, 24, 28, 32]);
    expect(readReachability()).toMatchObject({ maxReachedPowerW: 7_360, probeFailureCount: 0 });
    expect(readReachability()?.nextProbeAtMs).toBeUndefined();
  });

  it('keeps the learned maximum where a capped car stopped taking more, and retries at once on a plug-in',
    async () => {
      const capped: Car = (offeredA) => Math.min(offeredA, 10);
      const { app, charger, easee } = await runSession(capped, true, 0);
      await advanceUntil(() => readReachability()?.probeFailureCount === 1, 360);
      const refused = readReachability();
      expect(amps(refused?.maxReachedPowerW)).toBe(10);
      expect(easee.currents()).toEqual([8, 10, 12]);
      const failedAtMs = Date.now();
      expect(refused?.nextProbeAtMs).toBeGreaterThan(failedAtMs + 14 * 60_000);

      // The car leaves; a new session starts on the same charger at 6 A, as the first one did.
      await charger.setCapabilityValue('evcharger_charging', false);
      await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
      await easee.draw(0);
      await app.refreshTargetDevicesSnapshot();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(amps(readReachability()?.maxReachedPowerW)).toBe(10);
      await charger.setCapabilityValue('target_charger_current', 6);
      await charger.setCapabilityValue('evcharger_charging', true);
      await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
      await easee.draw(6);
      await app.refreshTargetDevicesSnapshot();
      await drainPending();
      expect(readReachability()).toEqual({ ...refused, probeFailureCount: 0, nextProbeAtMs: undefined });

      const writesBefore = easee.currents().length;
      await advanceUntil(() => easee.currents().slice(writesBefore).includes(12), 60);
      expect(Date.now()).toBeLessThan(failedAtMs + 14 * 60_000);
    });

  it('raises the learned maximum and ends the back-off when the car on the charger starts taking more', async () => {
    const { easee } = await runSession((offeredA) => Math.min(offeredA, 10), true, 0);
    await advanceUntil(() => readReachability()?.probeFailureCount === 1, 360);
    expect(amps(readReachability()?.maxReachedPowerW)).toBe(10);
    const refusedAtMs = Date.now();

    await easee.changeCar((offeredA) => offeredA);
    await advanceUntil(() => amps(readReachability()?.maxReachedPowerW) === 12, 30);
    expect(Date.now() - refusedAtMs).toBeLessThan(5 * 60_000);
    expect(readReachability()).toMatchObject({ probeFailureCount: 0 });
    expect(readReachability()?.nextProbeAtMs).toBeUndefined();
  });

  it('judges the probe on the charger report alone when the charger reports no phase currents', async () => {
    const capped: Car = (offeredA) => Math.min(offeredA, 10);
    const { easee } = await runSession(capped, false, 60 * 60_000);
    expect(easee.currents()).toEqual([8, 10, 12, 14, 16, 20, 24, 28, 32]);
    expect(readReachability()).toMatchObject({ maxReachedPowerW: 7_360, probeFailureCount: 0 });
  });
});
