import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES,
  MANAGED_DEVICES, OPERATING_MODE_SETTING, DEVICE_POWER_CONTROL_MODES,
  PER_DEVICE_EXTERNAL_OFF_HOLD_KEY_PREFIX, RESPECT_EXTERNAL_OFF_DEVICES,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';

const ID = 'alfen-ace';
const pathFor = (capability: string) => `manager/devices/device/${ID}/capability/${capability}`;
const CABLE_MAX_A = 16;
const PAUSE_CURRENT_A = 5;
const CHARGING_CURRENT_A = 6;

type Phases = 1 | 3;
type LoggedEvent = { event?: unknown };

/**
 * The Alfen Pro-line/ACE app 1.3.10 keeps the setpoint alive and pauses at 5 A
 * when load balancing leaves too little room. It resumes when room has been
 * stable for a minute. An explicit pause sets `charging_paused` first and
 * prevents automatic resume. A current write lifts either pause.
 */
function simulateProline(charger: MockDevice, phases: Phases, initialA: number) {
  for (const capability of ['evcharger_charging', 'max_current']) {
    charger.configureCapabilityBehavior(capability, { onApiWrite: { updateActual: false, updateApi: false } });
  }
  let backgroundW = 1000;
  let setpointA = initialA;
  let userMaxA = CABLE_MAX_A;
  let paused = false;
  let prePauseA: number | null = null;
  let roomA: number | undefined;
  let autoPausedAt: number | undefined;
  let resumeRoomAt: number | undefined;
  let beforeOff: (() => Promise<void>) | undefined;
  const resumes: number[] = [];
  const autoResumes: number[] = [];
  const chargingW = (): number => (setpointA >= CHARGING_CURRENT_A ? setpointA * phases * 230 : 0);
  const publish = (capability: string, value: unknown): void => {
    if (charger.getActualCapabilityValue(capability) === value) return;
    charger.setActualCapabilityValue(capability, value, { emitDeviceUpdate: false });
  };
  const publishCurrent = (): void => publish('max_current', setpointA);
  const poll = (): void => {
    publishCurrent();
    publish('charging_paused', paused);
    publish('measure_power', chargingW());
    if (paused) return;
    publish('evcharger_charging', chargingW() > 0);
    publish('evcharger_charging_state', chargingW() > 0 ? 'plugged_in_charging' : 'plugged_in');
  };
  const clearAutoPause = (): void => {
    autoPausedAt = undefined;
    resumeRoomAt = undefined;
  };
  const regulate = (): void => {
    if (paused || roomA === undefined) return;
    const now = Date.now();
    const minimumA = Math.min(userMaxA, 7);
    if (roomA < minimumA) {
      autoPausedAt ??= now;
      resumeRoomAt = undefined;
      setpointA = PAUSE_CURRENT_A;
      return;
    }
    if (autoPausedAt !== undefined) {
      const resumeA = Math.max(minimumA, Math.min(userMaxA, 8));
      if (roomA < resumeA) {
        resumeRoomAt = undefined;
        return;
      }
      resumeRoomAt ??= now;
      if (now - Math.max(autoPausedAt, resumeRoomAt) < 60_000) return;
      clearAutoPause();
      autoResumes.push(Math.min(userMaxA, roomA));
    }
    setpointA = Math.min(userMaxA, roomA);
  };
  const pauseManually = (): void => {
    if (paused) return;
    prePauseA = setpointA >= CHARGING_CURRENT_A ? setpointA : null;
    paused = true;
    clearAutoPause();
    publish('charging_paused', true);
    setpointA = PAUSE_CURRENT_A;
    publishCurrent();
    publish('evcharger_charging', false);
    publish('evcharger_charging_state', 'plugged_in_paused');
    publish('measure_power', chargingW());
  };
  const keepAlive = (): void => {
    regulate();
    poll();
  };
  setInterval(keepAlive, 30_000);
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const putSpy = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    const value: unknown = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (path === pathFor('max_current') && typeof value === 'number') {
      paused = false;
      prePauseA = null;
      clearAutoPause();
      publish('charging_paused', false);
      setpointA = value;
      userMaxA = value;
      publishCurrent();
    }
    if (path === pathFor('evcharger_charging') && value === false) {
      await beforeOff?.();
      pauseManually();
    }
    if (path === pathFor('evcharger_charging') && value === true && paused) {
      paused = false;
      publish('charging_paused', false);
      setpointA = prePauseA ?? userMaxA;
      regulate();
      resumes.push(setpointA);
      prePauseA = null;
      poll();
    }
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') return {
      items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + chargingW() } }],
    };
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });
  return {
    resumes,
    autoResumes,
    setpointA: () => setpointA,
    paused: () => paused,
    chargingW,
    currentWrites: () => putSpy.mock.calls.filter(([path]) => path === pathFor('max_current'))
      .map(([, body]) => (body as { value: number }).value),
    setBackground: (watts: number) => { backgroundW = watts; },
    setRoomA: (amps: number) => { roomA = amps; keepAlive(); },
    pauseManually,
    beforeOff: (hook: () => Promise<void>) => { beforeOff = hook; },
    offWrites: () => putSpy.mock.calls.filter(([path, body]) => (
      path === pathFor('evcharger_charging') && (body as { value: unknown }).value === false
    )).length,
    restart: () => {
      paused = false;
      prePauseA = null;
      clearAutoPause();
      poll();
      keepAlive();
    },
  };
}

