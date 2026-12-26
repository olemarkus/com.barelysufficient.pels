import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DEVICE_TARGET_POWER_CONFIGS,
  MANAGED_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainUntil } from '../utils/asyncDrain';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';
import { stubHttpRequest } from '../helpers/httpRequestStub';

const ID = 'wallbox';
const pathFor = (capability: string) => `manager/devices/device/${ID}/capability/${capability}`;
const CHANGE_AMPERE_CARD = 'homey:app:nl.xseth.wallbox:change_ampere';
const MAX_AVAILABLE_A = 32;

type LoggedEvent = {
  event?: unknown; reportedStepId?: unknown; planningPowerW?: number; rebuildId?: string; softLimitKw?: number;
};
type Car = 'drawing' | 'full';

/**
 * The community Wallbox app (`nl.xseth.wallbox` 1.2.0), as the app behaves:
 * - `evcharger_charging` pauses or resumes the session; the app card
 *   `change_ampere` sets the charger's maximum charging current (1 A to
 *   `max_available_current`).
 * - Its poll (soon after either command, otherwise every couple of minutes) publishes `status`
 *   (`Charging`, `Waiting` for a car that takes nothing, `Paused`),
 *   `evcharger_charging` as status == Charging, and the configured maximum
 *   current on `measure_current`.
 */
function simulateWallbox(charger: MockDevice, initialA: number, initialCar: Car) {
  let car = initialCar;
  let backgroundW = 1000;
  let maxA = initialA;
  let paused = false;
  const ampereActions: number[] = [];
  const status = (): string => {
    if (paused) return 'Paused';
    return car === 'drawing' ? 'Charging' : 'Waiting';
  };
  const chargingW = (): number => (status() === 'Charging' ? maxA * 230 : 0);
  const poll = (): void => {
    charger.setActualCapabilityValue('status', status());
    charger.setActualCapabilityValue('evcharger_charging', status() === 'Charging');
    charger.setActualCapabilityValue('evcharger_charging_state',
      status() === 'Charging' ? 'plugged_in_charging' : 'plugged_in');
    charger.setActualCapabilityValue('measure_current', maxA);
    charger.setActualCapabilityValue('measure_power', chargingW());
  };
  setInterval(poll, 123_000);
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const put = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    const value: unknown = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (path === pathFor('evcharger_charging') && typeof value === 'boolean') {
      paused = !value;
      setTimeout(poll, 10_000);
    }
  });
  const responseHeaders: Record<string, string> = { 'content-type': 'application/json', 'x-homey-id': 'mock-homey-id' };
  const response = (body: unknown) => ({
    ok: true, status: 200,
    headers: { get: (name: string) => responseHeaders[name.toLowerCase()] ?? null },
    json: async () => body,
  });
  const fetch = vi.fn(async (url: unknown, options?: { method?: string; body?: string }) => {
    if (options?.method === 'POST' && String(url).includes(encodeURIComponent(CHANGE_AMPERE_CARD))) {
      const { args } = JSON.parse(options.body ?? '{}') as { args: { ampere: number; device: { id: string } } };
      if (args.device.id !== ID || args.ampere < 1 || args.ampere > MAX_AVAILABLE_A) throw new Error('bad action');
      ampereActions.push(args.ampere);
      maxA = args.ampere;
      setTimeout(poll, 10_000);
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
    if (path === 'manager/flow/flowcardaction') return [{ id: CHANGE_AMPERE_CARD }];
    return originalGet(path);
  });
  return {
    ampereActions,
    maxA: () => maxA,
    paused: () => paused,
    chargingW,
    switchWrites: () => put.mock.calls.filter(([path]) => path === pathFor('evcharger_charging'))
      .map(([, body]) => (body as { value: boolean }).value),
    setBackground: (watts: number) => { backgroundW = watts; },
    setCar: (next: Car) => { car = next; },
  };
}

async function buildWallbox(currentA: number, car: Car): Promise<MockDevice> {
  const device = new MockDevice(ID, 'Wallbox Pulsar', [
    'locked', 'evcharger_charging_state', 'evcharger_charging', 'meter_power', 'measure_current', 'measure_power', 'status',
  ], 'evcharger');
  device.setDriverIdentity({ ownerUri: 'homey:app:nl.xseth.wallbox', driverId: 'homey:app:nl.xseth.wallbox:wallbox' });
  const charging = car === 'drawing';
  await device.setCapabilityValue('locked', false);
  await device.setCapabilityValue('status', charging ? 'Charging' : 'Waiting');
  await device.setCapabilityValue('evcharger_charging', charging);
  await device.setCapabilityValue('evcharger_charging_state', charging ? 'plugged_in_charging' : 'plugged_in');
  await device.setCapabilityValue('measure_current', currentA);
  await device.setCapabilityValue('measure_power', charging ? currentA * 230 : 0);
  setMockDrivers({ chargers: new MockDriver('chargers', [device]) });
  return device;
}

