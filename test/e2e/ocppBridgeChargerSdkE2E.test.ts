import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DEVICE_TARGET_POWER_CONFIGS,
  EV_CHARGER_CURRENT_LIMITS,
  MANAGED_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainUntil } from '../utils/asyncDrain';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';
import { stubHttpRequest } from '../helpers/httpRequestStub';

const ID = 'ocpp-bridge-charger';
const APP_ID = 'com.wisse.ocppbridge';
const SET_LIMIT_CARD = `homey:app:${APP_ID}:set_charging_current_limit`;
const pathFor = (capability: string) => `manager/devices/device/${ID}/capability/${capability}`;
const WATTS_PER_AMP = 230;

type Car = 'drawing' | 'full';
type Command = { kind: 'card'; amps: number } | { kind: 'switch'; value: boolean };
type Charger = {
  car: Car;
  /** Whether a session is open. */
  session: boolean;
  /** The last limit Homey set; `undefined` on a freshly paired charger. */
  limitA: number | undefined;
  minCurrent?: number;
  maxCurrent?: number;
  /** The charger takes no current limit: the card fails. */
  refusesLimit?: boolean;
};

/**
 * The OCPP Bridge app (`com.wisse.ocppbridge` 1.3.0 to 2.0.0), as it behaves:
 * - `evcharger_charging` (and its twin `onoff`) reads true only while the
 *   charger draws. Writing true opens a session or resumes a paused one;
 *   writing false ends the session.
 * - `evcharger_charging_state`: `plugged_in` with no session,
 *   `plugged_in_charging` while drawing, `plugged_in_paused` for a session the
 *   car holds open or a 0 A limit pauses.
 * - The `set_charging_current_limit` card sets the limit, kept between the
 *   `minCurrent` and `maxCurrent` device settings, and publishes it on
 *   `charging_limit`. The limit stays in force across sessions; a freshly
 *   paired charger has none until one is first set.
 */
function simulateBridge(charger: MockDevice, initial: Charger) {
  const minA = initial.minCurrent ?? 6;
  const maxA = initial.maxCurrent ?? 16;
  let car = initial.car;
  let session = initial.session;
  let limitA = initial.limitA;
  let backgroundW = 1000;
  const commands: Command[] = [];
  const state = (): string => {
    if (!session) return 'plugged_in';
    return car === 'drawing' && limitA !== 0 ? 'plugged_in_charging' : 'plugged_in_paused';
  };
  const drawing = (): boolean => state() === 'plugged_in_charging';
  const chargingW = (): number => (drawing() ? (limitA ?? maxA) * WATTS_PER_AMP : 0);
  const publish = (): void => {
    charger.setActualCapabilityValue('evcharger_charging_state', state());
    charger.setActualCapabilityValue('evcharger_charging', drawing());
    charger.setActualCapabilityValue('onoff', drawing());
    if (limitA !== undefined) charger.setActualCapabilityValue('charging_limit', limitA);
    charger.setActualCapabilityValue('measure_power', chargingW());
  };
  setInterval(publish, 5_000);
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const put = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    const value: unknown = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (path === pathFor('evcharger_charging') && typeof value === 'boolean') {
      commands.push({ kind: 'switch', value });
      session = value;
    }
  });
  const responseHeaders: Record<string, string> = { 'content-type': 'application/json', 'x-homey-id': 'mock-homey-id' };
  const response = (body: unknown) => ({
    ok: true, status: 200,
    headers: { get: (name: string) => responseHeaders[name.toLowerCase()] ?? null },
    json: async () => body,
  });
  const fetch = vi.fn(async (url: unknown, options?: { method?: string; body?: string }) => {
    if (options?.method === 'POST' && String(url).includes(encodeURIComponent(SET_LIMIT_CARD))) {
      const { args } = JSON.parse(options.body ?? '{}') as { args: { amps: number; device: { id: string } } };
      if (args.device.id !== ID || !Number.isInteger(args.amps) || args.amps < 1 || args.amps > 80) {
        throw new Error('bad action');
      }
      // Recorded as requested, before the app keeps it within the device settings.
      commands.push({ kind: 'card', amps: args.amps });
      if (initial.refusesLimit) {
        return { ...response({ error: 'The charger did not accept the charging limit' }), ok: false, status: 500 };
      }
      limitA = Math.min(maxA, Math.max(minA, args.amps));
      charger.setActualCapabilityValue('charging_limit', limitA);
      return response({ error: null });
    }
    return response({ intersectedScopes: ['homey.flow'] });
  });
  stubHttpRequest(fetch);
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') return {
      items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + chargingW() } }],
    };
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    if (path === 'manager/flow/flowcardaction') return [{ id: SET_LIMIT_CARD }];
    return originalGet(path);
  });
  return {
    commands,
    cardAmps: () => commands.flatMap((command) => (command.kind === 'card' ? [command.amps] : [])),
    switchWrites: () => put.mock.calls.filter(([path]) => path === pathFor('evcharger_charging'))
      .map(([, body]) => (body as { value: boolean }).value),
    limitA: () => limitA,
    state,
    setBackground: (watts: number) => { backgroundW = watts; },
    setCar: (next: Car) => { car = next; },
    /** Another of the app's cards sets the limit, kept within the device settings. */
    setLimitByAnotherCard: (amps: number) => {
      limitA = Math.min(maxA, Math.max(minA, amps));
      charger.setActualCapabilityValue('charging_limit', limitA);
    },
  };
}