async function buildProline(phases: Phases, currentA: number): Promise<MockDevice> {
  const device = new MockDevice(ID, 'Alfen Pro-line', [
    'evcharger_charging', 'measure_power', 'max_current', 'meter_power', 'charge_phases', 'actual_max_current',
    'safe_current', 'car_connected', 'charging_paused', 'evcharger_charging_state',
  ], 'evcharger');
  device.setDriverIdentity({
    ownerUri: 'homey:app:Alfen.ProlineSingle', driverId: 'homey:app:Alfen.ProlineSingle:alfen-ace',
  });
  device.setSettings({ grid_phases: String(phases), max_current_limit: CABLE_MAX_A, lb_enabled: false });
  device.setCapabilityMetadata('max_current', { min: 1, max: CABLE_MAX_A, step: 1, setable: true, units: 'A' });
  const charging = currentA >= 6;
  await device.setCapabilityValue('max_current', currentA);
  await device.setCapabilityValue('charge_phases', String(phases));
  await device.setCapabilityValue('car_connected', true);
  await device.setCapabilityValue('charging_paused', false);
  await device.setCapabilityValue('evcharger_charging', charging);
  await device.setCapabilityValue('evcharger_charging_state', charging ? 'plugged_in_charging' : 'plugged_in_paused');
  await device.setCapabilityValue('measure_power', charging ? currentA * phases * 230 : 0);
  setMockDrivers({ chargers: new MockDriver('chargers', [device]) });
  return device;
}

function configureRuntime(limitW: number): void {
  mockHomeyInstance.settings.set(DEVICE_POWER_CONTROL_MODES, { [ID]: 'automatic' });
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, limitW / 1000);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [ID]: true });
  mockHomeyInstance.settings.set(MANAGED_DEVICES, { [ID]: true });
  mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'turn_off' } });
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

async function readCharger() {
  const response = await api.ui_devices({ homey: mockHomeyInstance as never });
  const device = response.devices.find((candidate) => candidate.id === ID);
  if (!device) throw new Error('Alfen Pro-line missing from /ui_devices');
  return device;
}