function configureRuntime(limitW: number): void {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, limitW / 1000);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [ID]: true });
  mockHomeyInstance.settings.set(MANAGED_DEVICES, { [ID]: true });
}

function recordingLog(events: LoggedEvent[], log: (...args: unknown[]) => void): (...args: unknown[]) => void {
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

/** Wallbox 2.x keeps a watt target and polls the applied current independently. */
function simulateWallboxTargetPower(charger: MockDevice, initialA: number, phases: 1 | 3) {
  let maxA = initialA;
  let paused = true;
  let car: Car = 'drawing';
  let loginRejected = false;
  let targetW: number | null = null;
  const startCurrents: number[] = [];
  const appliedCurrents: number[] = [];
  const status = (): string => {
    if (paused) return 'Paused';
    return car === 'drawing' ? 'Charging' : 'Waiting';
  };
  const chargingW = (): number => (status() === 'Charging' ? maxA * 230 * phases : 0);
  const poll = (): void => {
    if (loginRejected) {
      charger.setAvailable(false);
      return;
    }
    charger.setAvailable(true);
    charger.setActualCapabilityValue('status', status());
    charger.setActualCapabilityValue('evcharger_charging', status() === 'Charging');
    const connectedState = status() === 'Charging' ? 'plugged_in_charging' : 'plugged_in';
    const state = paused ? 'plugged_in_paused' : connectedState;
    charger.setActualCapabilityValue('evcharger_charging_state', state);
    charger.setActualCapabilityValue('measure_current', maxA);
    charger.setActualCapabilityValue('measure_power', chargingW());
  };
  const startApp = (firstPoll: 'success' | 'failed' | 'login_rejected'): void => {
    loginRejected = firstPoll === 'login_rejected';
    if (firstPoll === 'success') poll();
    else charger.setAvailable(false);
    setTargetRange(charger, firstPoll === 'success' ? MAX_AVAILABLE_A * 230 : 22_000);
  };
  const applyCurrent = (watts: number): number => {
    const amps = Math.round(watts / 230);
    if (amps < 1 || amps > MAX_AVAILABLE_A) throw new Error('Charging current outside range');
    maxA = amps;
    appliedCurrents.push(amps);
    return amps;
  };
  startApp('success');
  setInterval(poll, 123_000);
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const put = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    const value: unknown = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (path === pathFor('target_power') && typeof value === 'number') {
      if (charger.getActualCapabilityValue('status') === 'Charging') {
        if (value === 0) paused = true;
        else applyCurrent(value);
      }
      targetW = value;
      setTimeout(poll, 10_000);
    }
    if (path === pathFor('evcharger_charging') && typeof value === 'boolean') {
      paused = !value;
      setTimeout(poll, 10_000);
      if (value) startCurrents.push(applyCurrent(targetW ?? 0));
    }
    await originalPut(path, body);
  });
  stubHttpRequest(vi.fn(async () => { throw new Error('no change_ampere on 2.x'); }));
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') return {
      items: [{ type: 'cumulative', id: 'meter-main', values: { W: 1400 + chargingW() } }],
    };
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });
  return {
    startCurrents,
    appliedCurrents,
    startApp,
    poll,
    setWaiting: () => {
      paused = false;
      car = 'full';
      poll();
    },
    startDrawing: () => {
      car = 'drawing';
      charger.setActualCapabilityValue('status', status(), { emitDeviceUpdate: false });
      charger.setActualCapabilityValue('measure_power', chargingW(), { emitDeviceUpdate: false });
    },
    changeCurrent: (amps: number) => {
      maxA = amps;
      poll();
    },
    maxA: () => maxA,
    paused: () => paused,
    targetWrites: () => put.mock.calls.filter(([path]) => path === pathFor('target_power'))
      .map(([, body]) => (body as { value: number }).value),
    switchWrites: () => put.mock.calls.filter(([path]) => path === pathFor('evcharger_charging'))
      .map(([, body]) => (body as { value: boolean }).value),
  };
}

