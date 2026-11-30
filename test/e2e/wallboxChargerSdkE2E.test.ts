import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DEVICE_TARGET_POWER_CONFIGS,
  MANAGED_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainUntil } from '../utils/asyncDrain';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';

const ID = 'wallbox';
const pathFor = (capability: string) => `manager/devices/device/${ID}/capability/${capability}`;
const CHANGE_AMPERE_CARD = 'homey:app:nl.xseth.wallbox:change_ampere';
const MAX_AVAILABLE_A = 32;

type LoggedEvent = { event?: unknown };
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
  vi.stubGlobal('fetch', fetch);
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

/**
 * The Wallbox app from 2.0.0 also declares `onoff`, `target_power` and
 * `target_power_mode` on every charger, with no value until written.
 * - `target_power` is the charging current times 230 W, whatever the charger's
 *   phases, declared 0 W to `max_available_current` × 230 W in 230 W steps,
 *   with 1380 W (6 A) excluded below.
 * - A `target_power` written while paused is kept and applied at the next
 *   start. A start (`evcharger_charging` true) applies the kept value, or 0 A
 *   with none, then resumes; one written while charging sets the current.
 * - `onoff` keeps no value and is not used.
 */
function simulateWallboxTargetPower(charger: MockDevice, initialA: number, phases: 1 | 3) {
  let maxA = initialA;
  let paused = true;
  let targetW: number | null = null;
  const startCurrents: number[] = [];
  const appliedCurrents: number[] = [];
  const status = (): string => (paused ? 'Paused' : 'Charging');
  const chargingW = (): number => (paused ? 0 : maxA * 230 * phases);
  const poll = (): void => {
    charger.setActualCapabilityValue('status', status());
    charger.setActualCapabilityValue('evcharger_charging', !paused);
    charger.setActualCapabilityValue('evcharger_charging_state', paused ? 'plugged_in_paused' : 'plugged_in_charging');
    charger.setActualCapabilityValue('measure_current', maxA);
    charger.setActualCapabilityValue('measure_power', chargingW());
  };
  setInterval(poll, 123_000);
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const put = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    const value: unknown = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (path === pathFor('target_power') && typeof value === 'number') {
      targetW = value;
      if (!paused) {
        maxA = Math.round(value / 230);
        appliedCurrents.push(maxA);
      }
      setTimeout(poll, 10_000);
    }
    if (path === pathFor('evcharger_charging') && typeof value === 'boolean') {
      if (value) {
        maxA = Math.round((targetW ?? 0) / 230);
        startCurrents.push(maxA);
        appliedCurrents.push(maxA);
      }
      paused = !value;
      setTimeout(poll, 10_000);
    }
  });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no change_ampere on 2.x'); }));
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
    paused: () => paused,
    targetWrites: () => put.mock.calls.filter(([path]) => path === pathFor('target_power'))
      .map(([, body]) => (body as { value: number }).value),
    switchWrites: () => put.mock.calls.filter(([path]) => path === pathFor('evcharger_charging'))
      .map(([, body]) => (body as { value: boolean }).value),
  };
}

async function buildPausedWallboxTargetPower(maxAvailableA: number, currentA: number): Promise<MockDevice> {
  const device = new MockDevice(ID, 'Wallbox Pulsar', [
    'locked', 'evcharger_charging_state', 'evcharger_charging', 'meter_power.charged', 'measure_current',
    'measure_power', 'target_power', 'target_power_mode', 'status', 'onoff',
  ], 'evcharger');
  device.setDriverIdentity({ ownerUri: 'homey:app:nl.xseth.wallbox', driverId: 'homey:app:nl.xseth.wallbox:wallbox' });
  device.setCapabilityMetadata('target_power', {
    units: 'W', min: 0, max: maxAvailableA * 230, step: 230, excludeMin: 0, excludeMax: 1380, setable: true,
  });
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
    const charger = await buildPausedWallboxTargetPower(32, 16);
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
  it('2.x without a phase preset: plans each amp as three-phase watts, so a 3-phase charger stays within the limit', async () => {
    const charger = await buildPausedWallboxTargetPower(32, 16);
    const simulation = simulateWallboxTargetPower(charger, 16, 3);
    configureRuntime(10_000);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(simulation.switchWrites().filter((value) => value)).toEqual([true]);
    expect(simulation.paused()).toBe(false);
    for (const watts of simulation.targetWrites()) {
      expect(watts % 230).toBe(0);
      expect(watts / 230).toBeGreaterThanOrEqual(6);
    }
    // 10 kW less 1.4 kW of house load leaves 8.6 kW: 12 A on three phases. Read as
    // one-phase watts, the app's range would let PELS pick up to 32 A (22 kW).
    expect(simulation.appliedCurrents.length).toBeGreaterThan(0);
    // Each write reads back on its own rung, so the current is not resent in a loop.
    expect(simulation.targetWrites().length).toBeLessThan(10);
    for (const amps of simulation.appliedCurrents) {
      expect(amps).toBeGreaterThanOrEqual(6);
      expect(amps * 230 * 3).toBeLessThanOrEqual(10_000 - 1400);
    }
  });

  it('2.x with a 1-phase preset on a 1-phase charger: plans 230 W per amp and writes amps times 230 W', async () => {
    const charger = await buildPausedWallboxTargetPower(32, 16);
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
});