describe.each([1, 3] as const)('Alfen Pro-line (Alfen.ProlineSingle) on %i phase(s) at the SDK boundary', (phases) => {
  const wattsPerAmp = phases * 230;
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
    vi.useRealTimers();
  });

  it('offers whole-amp levels from 6 A to the cable limit in the charger\'s phase watts', async () => {
    const charger = await buildProline(phases, 16);
    simulateProline(charger, phases, 16);
    configureRuntime(1000 + 16 * wattsPerAmp);
    await createApp().onInit();
    const device = await readCharger();
    expect(device.automaticPowerControl?.mode).toBe('automatic');
    expect(device.steppedLoadProfile?.steps.map((step) => step.planningPowerW)).toEqual([
      0, ...Array.from({ length: CABLE_MAX_A - 5 }, (_, index) => (index + 6) * wattsPerAmp),
    ]);
  });

  it('reduces a running session to what fits in whole amps, and holds it through the keep-alive', async () => {
    const charger = await buildProline(phases, 16);
    const simulation = simulateProline(charger, phases, 16);
    configureRuntime(1000 + 10.5 * wattsPerAmp);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(185_000);
    expect(simulation.currentWrites().length).toBeGreaterThan(0);
    for (const amps of simulation.currentWrites()) {
      expect(Number.isInteger(amps)).toBe(true);
      expect(amps).toBeGreaterThanOrEqual(6);
    }
    expect(simulation.setpointA()).toBeGreaterThanOrEqual(6);
    expect(simulation.setpointA()).toBeLessThanOrEqual(10);
  });

  it('pauses under pressure, then resumes at a safe current instead of the pre-pause 16 A', async () => {
    const charger = await buildProline(phases, 16);
    const simulation = simulateProline(charger, phases, 16);
    configureRuntime(1000 + 10.5 * wattsPerAmp);
    simulation.setBackground(1000 + 12 * wattsPerAmp);
    const app = createApp();
    const loggedEvents: LoggedEvent[] = [];
    app.log = recordingLog(loggedEvents, app.log.bind(app));
    await app.onInit();
    await vi.advanceTimersByTimeAsync(95_000);
    expect(simulation.paused()).toBe(true);
    expect(simulation.chargingW()).toBe(0);
    simulation.setBackground(1000);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(simulation.paused()).toBe(false);
    expect(simulation.chargingW()).toBeGreaterThan(0);
    expect(simulation.setpointA()).toBeLessThanOrEqual(10);
    expect(simulation.resumes).toEqual([]);
    const events = loggedEvents.map(({ event }) => event);
    expect(events).toContain('binary_command_succeeded');
    expect(events).not.toContain('binary_command_reachability_backoff_armed');
  });

  it('keeps a paused charger paused when the house cannot afford 6 A', async () => {
    const charger = await buildProline(phases, 16);
    const simulation = simulateProline(charger, phases, 16);
    configureRuntime(1000 + 5 * wattsPerAmp);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(400_000);
    expect(simulation.paused()).toBe(true);
    expect(simulation.chargingW()).toBe(0);
    expect(simulation.resumes).toEqual([]);
  });

  it('keeps an internal pause out of the external-off hold and still respects a user pause', async () => {
    const charger = await buildProline(phases, CABLE_MAX_A);
    const simulation = simulateProline(charger, phases, CABLE_MAX_A);
    const limitW = 1000 + CABLE_MAX_A * wattsPerAmp;
    configureRuntime(limitW);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, true);
    mockHomeyInstance.settings.set(RESPECT_EXTERNAL_OFF_DEVICES, { [ID]: true });
    const holdKey = `${PER_DEVICE_EXTERNAL_OFF_HOLD_KEY_PREFIX}${ID}`;
    await createApp().onInit();

    simulation.setRoomA(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(simulation.setpointA()).toBe(PAUSE_CURRENT_A);
    expect((await readCharger()).binaryControlObservation?.observedValue).toBe(true);
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(holdKey);

    await mockHomeyInstance.api.put(pathFor('evcharger_charging'), { value: true });
    expect(simulation.setpointA()).toBe(PAUSE_CURRENT_A);
    expect(simulation.resumes).toEqual([]);

    simulation.setRoomA(CABLE_MAX_A);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(simulation.autoResumes).toEqual([CABLE_MAX_A]);
    expect(simulation.currentWrites()).toEqual([]);
    simulation.pauseManually();
    await vi.advanceTimersByTimeAsync(1000);
    expect((await readCharger()).binaryControl).toEqual({ on: false });
    expect(mockHomeyInstance.settings.getKeys()).toContain(holdKey);
  });

  it('paces another restore when load balancing pauses again after a 6 A write', async () => {
    const charger = await buildProline(phases, CABLE_MAX_A);
    const simulation = simulateProline(charger, phases, CABLE_MAX_A);
    configureRuntime(1000 + CABLE_MAX_A * wattsPerAmp);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(95_000);
    simulation.setRoomA(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(simulation.setpointA()).toBe(PAUSE_CURRENT_A);
    expect(simulation.currentWrites()).toEqual([CHARGING_CURRENT_A]);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(simulation.currentWrites()).toEqual([CHARGING_CURRENT_A]);
    simulation.setRoomA(CABLE_MAX_A);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(simulation.autoResumes).toEqual([CHARGING_CURRENT_A]);
  });

  it('waits for an explicit pause and reasserts it if the app restarts under pressure', async () => {
    const charger = await buildProline(phases, CABLE_MAX_A);
    const simulation = simulateProline(charger, phases, CABLE_MAX_A);
    const limitW = 1000 + CABLE_MAX_A * wattsPerAmp;
    configureRuntime(limitW);
    const app = createApp();
    const loggedEvents: LoggedEvent[] = [];
    app.log = recordingLog(loggedEvents, app.log.bind(app));
    let allowOff!: () => void;
    const waitForOff = new Promise<void>((resolve) => { allowOff = resolve; });
    simulation.beforeOff(async () => {
      if (simulation.offWrites() !== 1) return;
      simulation.setRoomA(1);
      await waitForOff;
    });
    const succeeded = () => loggedEvents.filter(({ event }) => event === 'binary_command_succeeded').length;
    await app.onInit();
    await vi.advanceTimersByTimeAsync(95_000);
    simulation.setBackground(limitW);
    try {
      // The meter poll that leads to the pause is a fake timer, so step the fake
      // clock until PELS sends the pause. The charger holds that write open.
      for (let step = 0; step < 1_200 && simulation.offWrites() !== 1; step += 1) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(simulation.offWrites()).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(simulation.setpointA()).toBe(PAUSE_CURRENT_A);
      expect((await readCharger()).binaryControlObservation?.observedValue).toBe(true);
      expect(succeeded()).toBe(0);
    } finally {
      allowOff();
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(simulation.paused()).toBe(true);
    expect(succeeded()).toBe(1);

    simulation.setRoomA(CABLE_MAX_A);
    simulation.restart();
    expect(simulation.chargingW()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(simulation.offWrites()).toBe(2);
    expect(simulation.paused()).toBe(true);
    expect(simulation.chargingW()).toBe(0);
  });
});