function setTargetRange(device: MockDevice, maximumW: number): void {
  device.setCapabilityMetadata('target_power', {
    units: 'W', min: 0, max: maximumW, step: 230, excludeMin: 0, excludeMax: 1380, setable: true,
  });
}

async function buildPausedWallboxTargetPower(currentA: number, homeyClass = 'evcharger'): Promise<MockDevice> {
  const device = new MockDevice(ID, 'Wallbox Pulsar', [
    'locked', 'evcharger_charging_state', 'evcharger_charging', 'meter_power.charged', 'measure_current',
    'measure_power', 'target_power', 'target_power_mode', 'status', 'onoff',
  ], homeyClass);
  device.setDriverIdentity({ ownerUri: 'homey:app:nl.xseth.wallbox', driverId: 'homey:app:nl.xseth.wallbox:wallbox' });
  setTargetRange(device, 22_000);
  device.setCapabilityMetadata('target_power_mode', { setable: true, values: [{ id: 'homey' }, { id: 'device' }] });
  device.setCapabilityMetadata('onoff', { setable: true });
  await device.setCapabilityValue('locked', false);
  await device.setCapabilityValue('status', 'Paused');
  await device.setCapabilityValue('evcharger_charging', false);
  await device.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
  await device.setCapabilityValue('measure_current', currentA);
  await device.setCapabilityValue('measure_power', 0);
  await device.setCapabilityValue('target_power', null);
  await device.setCapabilityValue('target_power_mode', null);
  await device.setCapabilityValue('onoff', null);
  setMockDrivers({ chargers: new MockDriver('chargers', [device]) });
  return device;
}

