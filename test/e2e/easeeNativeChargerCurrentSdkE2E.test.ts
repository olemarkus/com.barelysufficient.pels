/**
 * SDK-boundary e2e for built-in Easee charger current control.
 *
 * The production shape: an Easee charger (`no.easee` 2.0.5) has just started a
 * session, and the charger has reset its dynamic charger current to 32 A, which
 * the app publishes on `target_charger_current`. The owner runs the EV 1-phase
 * control mode with built-in control on, and the house is over the hard cap.
 *
 * Nothing internal is mocked. The charger and the home total arrive through the
 * Homey API seam; the assertion is the capability PELS writes back: a lower
 * whole-amp current on `target_charger_current`, and no stepped-load Flow
 * trigger, because no bridge Flow is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  DEVICE_POWER_CONTROL_MODES,
  DEVICE_TARGET_POWER_CONFIGS,
  EV_CAR_OFFER_LIMITS,
  MANAGED_DEVICES,
  NATIVE_EV_WIRING_DEVICES,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending, drainUntil } from '../utils/asyncDrain';
import { connectLiveFeed, emitDeviceUpdate, settleLiveFeed } from '../helpers/liveFeedSocketHarness';
import api from '../../api';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';

const CHARGER_ID = 'easee-charger';
const CHARGER_CURRENT_PATH = `manager/devices/device/${CHARGER_ID}/capability/target_charger_current`;
const RESET_CURRENT_A = 32;
const RESET_POWER_W = RESET_CURRENT_A * 230;

async function buildEaseeCharger(
  settings: Record<string, unknown> = {},
  extraCapabilities: readonly string[] = [],
): Promise<MockDevice> {
  const charger = new MockDevice(
    CHARGER_ID,
    'Elbillader',
    [
      'onoff', 'measure_power', 'target_charger_current', 'evcharger_charging', 'evcharger_charging_state',
      ...extraCapabilities,
    ],
    'evcharger',
  );
  charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  charger.setSettings(settings);
  charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: 40, step: 1, setable: true });
  await charger.setCapabilityValue('onoff', true);
  await charger.setCapabilityValue('target_charger_current', RESET_CURRENT_A);
  await charger.setCapabilityValue('measure_power', RESET_POWER_W);
  await charger.setCapabilityValue('evcharger_charging', true);
  await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
  return charger;
}

function reportHomePower(
  powerW: number | (() => number),
  flowInventory: () => 'empty' | 'legacy' | 'verified' | 'unavailable' = () => 'empty',
  waitForFlows?: Promise<void>,
): void {
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      const totalW = typeof powerW === 'number' ? powerW : powerW();
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: totalW } }] };
    }
    if (path === 'manager/flow/flow/') return {};
    if (path === 'manager/flow/advancedflow/') {
      await waitForFlows;
      const inventory = flowInventory();
      if (inventory === 'unavailable') throw new Error('Flow inventory unavailable');
      return inventory === 'empty' ? {} : {
        // Production has these blocks in unrelated Flows. One such block used
        // to invalidate the whole inventory, hiding the charger's valid Flow.
        unrelated: { cards: { start: { type: 'start' }, delay: { type: 'delay' }, note: { type: 'note' } } },
        'legacy-easee-current': {
          name: 'Easee current',
          cards: {
            trigger: {
              id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed',
              type: 'trigger',
              args: { device: { id: CHARGER_ID } },
            },
            control: inventory === 'legacy' ? {
              id: `homey:device:${CHARGER_ID}:setDynamicChargerCurrent`,
              type: 'action',
            } : {
              id: 'homey:app:com.barelysufficient.pels:report_stepped_load_power',
              type: 'action',
              args: { device: { id: CHARGER_ID } },
            },
          },
        },
      };
    }
    return originalGet(path);
  });
}

function configureRuntime(nativeWiringEnabled: boolean): void {
  const enabled = { [CHARGER_ID]: true };
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 8);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, enabled);
  mockHomeyInstance.settings.set(MANAGED_DEVICES, enabled);
  if (nativeWiringEnabled) mockHomeyInstance.settings.set(NATIVE_EV_WIRING_DEVICES, enabled);
  mockHomeyInstance.settings.set('overshoot_behaviors', { [CHARGER_ID]: { action: 'set_step' } });
  mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, {
    [CHARGER_ID]: { enabled: true, preset: 'ev_charger_1_phase', max: RESET_POWER_W },
  });
}

const SWITCH_PATH = `manager/devices/device/${CHARGER_ID}/capability/evcharger_charging`;

// The Easee cloud's answer to a dynamic current (Easee app 2.0.5): below 6 A
// pauses the open session, and 6 A or more on a paused session resumes it.
// `evcharger_charging` is true only while charging; the app sets it just before
// the plug state, both from the one charger mode. The current is set at once.
// A pause trails it, as it does in production (17-37 s), held back past two
// meter readings so PELS decides before the mode changes. A resume trails it by
// about 5 minutes (production, 2026-09-25: 08:11:26 to 08:16:27): Easee holds
// the charger in `Awaiting Start` before it offers the car current. PELS sees
// these values through its device reads, since `setCapabilityValue` emits no
// realtime event; the realtime path is pinned in
// `test/integration/easeeNativeChargerCurrent.test.ts`.
const EASEE_MODE_CHANGE_DELAY_MS = 25_000;
const EASEE_RESUME_HOLD_MS = 300_000;
const EASEE_MIN_CHARGING_CURRENT_A = 6;

type SimulatedEasee = {
  writesTo: (capabilityPath: string) => unknown[];
  setBackgroundW: (watts: number) => void;
  /** The owner setting the dynamic current in the Easee app. */
  setCurrentInApp: (currentA: number) => Promise<void>;
};