async function buildBridge(initial: Charger): Promise<MockDevice> {
  const device = new MockDevice(ID, 'Garage charger', [
    'onoff', 'measure_power', 'meter_power', 'measure_current', 'measure_voltage', 'charging_status',
    'alarm_generic', 'evcharger_charging', 'evcharger_charging_state', 'measure_current.phase1',
    'measure_current.phase2', 'measure_current.phase3', 'measure_current.offered', 'charging_limit',
    'charging_activity',
  ], 'evcharger');
  device.setDriverIdentity({ ownerUri: `homey:app:${APP_ID}`, driverId: `homey:app:${APP_ID}:charger` });
  device.setCapabilityMetadata('evcharger_charging', { setable: true });
  device.setCapabilityMetadata('charging_limit', { setable: false, min: 0, max: 80, units: 'A' });
  device.setSettings({ minCurrent: initial.minCurrent ?? 6, maxCurrent: initial.maxCurrent ?? 16, carPhases: '1' });
  const drawing = initial.session && initial.car === 'drawing' && initial.limitA !== 0;
  let state = 'plugged_in';
  if (initial.session) state = drawing ? 'plugged_in_charging' : 'plugged_in_paused';
  await device.setCapabilityValue('evcharger_charging', drawing);
  await device.setCapabilityValue('onoff', drawing);
  await device.setCapabilityValue('evcharger_charging_state', state);
  await device.setCapabilityValue('charging_activity', drawing ? 'charging' : 'idle');
  if (initial.limitA !== undefined) await device.setCapabilityValue('charging_limit', initial.limitA);
  await device.setCapabilityValue('measure_power', drawing ? (initial.limitA ?? 16) * WATTS_PER_AMP : 0);
  setMockDrivers({ chargers: new MockDriver('chargers', [device]) });
  return device;
}

function configureRuntime(limitW: number, overshoot: 'turn_off' | 'set_step'): void {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, limitW / 1000);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [ID]: true });
  mockHomeyInstance.settings.set(MANAGED_DEVICES, { [ID]: true });
  mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: overshoot } });
}

function enableBuiltInCurrent(): void {
  mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, { [ID]: { enabled: true, preset: 'ev_charger_1_phase' } });
  mockHomeyInstance.settings.set('charging_current_control', { [ID]: { method: 'built_in', confirmation: 'none' } });
  mockHomeyInstance.settings.set('_homey_flow_api_key', 'test-key');
}