describe('Wallbox (nl.xseth.wallbox) at the SDK boundary', () => {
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

  it('pauses under pressure, and confirms a resume for a full car that only waits', async () => {
    const charger = await buildWallbox(16, 'drawing');
    const simulation = simulateWallbox(charger, 16, 'drawing');
    configureRuntime(1000 + 17 * 230);
    mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'turn_off' } });
    simulation.setBackground(1000 + 18 * 230);
    const app = createApp();
    const loggedEvents: LoggedEvent[] = [];
    app.log = recordingLog(loggedEvents, app.log.bind(app));
    await app.onInit();
    await vi.advanceTimersByTimeAsync(95_000);
    expect(simulation.paused()).toBe(true);
    // The car finishes while paused: a resume finds it waiting, drawing nothing.
    simulation.setCar('full');
    simulation.setBackground(1000);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.paused()).toBe(false);
    expect(simulation.switchWrites().filter((value) => value)).toEqual([true]);
    const events = loggedEvents.map(({ event }) => event);
    expect(events).toContain('binary_command_succeeded');
    expect(events).not.toContain('binary_command_reachability_backoff_armed');
  });

  it('lowers the current through the app\'s change_ampere card and reads it back from the next poll', async () => {
    const charger = await buildWallbox(32, 'drawing');
    const simulation = simulateWallbox(charger, 32, 'drawing');
    configureRuntime(1000 + 20.5 * 230);
    mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'set_step' } });
    mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, { [ID]: { enabled: true, preset: 'ev_charger_1_phase' } });
    mockHomeyInstance.settings.set('charging_current_control', { [ID]: { method: 'built_in', confirmation: 'none' } });
    mockHomeyInstance.settings.set('_homey_flow_api_key', 'test-key');
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(125_000);
    await drainUntil(() => simulation.ampereActions.length > 0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(simulation.ampereActions.length).toBeGreaterThan(0);
    for (const amps of simulation.ampereActions) {
      expect(Number.isInteger(amps)).toBe(true);
      expect(amps).toBeGreaterThanOrEqual(6);
      expect(amps).toBeLessThanOrEqual(32);
    }
    expect(simulation.maxA()).toBeLessThanOrEqual(20);
    expect(simulation.maxA()).toBeGreaterThanOrEqual(6);
    expect(simulation.paused()).toBe(false);
  });
  it.each([
    { name: 'without an API key', key: false },
    { name: 'with a saved built-in setup and API key from 1.2.0', key: true },
  ])('2.x: resumes a paused charger whose target_power has no value, current first ($name)', async ({ key }) => {
    const charger = await buildPausedWallboxTargetPower(16);
    const simulation = simulateWallboxTargetPower(charger, 16, 3);
    configureRuntime(10_000);
    mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, { [ID]: { enabled: true, preset: 'ev_charger_3_phase' } });
    if (key) {
      mockHomeyInstance.settings.set('charging_current_control', { [ID]: { method: 'built_in', confirmation: 'none' } });
      mockHomeyInstance.settings.set('_homey_flow_api_key', 'test-key');
    }
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.switchWrites().filter((value) => value)).toEqual([true]);
    expect(simulation.paused()).toBe(false);
    // The app reads its target as amps times 230 W, so a 3-phase step is sent in those units.
    const writes = simulation.targetWrites();
    expect(writes.length).toBeGreaterThan(0);
    for (const watts of writes) {
      expect(watts % 230).toBe(0);
      expect(watts / 230).toBeGreaterThanOrEqual(6);
      expect(watts / 230).toBeLessThanOrEqual(32);
    }
    // Started at the current PELS chose, never at the app's 0 A default.
    expect(simulation.startCurrents).toHaveLength(1);
    expect(simulation.startCurrents[0]).toBeGreaterThanOrEqual(6);
    expect(simulation.startCurrents[0]! * 230 * 3).toBeLessThanOrEqual(10_000 - 1400);
  });
  it('2.x: starts a paused charger that Homey lists as a socket', async () => {
    // The app filed its chargers as sockets before 0.3.0, and a charger added then keeps that class.
    const charger = await buildPausedWallboxTargetPower(16, 'socket');
    const simulation = simulateWallboxTargetPower(charger, 16, 3);
    configureRuntime(10_000);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.switchWrites().filter((value) => value)).toEqual([true]);
    expect(simulation.paused()).toBe(false);
    expect(simulation.startCurrents).toHaveLength(1);
    expect(simulation.startCurrents[0]).toBeGreaterThanOrEqual(6);
    expect(simulation.startCurrents[0]! * 230 * 3).toBeLessThanOrEqual(10_000 - 1400);
  });

  it('2.x without a phase preset: plans each amp as three-phase watts', async () => {
    const charger = await buildPausedWallboxTargetPower(16);
    const simulation = simulateWallboxTargetPower(charger, 16, 3);
    configureRuntime(10_000);
    mockHomeyInstance.settings.set('debug_logging_topics', ['plan']);
    const app = createApp();
    const events: LoggedEvent[] = [];
    app.log = recordingLog(events, app.log.bind(app));
    await app.onInit();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(simulation.switchWrites().filter((value) => value)).toEqual([true]);
    expect(simulation.paused()).toBe(false);
    for (const watts of simulation.targetWrites()) {
      expect(watts % 230).toBe(0);
      expect(watts / 230).toBeGreaterThanOrEqual(6);
    }
    // Safe pace changes over the hour. Confirm each command budgets the
    // charger's full three-phase draw at the current it sends in app units.
    expect(simulation.appliedCurrents.length).toBeGreaterThan(0);
    const commands = events.filter(({ event }) => event === 'stepped_load_command_requested');
    expect(commands.map(({ planningPowerW }) => planningPowerW))
      .toEqual(simulation.targetWrites().map((watts) => watts * 3));
    const paceByRebuild = new Map(events.filter(({ event }) => event === 'plan_debug_summary')
      .map(({ rebuildId, softLimitKw }) => [rebuildId, softLimitKw]));
    for (const [index, command] of commands.entries()) {
      // The initial preparation uses the conservative base limit.
      const limitKw = index === 0 ? 10 : paceByRebuild.get(command.rebuildId);
      expect((command.planningPowerW ?? Infinity) + 1400).toBeLessThanOrEqual((limitKw ?? 0) * 1000);
    }
    expect(simulation.targetWrites().length).toBeLessThan(10);
  });

  it('2.x with a 1-phase preset on a 1-phase charger: plans 230 W per amp and writes amps times 230 W', async () => {
    const charger = await buildPausedWallboxTargetPower(16);
    const simulation = simulateWallboxTargetPower(charger, 16, 1);
    configureRuntime(10_000);
    mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, { [ID]: { enabled: true, preset: 'ev_charger_1_phase' } });
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(simulation.switchWrites().filter((value) => value)).toEqual([true]);
    expect(simulation.paused()).toBe(false);
    for (const watts of simulation.targetWrites()) {
      expect(watts % 230).toBe(0);
      expect(watts / 230).toBeGreaterThanOrEqual(6);
      expect(watts / 230).toBeLessThanOrEqual(32);
    }
    for (const amps of simulation.appliedCurrents) expect(amps * 230).toBeLessThanOrEqual(10_000 - 1400);
    // One-phase watts: the headroom fits more than a three-phase reading would allow.
    expect(Math.max(...simulation.appliedCurrents)).toBeGreaterThan(12);
  });

  it('2.x: reapplies a target prepared in Waiting when Charging starts without a target report', async () => {
    const charger = await buildPausedWallboxTargetPower(32);
    const simulation = simulateWallboxTargetPower(charger, 32, 3);
    simulation.setWaiting();
    configureRuntime(10_000);
    mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'set_step' } });
    const app = createApp();
    const events: LoggedEvent[] = [];
    app.log = recordingLog(events, app.log.bind(app));
    await app.onInit();
    await vi.advanceTimersByTimeAsync(180_000);

    const writesWhileWaiting = simulation.targetWrites().length;
    expect(writesWhileWaiting).toBeGreaterThan(0);
    expect(simulation.appliedCurrents).toEqual([]);
    const eventsWhileWaiting = events.length;
    simulation.startDrawing();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.slice(eventsWhileWaiting)).toContainEqual(expect.objectContaining({
      event: 'native_stepped_load_report_changed', reportedStepId: '22080w',
    }));
    await vi.advanceTimersByTimeAsync(180_000);

    expect(simulation.targetWrites().length).toBeGreaterThan(writesWhileWaiting);
    expect(simulation.maxA()).toBeLessThan(32);
    expect(simulation.switchWrites()).toEqual([]);
  });

  it('2.x: corrects an outside current increase and waits for the next poll to confirm the write', async () => {
    const charger = await buildPausedWallboxTargetPower(16);
    const simulation = simulateWallboxTargetPower(charger, 16, 3);
    configureRuntime(10_000);
    mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'set_step' } });
    mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, { [ID]: { enabled: true, preset: 'ev_charger_3_phase' } });
    const app = createApp();
    const events: LoggedEvent[] = [];
    app.log = recordingLog(events, app.log.bind(app));
    await app.onInit();
    await vi.advanceTimersByTimeAsync(900_000);

    const writesBeforeChange = simulation.targetWrites().length;
    const eventsBeforeChange = events.length;
    simulation.changeCurrent(32);
    for (let i = 0; i < 180 && simulation.targetWrites().length === writesBeforeChange; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(events.slice(eventsBeforeChange)).toContainEqual(expect.objectContaining({
      event: 'native_stepped_load_report_changed', reportedStepId: '32a',
    }));
    expect(simulation.targetWrites()).toHaveLength(writesBeforeChange + 1);
    expect(charger.getActualCapabilityValue('measure_current')).toBe(32);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(simulation.targetWrites()).toHaveLength(writesBeforeChange + 1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(charger.getActualCapabilityValue('measure_current')).toBe(simulation.maxA());
    expect(simulation.maxA()).toBeLessThan(32);
  });

  it('2.x SDK model: resumes before rejecting 0 A when there is no saved target', async () => {
    const charger = await buildPausedWallboxTargetPower(16);
    const simulation = simulateWallboxTargetPower(charger, 16, 3);

    await expect(mockHomeyInstance.api.put(pathFor('evcharger_charging'), { value: true }))
      .rejects.toThrow('Charging current outside range');
    expect(simulation.paused()).toBe(false);
    expect(simulation.maxA()).toBe(16);
  });

  it('2.x SDK model: keeps the default range after a failed first poll until the app restarts', async () => {
    const charger = await buildPausedWallboxTargetPower(16);
    const simulation = simulateWallboxTargetPower(charger, 16, 3);
    simulation.startApp('failed');
    const readMaximum = () => (
      charger.toHomeyApiDevice().capabilitiesObj as Record<string, { max?: number }>
    ).target_power?.max;
    expect(readMaximum()).toBe(22_000);
    simulation.poll();
    expect(readMaximum()).toBe(22_000);
    simulation.startApp('success');
    expect(readMaximum()).toBe(MAX_AVAILABLE_A * 230);
  });

  it('2.x: a rejected login keeps the charger unavailable until the app restarts', async () => {
    const charger = await buildPausedWallboxTargetPower(16);
    const simulation = simulateWallboxTargetPower(charger, 16, 3);
    simulation.startApp('login_rejected');
    configureRuntime(10_000);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(simulation.switchWrites()).toEqual([]);
    expect(simulation.targetWrites()).toEqual([]);

    simulation.startApp('success');
    await vi.advanceTimersByTimeAsync(900_000);
    expect(simulation.switchWrites().filter(Boolean)).toEqual([true]);
  });
});