/**
 * How the car answers a new current while it charges: `currentChangeDelayMs`
 * after the charger offers it (14-30 s in production; 0 applies it at once), or
 * never, for a car that will not draw more.
 */
type CarResponse = {
  currentChangeDelayMs?: number;
  takesNewCurrent?: boolean;
  /** The current the car takes of an offer, reported on the charger's first phase; the whole offer when absent. */
  drawA?: (offeredA: number) => number;
};

function simulateEasee(charger: MockDevice, car: CarResponse = {}): SimulatedEasee {
  let modeChange: ReturnType<typeof setTimeout> | undefined;
  let currentChange: ReturnType<typeof setTimeout> | undefined;
  const followRunningCurrent = async (nextCurrentA: number): Promise<void> => {
    if (car.takesNewCurrent === false) return;
    const apply = async (): Promise<void> => {
      const drawA = car.drawA?.(nextCurrentA) ?? nextCurrentA;
      await charger.setCapabilityValue('measure_power', drawA * 230);
      if (car.drawA) await charger.setCapabilityValue('measure_current.p1', drawA);
    };
    if (!car.currentChangeDelayMs) {
      await apply();
      return;
    }
    clearTimeout(currentChange);
    currentChange = setTimeout(() => { void apply(); }, car.currentChangeDelayMs);
  };
  const currentA = (): number => Number(charger.getActualCapabilityValue('target_charger_current') ?? 0);
  const applyChargerMode = async (charging: boolean): Promise<void> => {
    await charger.setCapabilityValue('evcharger_charging', charging);
    await charger.setCapabilityValue('evcharger_charging_state', charging ? 'plugged_in_charging' : 'plugged_in_paused');
    await charger.setCapabilityValue('measure_power', charging ? currentA() * 230 : 0);
  };
  // The hold is timed from the resume. Whether a further raise inside it
  // restarts it is not known from production; it is modelled as not.
  let holding = false;
  const scheduleMode = (charging: boolean, delayMs: number): void => {
    clearTimeout(modeChange);
    holding = charging;
    modeChange = setTimeout(() => { holding = false; void applyChargerMode(charging); }, delayMs);
  };
  const followCurrent = async (nextCurrentA: number): Promise<void> => {
    const charging = charger.getActualCapabilityValue('evcharger_charging_state') === 'plugged_in_charging';
    if (nextCurrentA < EASEE_MIN_CHARGING_CURRENT_A) {
      await charger.setCapabilityValue('measure_power', 0);
      scheduleMode(false, EASEE_MODE_CHANGE_DELAY_MS);
    } else if (charging) {
      clearTimeout(modeChange);
      await followRunningCurrent(nextCurrentA);
    } else if (!holding) {
      scheduleMode(true, EASEE_RESUME_HOLD_MS);
    }
  };
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const putSpy = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    if (path === CHARGER_CURRENT_PATH) await followCurrent((body as { value: number }).value);
  });
  let backgroundW = 0;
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
    writesTo: (capabilityPath) => putSpy.mock.calls
      .filter(([path]) => path === capabilityPath)
      .map(([, body]) => (body as { value?: unknown }).value),
    setBackgroundW: (watts) => { backgroundW = watts; },
    setCurrentInApp: async (nextCurrentA) => {
      await charger.setCapabilityValue('target_charger_current', nextCurrentA);
      await followCurrent(nextCurrentA);
    },
  };
}

type LoggedEvent = { event?: unknown };

/**
 * `log`, also recording each structured event the app logs into `events`, as
 * it reaches the Homey logging seam (`app.log`, one JSON line each).
 */
function recordingLog(
  events: LoggedEvent[],
  log: (...args: unknown[]) => void,
): (...args: unknown[]) => void {
  return (...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== 'string') continue;
      try {
        events.push(JSON.parse(arg) as LoggedEvent);
      } catch { /* not a structured line */ }
    }
    log(...args);
  };
}

async function buildChargingEasee(): Promise<MockDevice> {
  const charger = await buildEaseeCharger();
  await charger.setCapabilityValue('target_charger_current', 6);
  await charger.setCapabilityValue('measure_power', 6 * 230);
  return charger;
}