describe('OCPP Bridge charger (com.wisse.ocppbridge) at the SDK boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [
      'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
      'clearTimeout', 'clearInterval', 'clearImmediate',
    ] });
    vi.setSystemTime(Date.UTC(2026, 10, 6, 8, 2));
    resetMockHomey();
    setMockDrivers({});
    connectLiveFeed();
  });
  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('stops under pressure, and sets the planned limit before the switch on the next start', async () => {
    const initial: Charger = { car: 'drawing', session: true, limitA: 16, maxCurrent: 32 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 17 * WATTS_PER_AMP, 'turn_off');
    enableBuiltInCurrent();
    simulation.setBackground(1000 + 18 * WATTS_PER_AMP);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(95_000);
    expect(simulation.state()).toBe('plugged_in');
    // The limit stays in force across the stop; meanwhile another card raises it past what fits.
    simulation.setLimitByAnotherCard(32);
    await vi.advanceTimersByTimeAsync(10_000);
    simulation.setBackground(1000);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.state()).toBe('plugged_in_charging');
    const stop = simulation.commands.findIndex((command) => command.kind === 'switch' && !command.value);
    const start = simulation.commands.findIndex((command) => command.kind === 'switch' && command.value);
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(stop);
    const limitsBeforeStart = simulation.commands.slice(stop, start)
      .flatMap((command) => (command.kind === 'card' ? [command.amps] : []));
    expect(limitsBeforeStart.length).toBeGreaterThan(0);
    expect(limitsBeforeStart.at(-1)).toBeLessThanOrEqual(17);
    expect(simulation.switchWrites().filter((value) => value)).toEqual([true]);
  });

  it('lowers the current in whole amps through set_charging_current_limit and reads it back', async () => {
    const initial: Charger = { car: 'drawing', session: true, limitA: 32, maxCurrent: 32 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 20.5 * WATTS_PER_AMP, 'set_step');
    enableBuiltInCurrent();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(125_000);
    await drainUntil(() => simulation.cardAmps().length > 0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(simulation.cardAmps().length).toBeGreaterThan(0);
    for (const amps of simulation.cardAmps()) {
      expect(Number.isInteger(amps)).toBe(true);
      expect(amps).toBeGreaterThanOrEqual(6);
      expect(amps).toBeLessThanOrEqual(32);
    }
    expect(simulation.limitA()).toBeLessThanOrEqual(20);
    expect(simulation.limitA()).toBeGreaterThanOrEqual(6);
    expect(simulation.state()).toBe('plugged_in_charging');
  });

  it('starts and stops a managed charger without an API key, and runs no card', async () => {
    const initial: Charger = { car: 'drawing', session: true, limitA: 16 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 17 * WATTS_PER_AMP, 'turn_off');
    simulation.setBackground(1000 + 18 * WATTS_PER_AMP);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(95_000);
    expect(simulation.state()).toBe('plugged_in');
    simulation.setBackground(1000);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.state()).toBe('plugged_in_charging');
    expect(simulation.switchWrites()).toEqual([false, true]);
    expect(simulation.cardAmps()).toEqual([]);
  });

  it('starts and stops a charger with a saved API key and no current model through the switch alone', async () => {
    const initial: Charger = { car: 'drawing', session: true, limitA: 16 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 17 * WATTS_PER_AMP, 'turn_off');
    mockHomeyInstance.settings.set('_homey_flow_api_key', 'test-key');
    simulation.setBackground(1000 + 18 * WATTS_PER_AMP);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(95_000);
    expect(simulation.state()).toBe('plugged_in');
    simulation.setBackground(1000);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.state()).toBe('plugged_in_charging');
    expect(simulation.switchWrites()).toEqual([false, true]);
    expect(simulation.cardAmps()).toEqual([]);
  });

  it('does not start a charger that refuses the limit at a current it could not set', async () => {
    const initial: Charger = { car: 'drawing', session: false, limitA: undefined, refusesLimit: true };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 12 * WATTS_PER_AMP, 'set_step');
    enableBuiltInCurrent();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.cardAmps().length).toBeGreaterThan(0);
    expect(simulation.switchWrites()).toEqual([]);
    expect(simulation.state()).toBe('plugged_in');
  });

  it('sets the first limit on a freshly paired charger before it starts the session', async () => {
    const initial: Charger = { car: 'drawing', session: false, limitA: undefined };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 12 * WATTS_PER_AMP, 'set_step');
    enableBuiltInCurrent();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(simulation.state()).toBe('plugged_in_charging');
    const start = simulation.commands.findIndex((command) => command.kind === 'switch' && command.value);
    expect(start).toBeGreaterThan(0);
    expect(simulation.commands.slice(0, start).some((command) => command.kind === 'card')).toBe(true);
    expect(simulation.limitA()).toBeGreaterThanOrEqual(6);
    expect(simulation.limitA()).toBeLessThanOrEqual(12);
    // Once the charger holds a limit, PELS keeps setting it.
    const cardsAtStart = simulation.cardAmps().length;
    simulation.setBackground(1000 + 4 * WATTS_PER_AMP);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(simulation.cardAmps().length).toBeGreaterThan(cardsAtStart);
    expect(simulation.limitA()).toBeLessThanOrEqual(8);
  });

  it('reads a session a full car holds open as on, and does not start it again', async () => {
    const initial: Charger = { car: 'full', session: true, limitA: 16 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 30 * WATTS_PER_AMP, 'set_step');
    enableBuiltInCurrent();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.state()).toBe('plugged_in_paused');
    expect(simulation.switchWrites()).toEqual([]);
  });

  it('plans no current above the charger\'s maxCurrent setting', async () => {
    const initial: Charger = { car: 'drawing', session: true, limitA: 6, maxCurrent: 10 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 30 * WATTS_PER_AMP, 'set_step');
    enableBuiltInCurrent();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(2_400_000);
    expect(simulation.cardAmps().length).toBeGreaterThan(0);
    expect(Math.max(...simulation.cardAmps())).toBe(10);
    expect(simulation.limitA()).toBe(10);
  });

  it.each([
    { name: 'without a charging range', range: undefined },
    { name: 'under a charging range that starts lower', range: { minA: 6, maxA: 16 } },
  ])('lowers the current no further than the charger\'s minCurrent setting $name', async ({ range }) => {
    const initial: Charger = { car: 'drawing', session: true, limitA: 16, minCurrent: 9, maxCurrent: 32 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 17 * WATTS_PER_AMP, 'set_step');
    enableBuiltInCurrent();
    if (range) mockHomeyInstance.settings.set(EV_CHARGER_CURRENT_LIMITS, { [ID]: range });
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(60_000);
    simulation.setBackground(1000 + 10 * WATTS_PER_AMP);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(simulation.cardAmps().length).toBeGreaterThan(0);
    expect(Math.min(...simulation.cardAmps())).toBe(9);
    expect(simulation.limitA()).toBe(9);
  });

  it('starts a charger at its minCurrent setting, and only once there is room for it', async () => {
    const initial: Charger = { car: 'drawing', session: false, limitA: 16, minCurrent: 16, maxCurrent: 32 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 19 * WATTS_PER_AMP, 'set_step');
    enableBuiltInCurrent();
    simulation.setBackground(1000 + 10 * WATTS_PER_AMP);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(simulation.switchWrites()).not.toContain(true);
    simulation.setBackground(1000);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.state()).toBe('plugged_in_charging');
    expect(simulation.cardAmps().every((amps) => amps >= 16)).toBe(true);
  });

  it('sends no stop to a charger that is already stopped, and starts it once there is room', async () => {
    const initial: Charger = { car: 'drawing', session: false, limitA: 6, maxCurrent: 32 };
    const simulation = simulateBridge(await buildBridge(initial), initial);
    configureRuntime(1000 + 12 * WATTS_PER_AMP, 'set_step');
    enableBuiltInCurrent();
    simulation.setBackground(1000 + 9 * WATTS_PER_AMP);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(simulation.switchWrites()).toEqual([]);
    simulation.setBackground(1000);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.switchWrites()).toEqual([true]);
    expect(simulation.state()).toBe('plugged_in_charging');
  });
});