describe('built-in Easee charger current (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      // `performance` too: the plan-rebuild scheduler reads the monotonic
      // clock, so leaving it real strands a queued rebuild (test/AGENTS.md).
      toFake: [
        'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
        'clearTimeout', 'clearInterval', 'clearImmediate',
      ],
    });
    // Early in an empty hourly bucket, 9.36 kW is above the safe pace toward
    // the 8 kWh hard cap. Late in the hour the unused energy allowance would
    // legitimately let that instantaneous draw continue.
    vi.setSystemTime(Date.UTC(2026, 8, 15, 4, 1, 52));
    resetMockHomey();
    setMockDrivers({});
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([false, true])('uses Automatic native amps and refreshes charger limits with an existing preset %s', async (hasSavedPreset) => {
    connectLiveFeed();
    // The simulator models one-phase 230 V. These are decoded charger-app
    // settings, independent of a phase model authored in PELS.
    const wiring = { phaseMode: 'Locked to single phase', detectedPowerGridType: 'TN_3_PHASE' };
    const charger = await buildEaseeCharger({ ...wiring, maxChargerCurrent: '16', circuitFuse: '16' });
    await charger.setCapabilityValue('target_charger_current', 16);
    await charger.setCapabilityValue('measure_power', 16 * 230);
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 3);
    // Opt in explicitly: the existing native-wiring selection is itself an
    // authored Manual setup, even when it has no PELS power preset.
    mockHomeyInstance.settings.set(DEVICE_POWER_CONTROL_MODES, { [CHARGER_ID]: 'automatic' });
    const savedPreset = { enabled: true, preset: 'ev_charger_3_phase', max: 22_080 };
    if (hasSavedPreset) {
      mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, { [CHARGER_ID]: savedPreset });
    } else {
      mockHomeyInstance.settings.unset(DEVICE_TARGET_POWER_CONFIGS);
    }
    const simulator = simulateEasee(charger);
    simulator.setBackgroundW(1_000);
    const app = createApp();
    await app.onInit();
    await settleLiveFeed();

    const initial = (await api.ui_devices({ homey: app.homey })).devices.find((device) => device.id === CHARGER_ID);
    expect(initial?.automaticPowerControl?.mode).toBe('automatic');
    expect(initial?.automaticPowerControl?.profile.steps[1])
      .toEqual({ id: '6a', planningCurrentA: 6, planningPowerW: 1380 });
    expect(initial?.automaticPowerControl?.profile.steps.at(-1))
      .toEqual({ id: '16a', planningCurrentA: 16, planningPowerW: 3680 });
    expect(initial?.steppedLoadProfile).toEqual(initial?.automaticPowerControl?.profile);
    expect(initial?.targetPowerConfig).toBeUndefined();

    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntil(() => simulator.writesTo(CHARGER_CURRENT_PATH).some((value) => (
      typeof value === 'number' && value >= 6 && value < 16
    )));
    expect(simulator.writesTo(CHARGER_CURRENT_PATH).every((value) => (
      typeof value === 'number' && Number.isInteger(value) && value >= 6 && value <= 16
    ))).toBe(true);
    expect(mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed ?? []).toEqual([]);

    // A Homey device.update carries changed charger settings and capability
    // metadata. Automatic follows that source instead of the dormant preset.
    charger.setSettings({ ...wiring, maxChargerCurrent: '8', circuitFuse: '8' });
    charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: 12, step: 1, setable: true });
    await simulator.setCurrentInApp(8);
    emitDeviceUpdate(charger.toHomeyApiDevice());
    await drainPending();
    const refreshed = (await api.ui_devices({ homey: app.homey })).devices.find((device) => device.id === CHARGER_ID);
    expect(refreshed?.automaticPowerControl?.profile.steps.at(-1))
      .toEqual({ id: '8a', planningCurrentA: 8, planningPowerW: 1840 });
    expect(refreshed?.steppedLoadProfile).toEqual(refreshed?.automaticPowerControl?.profile);
    expect(refreshed?.reportedStepId).toBe('8a');
    expect(mockHomeyInstance.settings.get(DEVICE_TARGET_POWER_CONFIGS))
      .toEqual(hasSavedPreset ? { [CHARGER_ID]: savedPreset } : null);
  });

  it.each([
    ['holds the current when the car draws less than it is offered', 4.6, false],
    ['raises the current when the car draws what it is offered', 8, true],
  ] as const)('%s', async (_name, carDrawA, expectRaise) => {
    connectLiveFeed();
    const wiring = { phaseMode: 'Locked to single phase', detectedPowerGridType: 'TN_3_PHASE' };
    const charger = await buildEaseeCharger(
      { ...wiring, maxChargerCurrent: '16', circuitFuse: '16' },
      ['measure_current.p1', 'measure_current.p2', 'measure_current.p3'],
    );
    await charger.setCapabilityValue('target_charger_current', 8);
    await charger.setCapabilityValue('measure_power', carDrawA * 230);
    await charger.setCapabilityValue('measure_current.p1', carDrawA);
    await charger.setCapabilityValue('measure_current.p2', 0);
    await charger.setCapabilityValue('measure_current.p3', 0);
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 11);
    mockHomeyInstance.settings.set(DEVICE_POWER_CONTROL_MODES, { [CHARGER_ID]: 'automatic' });
    mockHomeyInstance.settings.unset(DEVICE_TARGET_POWER_CONFIGS);
    // A car that limits itself keeps its draw whatever it is offered.
    const simulator = simulateEasee(charger, { takesNewCurrent: false });
    simulator.setBackgroundW(1_000);
    const app = createApp();
    await app.onInit();
    await settleLiveFeed();

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await drainPending();

    const raises = simulator.writesTo(CHARGER_CURRENT_PATH).filter((value) => typeof value === 'number' && value > 8);
    expect(raises.length > 0).toBe(expectRaise);
  });

  it('tries a higher current once there is room after a charger settles at its minimum', async () => {
    connectLiveFeed();
    const charger = await buildEaseeCharger(
      { detectedPowerGridType: 'IT_3_PHASE', maxChargerCurrent: '20', circuitFuse: '20' },
      ['measure_current.p1', 'measure_current.p2', 'measure_current.p3'],
    );
    await charger.setCapabilityValue('target_charger_current', 6);
    await charger.setCapabilityValue('measure_power', 920);
    await charger.setCapabilityValue('measure_current.p1', 4.5);
    await charger.setCapabilityValue('measure_current.p2', 0);
    await charger.setCapabilityValue('measure_current.p3', 4.5);
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set(DEVICE_POWER_CONTROL_MODES, { [CHARGER_ID]: 'automatic' });
    mockHomeyInstance.settings.unset(DEVICE_TARGET_POWER_CONFIGS);
    const easee = simulateEasee(charger, { takesNewCurrent: false });
    const raises = () => easee.writesTo(CHARGER_CURRENT_PATH)
      .filter((current) => typeof current === 'number' && current > 6);
    easee.setBackgroundW(6_900);

    const app = createApp();
    await app.onInit();
    await settleLiveFeed();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await drainPending();
    expect(raises()).toEqual([]);

    easee.setBackgroundW(1_000);
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    await drainPending();
    expect(raises()).toEqual([7]);
    expect(easee.writesTo(SWITCH_PATH)).toEqual([]);
  });

  it.each([
    // Tried at 7 A at once, the draw follows: the car takes a share of any offer, and gets what fits.
    ['takes three quarters of any offer', (offeredA: number) => offeredA * 0.75, [7, 12]],
    ['stays 1.4 A under any offer', (offeredA: number) => offeredA - 1.4, [7, 12]],
    // Within 1.3 A of its offer it takes the minimum in full, and gets what fits without a try.
    ['stays 1.2 A under any offer', (offeredA: number) => offeredA - 1.2, [12]],
    // The draw stays at the try of 7 A: back to 6 A, tried again 15 minutes on.
    ['limits itself', (offeredA: number) => Math.min(offeredA, 4.6), [7, 6, 7, 6]],
  ] as const)('raises the offer from the minimum only while the draw follows: a car that %s', async (_name, drawA, offers) => {
    connectLiveFeed();
    const wiring = { phaseMode: 'Locked to single phase', detectedPowerGridType: 'TN_3_PHASE' };
    const charger = await buildEaseeCharger(
      { ...wiring, maxChargerCurrent: '12', circuitFuse: '12' },
      ['measure_current.p1', 'measure_current.p2', 'measure_current.p3'],
    );
    await charger.setCapabilityValue('target_charger_current', 6);
    await charger.setCapabilityValue('measure_power', drawA(6) * 230);
    await charger.setCapabilityValue('measure_current.p1', drawA(6));
    await charger.setCapabilityValue('measure_current.p2', 0);
    await charger.setCapabilityValue('measure_current.p3', 0);
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set(DEVICE_POWER_CONTROL_MODES, { [CHARGER_ID]: 'automatic' });
    mockHomeyInstance.settings.unset(DEVICE_TARGET_POWER_CONFIGS);
    const easee = simulateEasee(charger, { drawA, currentChangeDelayMs: 20_000 });
    easee.setBackgroundW(1_000);

    const app = createApp();
    await app.onInit();
    await settleLiveFeed();
    await vi.advanceTimersByTimeAsync(50 * 60_000);
    await drainPending();

    expect(easee.writesTo(CHARGER_CURRENT_PATH)).toEqual(offers);
  });

  it.each([
    // Due at the back-off 15 minutes after the hold began, the try waits until the hour's allowance has room for it.
    ['has spare power for the try', 2_500, ['300s:6:undefined', '1810s:7:true', '2110s:6:undefined']],
    ['has no spare power for the try', 2_650, ['300s:6:undefined']],
  ] as const)('never raises a car drawing under its offer when another device would have to be shed, and tries the level above its hold on spare power only: a home that %s', async (_name, backgroundW, expected) => {
    connectLiveFeed();
    const wiring = { phaseMode: 'Locked to single phase', detectedPowerGridType: 'TN_3_PHASE' };
    const charger = await buildEaseeCharger(
      { ...wiring, maxChargerCurrent: '16', circuitFuse: '16' },
      ['measure_current.p1', 'measure_current.p2', 'measure_current.p3'],
    );
    await charger.setCapabilityValue('target_charger_current', 8);
    await charger.setCapabilityValue('measure_power', 4.6 * 230);
    await charger.setCapabilityValue('measure_current.p1', 4.6);
    await charger.setCapabilityValue('measure_current.p2', 0);
    await charger.setCapabilityValue('measure_current.p3', 0);
    const heater = new MockDevice('heater', 'Heater', ['onoff', 'measure_power'], 'socket');
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1_500);
    setMockDrivers({ driverA: new MockDriver('driverA', [charger, heater]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set(MANAGED_DEVICES, { [CHARGER_ID]: true, heater: true });
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [CHARGER_ID]: true, heater: true });
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { [CHARGER_ID]: 1, heater: 2 } });
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 3.8);
    mockHomeyInstance.settings.set(DEVICE_POWER_CONTROL_MODES, { [CHARGER_ID]: 'automatic' });
    mockHomeyInstance.settings.unset(DEVICE_TARGET_POWER_CONFIGS);
    const simulator = simulateEasee(charger, { takesNewCurrent: false });
    // The heater's 1.5 kW is in the house reading.
    simulator.setBackgroundW(backgroundW);
    const putSpy = vi.mocked(mockHomeyInstance.api.put);
    const app = createApp();
    await app.onInit();
    await settleLiveFeed();

    // Each new current with the elapsed time and whether the plan made it a trial on spare power.
    const seen: string[] = [];
    for (let elapsedS = 0; elapsedS < 40 * 60; elapsedS += 10) {
      if (elapsedS === 1_200) {
        expect(app.deviceManager.evCarOfferLimits.readCarOfferTrial(CHARGER_ID, Date.now())).toEqual({ aboveA: 6, levelA: 7 });
      }
      const writes = simulator.writesTo(CHARGER_CURRENT_PATH);
      if (writes.length > seen.length) {
        const planned = (app.planService.getLatestPlanSnapshot()?.devices as Array<{ id: string; stepUpSparePowerOnly?: true }>)
          .find(({ id }) => id === CHARGER_ID);
        seen.push(`${elapsedS}s:${String(writes.at(-1))}:${String(planned?.stepUpSparePowerOnly)}`);
      }
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await drainPending();
    expect(seen).toEqual(expected);
    // Never offered above the 8 A it drew under, and the heater was never shed for it.
    expect(putSpy.mock.calls.filter(([path]) => path === 'manager/devices/device/heater/capability/onoff')).toEqual([]);
    expect(mockHomeyInstance.settings.get(EV_CAR_OFFER_LIMITS) ?? undefined).toBeUndefined();
  });

  it.each([
    // The retry of 11 A lifts the limit; every level above it is still a try on spare power.
    ['has spare power', 500, ['0s:11:true', '300s:14:true', '1390s:15:true']],
    ['has no spare power', 1_200, ['90s:11:true']],
  ] as const)('offers a car whose retry lifted its saved limit the levels above it only on spare power: a home that %s', async (_name, backgroundW, expected) => {
    connectLiveFeed();
    const wiring = { phaseMode: 'Locked to single phase', detectedPowerGridType: 'TN_3_PHASE' };
    const charger = await buildEaseeCharger(
      { ...wiring, maxChargerCurrent: '16', circuitFuse: '16' },
      ['measure_current.p1', 'measure_current.p2', 'measure_current.p3'],
    );
    await charger.setCapabilityValue('target_charger_current', 10);
    await charger.setCapabilityValue('measure_power', 10 * 230);
    await charger.setCapabilityValue('measure_current.p1', 10);
    await charger.setCapabilityValue('measure_current.p2', 0);
    await charger.setCapabilityValue('measure_current.p3', 0);
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 3.8);
    mockHomeyInstance.settings.set(DEVICE_POWER_CONTROL_MODES, { [CHARGER_ID]: 'automatic' });
    mockHomeyInstance.settings.unset(DEVICE_TARGET_POWER_CONFIGS);
    // A limit of 10 A saved for the charger, its retry due: the car now takes whatever it is offered.
    mockHomeyInstance.settings.set(EV_CAR_OFFER_LIMITS, {
      cars: {}, chargers: { [CHARGER_ID]: { limitA: 10, retryCount: 1, nextRetryAtMs: Date.now() - 1 } },
    });
    const easee = simulateEasee(charger, { drawA: (offeredA) => offeredA });
    easee.setBackgroundW(backgroundW);
    const app = createApp();
    await app.onInit();
    await settleLiveFeed();
    const seen: string[] = [];
    for (let elapsedS = 0; elapsedS < 30 * 60; elapsedS += 10) {
      const writes = easee.writesTo(CHARGER_CURRENT_PATH);
      if (writes.length > seen.length) {
        const planned = (app.planService.getLatestPlanSnapshot()?.devices as Array<{ id: string; stepUpSparePowerOnly?: true }>)
          .find(({ id }) => id === CHARGER_ID);
        seen.push(`${elapsedS}s:${String(writes.at(-1))}:${String(planned?.stepUpSparePowerOnly)}`);
      }
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await drainPending();
    expect(seen).toEqual(expected);
    expect(mockHomeyInstance.settings.get(EV_CAR_OFFER_LIMITS)).toEqual({ cars: {}, chargers: {} });
  });

  it('keeps a car that took its offer and then tapered at the 6 A capacity lowered it to, once there is room again', async () => {
    connectLiveFeed();
    const wiring = { phaseMode: 'Locked to single phase', detectedPowerGridType: 'TN_3_PHASE' };
    const charger = await buildEaseeCharger(
      { ...wiring, maxChargerCurrent: '16', circuitFuse: '16' },
      ['measure_current.p1', 'measure_current.p2', 'measure_current.p3'],
    );
    await charger.setCapabilityValue('target_charger_current', 16);
    await charger.setCapabilityValue('measure_power', 16 * 230);
    await charger.setCapabilityValue('measure_current.p1', 16);
    await charger.setCapabilityValue('measure_current.p2', 0);
    await charger.setCapabilityValue('measure_current.p3', 0);
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set(DEVICE_POWER_CONTROL_MODES, { [CHARGER_ID]: 'automatic' });
    mockHomeyInstance.settings.unset(DEVICE_TARGET_POWER_CONFIGS);
    let carA = 16;
    const easee = simulateEasee(charger, { drawA: (offeredA) => Math.min(offeredA, carA) });
    easee.setBackgroundW(1_000);
    const app = createApp();
    await app.onInit();
    await settleLiveFeed();
    const seen: string[] = [];
    const run = async (forS: number, fromS: number) => {
      for (let elapsedS = fromS; elapsedS < fromS + forS; elapsedS += 10) {
        const writes = easee.writesTo(CHARGER_CURRENT_PATH);
        if (writes.length > seen.length) seen.push(`${elapsedS}s:${String(writes.at(-1))}`);
        await vi.advanceTimersByTimeAsync(10_000);
      }
    };
    // The car takes its 16 A; then the rest of the home leaves room for no more than 6 A.
    await run(600, 0);
    easee.setBackgroundW(7_400);
    await run(900, 600);
    // At 6 A the car tapers to 3 A while the rest of the home takes what it frees; then the home has room again.
    carA = 3;
    easee.setBackgroundW(7_400 + 3 * 230);
    await charger.setCapabilityValue('measure_current.p1', 3);
    await charger.setCapabilityValue('measure_power', 3 * 230);
    await run(600, 1_500);
    easee.setBackgroundW(1_000);
    await run(1_800, 2_100);
    await drainPending();
    // Lowered by capacity step by step; once tapered at 6 A, the car draws under its offer and is not stepped up.
    expect(seen).toEqual(['610s:7', '660s:6']);
  });

  it('lowers the charger current on target_charger_current without a bridge Flow', async () => {
    const charger = await buildEaseeCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    // The 32 A reset plus 2 kW of background load, against an 8 kW hard cap.
    reportHomePower(RESET_POWER_W + 2_000);

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);

    const chargerCurrentWrites = (): number[] => putSpy.mock.calls
      .filter(([path]) => path === CHARGER_CURRENT_PATH)
      .map(([, body]) => (body as { value?: unknown }).value)
      .filter((value): value is number => typeof value === 'number');
    await drainUntil(() => chargerCurrentWrites().length > 0);

    const [firstWrite] = chargerCurrentWrites();
    expect(Number.isInteger(firstWrite)).toBe(true);
    expect(firstWrite).toBeLessThan(RESET_CURRENT_A);
    expect(mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed ?? []).toEqual([]);
  });

  it('waits for the native route before sending a charger step at startup', async () => {
    const charger = await buildEaseeCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(false);
    let releaseFlows: () => void = () => {};
    const flowRead = new Promise<void>((resolve) => { releaseFlows = resolve; });
    let totalW = RESET_POWER_W + 200;
    reportHomePower(() => totalW, undefined, flowRead);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();

    try {
      await app.onInit();
      await vi.advanceTimersByTimeAsync(10_000);
      await drainPending();
      expect(mockHomeyInstance.api.get).toHaveBeenCalledWith('manager/flow/advancedflow/');
      expect(mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed ?? []).toEqual([]);
      expect(putSpy.mock.calls.filter(([path]) => path === CHARGER_CURRENT_PATH)).toEqual([]);

      releaseFlows();
      totalW = RESET_POWER_W + 2_000;
      await vi.advanceTimersByTimeAsync(15_000);
      const writes = () => putSpy.mock.calls.filter(([path]) => path === CHARGER_CURRENT_PATH);
      await drainUntil(() => writes().length > 0);
      const first = writes()[0]?.[1] as { value: number };
      expect(first.value).toBeGreaterThan(6);
      expect(first.value).toBeLessThan(RESET_CURRENT_A);
      expect(mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed ?? []).toEqual([]);
    } finally {
      releaseFlows();
    }
  });

  it('turns built-in control on for a charger Homey lists after the start-up Flow scan, without reading Flows again', async () => {
    const heater = new MockDevice('heater', 'Heater', ['onoff', 'measure_power'], 'socket');
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 500);
    const listed: MockDevice[] = [heater];
    setMockDrivers({ driverA: new MockDriver('driverA', listed) });
    configureRuntime(false);
    mockHomeyInstance.settings.set(MANAGED_DEVICES, { [CHARGER_ID]: true, heater: true });
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [CHARGER_ID]: true, heater: true });
    reportHomePower(1_000);
    const flowReads = () => vi.mocked(mockHomeyInstance.api.get).mock.calls
      .filter(([path]) => path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/').length;
    const detections = (events: LoggedEvent[]) => events
      .filter((entry) => entry.event === 'flow_conflict_detection')
      .map((entry) => (entry as { scanSource?: unknown }).scanSource);

    const app = createApp();
    const loggedEvents: LoggedEvent[] = [];
    app.log = recordingLog(loggedEvents, app.log.bind(app));
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntil(() => detections(loggedEvents).includes('startup'));
    await drainPending();
    const readsAfterStartup = flowReads();
    expect(readsAfterStartup).toBeGreaterThan(0);
    expect(app.builtInControlFlowConflicts.resolveNativeWiringEnabled(CHARGER_ID)).toBe(false);

    // Homey lists the charger now; the next full device read commits it.
    listed.push(await buildEaseeCharger());
    await app.refreshTargetDevicesSnapshot();
    await drainUntil(() => app.builtInControlFlowConflicts.resolveNativeWiringEnabled(CHARGER_ID));

    const charger = (await api.ui_devices({ homey: app.homey })).devices.find((device) => device.id === CHARGER_ID);
    expect(charger?.controlAdapter).toEqual({ activationAvailable: true, activationEnabled: true });
    expect(flowReads()).toBe(readsAfterStartup);
    expect(detections(loggedEvents)).toEqual(['startup', 'device_list']);
  });

  it('leaves a Manual charger at its reported current when another device is limited', async () => {
    const charger = await buildEaseeCharger();
    const heater = new MockDevice('heater', 'Heater', ['onoff', 'measure_power'], 'socket');
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 2_000);
    setMockDrivers({ driverA: new MockDriver('driverA', [charger, heater]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set(MANAGED_DEVICES, { [CHARGER_ID]: true, heater: true });
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [CHARGER_ID]: false, heater: true });
    reportHomePower(RESET_POWER_W + 2_000);

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const heaterPath = 'manager/devices/device/heater/capability/onoff';
    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntil(() => putSpy.mock.calls.some(([path]) => path === heaterPath));

    // The other load was actually limited: this exercises the same fairness
    // clamp that must leave the Manual charger's current alone.
    expect(putSpy).toHaveBeenCalledWith(heaterPath, pelsCapabilityWrite(false));
    expect(putSpy.mock.calls.filter(([path]) => path === CHARGER_CURRENT_PATH)).toEqual([]);
    expect(putSpy.mock.calls.filter(([path]) => path === SWITCH_PATH)).toEqual([]);
    expect(mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed ?? []).toEqual([]);
    expect(charger.getActualCapabilityValue('target_charger_current')).toBe(RESET_CURRENT_A);
  });

  it('pauses at 0 A and resumes by current, never through the charging switch', async () => {
    const charger = await buildChargingEasee();
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set('overshoot_behaviors', {});

    const easee = simulateEasee(charger);
    easee.setBackgroundW(9_000);
    const { writesTo } = easee;
    const MODE_CHANGE_DELAY_MS = EASEE_MODE_CHANGE_DELAY_MS;

    const app = createApp();
    const loggedEvents: LoggedEvent[] = [];
    app.log = recordingLog(loggedEvents, app.log.bind(app));
    await app.onInit();
    // 1.38 kW of charging on top of 9 kW of other load, against an 8 kW hard cap.
    for (let tick = 0; tick < 30 && !writesTo(CHARGER_CURRENT_PATH).includes(0); tick += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await drainUntil(() => writesTo(CHARGER_CURRENT_PATH).includes(0));
    const pausedAt = writesTo(CHARGER_CURRENT_PATH).lastIndexOf(0);

    // Still over the cap while the switch echo is in flight and after it lands:
    // nothing may put current back on offer and resume the session.
    await vi.advanceTimersByTimeAsync(MODE_CHANGE_DELAY_MS + 20_000);
    await drainPending();
    expect(charger.getActualCapabilityValue('evcharger_charging_state')).toBe('plugged_in_paused');
    expect(writesTo(CHARGER_CURRENT_PATH).slice(pausedAt + 1).filter((currentA) => currentA !== 0)).toEqual([]);

    // The other load goes away; the paused charger gets its current back.
    easee.setBackgroundW(1_000);
    const resumed = (): boolean => writesTo(CHARGER_CURRENT_PATH).slice(
      writesTo(CHARGER_CURRENT_PATH).lastIndexOf(0) + 1,
    ).some((currentA) => typeof currentA === 'number' && currentA >= 6);
    for (let tick = 0; tick < 60 && !resumed(); tick += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await drainUntil(resumed);

    // Easee holds the resumed charger for about 5 minutes. PELS switched it on
    // and Easee took the current, so the switch-on is confirmed, not a command
    // the charger failed to answer: no retry back-off, no second resume.
    for (let elapsedMs = 0; elapsedMs < EASEE_RESUME_HOLD_MS - 10_000; elapsedMs += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await drainPending();
    expect(charger.getActualCapabilityValue('evcharger_charging_state')).toBe('plugged_in_paused');
    expect(loggedEvents.map(({ event }) => event)).toContain('binary_command_succeeded');
    expect(loggedEvents.filter(({ event }) => event === 'binary_command_reachability_backoff_armed')).toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000);
    await drainPending();

    // Back on at the lowest charging current, not the charger's maximum, and
    // never by starting a session: the switch was not written in either direction.
    const resumeWrites = writesTo(CHARGER_CURRENT_PATH).slice(pausedAt + 1).filter((currentA) => currentA !== 0);
    expect(resumeWrites[0]).toBe(6);
    expect(writesTo(SWITCH_PATH)).toEqual([]);
    expect(charger.getActualCapabilityValue('evcharger_charging_state')).toBe('plugged_in_charging');
  });

  it('puts current back when the owner sets 0 A in the Easee app', async () => {
    const charger = await buildChargingEasee();
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set('overshoot_behaviors', {});
    const easee = simulateEasee(charger);
    easee.setBackgroundW(1_000);

    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(30_000);
    await drainPending();
    const writesBefore = easee.writesTo(CHARGER_CURRENT_PATH).length;

    // Plenty of room, so PELS wants the charger running: 0 A set by hand is
    // the switch going off outside PELS, and PELS decides about it again.
    await easee.setCurrentInApp(0);
    const putBack = (): boolean => easee.writesTo(CHARGER_CURRENT_PATH)
      .slice(writesBefore)
      .some((currentA) => typeof currentA === 'number' && currentA >= 6);
    for (let tick = 0; tick < 60 && !putBack(); tick += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await drainUntil(putBack);

    // Back at a charging level PELS chose (it was ramping up when the owner
    // stepped in), by current alone: the switch was never written.
    const putBackA = easee.writesTo(CHARGER_CURRENT_PATH).slice(writesBefore).find((currentA) => currentA !== 0);
    expect(putBackA).toBeGreaterThanOrEqual(6);
    expect(easee.writesTo(SWITCH_PATH)).toEqual([]);
    await vi.advanceTimersByTimeAsync(EASEE_RESUME_HOLD_MS);
    await drainPending();
    expect(charger.getActualCapabilityValue('evcharger_charging_state')).toBe('plugged_in_charging');
  });

  it.each([
    ['steps up again soon after the last step reaches the meter', true],
    ['keeps the five-minute wait when the car does not take the new current', false],
  ])('%s', async (_label, takesNewCurrent) => {
    const charger = await buildChargingEasee();
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set('overshoot_behaviors', {});
    // The car takes each new current 20 s after the charger offers it, or never.
    const easee = simulateEasee(charger, { currentChangeDelayMs: 20_000, takesNewCurrent });
    const increases: Array<{ atMs: number; currentA: number }> = [];
    // Room for a few amps above 6 A, so the first increase stops well short of 32 A.
    let backgroundW = 5_500;
    let tickCount = 0;
    const tick = async (): Promise<void> => {
      // A real meter's value moves a few watts between reports.
      tickCount += 1;
      easee.setBackgroundW(backgroundW + (tickCount % 3) * 10);
      await vi.advanceTimersByTimeAsync(5_000);
      const last = easee.writesTo(CHARGER_CURRENT_PATH).filter((value) => typeof value === 'number').at(-1);
      if (typeof last === 'number' && last > (increases.at(-1)?.currentA ?? 6)) {
        increases.push({ atMs: Date.now(), currentA: last });
      }
    };

    // The other load is already on when PELS starts.
    easee.setBackgroundW(backgroundW);
    const app = createApp();
    await app.onInit();
    for (let count = 0; count < 60 && increases.length === 0; count += 1) await tick();
    expect(increases).toHaveLength(1);

    // The other load goes away: room for a much higher current.
    backgroundW = 1_000;
    for (let count = 0; count < 80 && increases.length === 1; count += 1) await tick();
    const [first, second] = increases;
    expect(second).toBeDefined();
    const waitMs = second!.atMs - first!.atMs;
    if (takesNewCurrent) expect(waitMs).toBeLessThan(150_000);
    else expect(waitMs).toBeGreaterThanOrEqual(290_000);
  });

  it.each([
    ['pauses and restarts at 6 A a charger whose car takes its top when another load comes on', true,
      ['0s:32', '20s:6', '20s:0', '350s:6', '350s:6']],
    ['keeps the top for a charger whose car does not take it when another load comes on', false, ['0s:32']],
  ])('%s', async (_label, takesNewCurrent, expectedWrites) => {
    const charger = await buildChargingEasee();
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(true);
    mockHomeyInstance.settings.set('overshoot_behaviors', {});
    // The car takes each new current 20 s after the charger offers it, or never.
    const easee = simulateEasee(charger, { currentChangeDelayMs: 20_000, takesNewCurrent });
    const startMs = Date.now();
    const app = createApp();
    await app.onInit();
    // PELS starts with the charger alone on the meter and offers its top; a
    // 5.5 kW load comes on with the first meter report after that.
    const writes: string[] = [];
    const noteWrites = (): void => {
      for (const currentA of easee.writesTo(CHARGER_CURRENT_PATH).slice(writes.length)) {
        writes.push(`${(Date.now() - startMs) / 1000}s:${String(currentA)}`);
      }
    };
    noteWrites();
    for (let tickCount = 1; tickCount <= 120; tickCount += 1) {
      // A real meter's value moves a few watts between reports.
      easee.setBackgroundW(5_500 + (tickCount % 3) * 10);
      await vi.advanceTimersByTimeAsync(5_000);
      noteWrites();
    }
    expect(writes).toEqual(expectedWrites);
  });

  it('keeps an existing Easee bridge Flow authoritative after upgrade', async () => {
    const charger = await buildEaseeCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(false);
    reportHomePower(RESET_POWER_W + 2_000, () => 'legacy');

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await app.onInit();

    const reportStep = mockHomeyInstance.flow._actionCardListeners.report_stepped_load_power;
    if (!reportStep) throw new Error('Expected report_stepped_load_power to be registered.');
    await expect(reportStep({ device: CHARGER_ID, power_w: `${RESET_POWER_W} W` })).resolves.toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntil(() => (
      (mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed ?? []).length > 0
    ));

    expect(putSpy.mock.calls.filter(([path]) => path === CHARGER_CURRENT_PATH)).toEqual([]);
    const legacyFlowRequests = mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed ?? [];
    expect(legacyFlowRequests.length).toBeGreaterThan(0);
    expect(legacyFlowRequests.every((request) => (
      request.state !== undefined && request.state.deviceId === CHARGER_ID
    ))).toBe(true);

    const payload = await api.ui_devices({ homey: app.homey });
    expect(payload.devices.find((device) => device.id === CHARGER_ID)).toMatchObject({
      controlAdapter: { activationAvailable: true, activationEnabled: false },
      flowConflict: { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'Easee current' },
    });

    // The old return lane remains accepted while native current observation is disabled.
    await expect(reportStep({ device: CHARGER_ID, power_w: '1380 W' })).resolves.toBe(true);
  });

  it('keeps a verified stepped Flow across restart while the inventory is unavailable', async () => {
    const charger = await buildEaseeCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [charger]) });
    configureRuntime(false);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, true);
    let inventory: 'verified' | 'unavailable' = 'verified';
    let homeW = RESET_POWER_W;
    reportHomePower(() => homeW, () => inventory);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const flowRequests = () => mockHomeyInstance.flow._triggerCardTriggers.desired_stepped_load_changed ?? [];
    const nativeWrites = () => putSpy.mock.calls.filter(([path]) => path === CHARGER_CURRENT_PATH);
    const startAndReport = async () => {
      const app = createApp();
      await app.onInit();
      const reportStep = mockHomeyInstance.flow._actionCardListeners.report_stepped_load_power;
      if (!reportStep) throw new Error('Expected report_stepped_load_power to be registered.');
      await expect(reportStep({ device: CHARGER_ID, power_w: `${RESET_POWER_W} W` })).resolves.toBe(true);
      return app;
    };

    const app = await startAndReport();
    await vi.advanceTimersByTimeAsync(10_000);
    await api.ui_refresh_flow_conflicts({ homey: app.homey });
    // Simulation persisted the verified inventory without leaving a live command.
    await app.onUninit();
    await drainPending();

    inventory = 'unavailable';
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    const previousRequests = flowRequests().length;
    const rebooted = await startAndReport();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(api.ui_refresh_flow_conflicts({ homey: rebooted.homey })).rejects.toThrow(
      'Homey Flows could not be checked right now',
    );

    homeW += 2_000;
    await vi.advanceTimersByTimeAsync(30_000);
    await drainUntil(() => flowRequests().length > previousRequests);
    expect(nativeWrites()).toEqual([]);
  });
});
