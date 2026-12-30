import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { groupModePriorityDeviceIds } from '../../packages/shared-domain/src/modePriorities';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CAPACITY_PRIORITIES, CONTROLLABLE_DEVICES,
  DEVICE_START_POLICIES, EV_CAR_OFFER_LIMITS, EV_CHARGER_CURRENT_LIMITS, MANAGED_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { connectLiveFeed, emitDeviceUpdate, settleLiveFeed } from '../helpers/liveFeedSocketHarness';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const MASTER = 'charger-b';
const MEMBER = 'charger-a';
const AMPS = 20;

const CIRCUIT = 'target_circuit_current';
const CHARGER = 'target_charger_current';
const PHASES = ['measure_current.l1', 'measure_current.l2', 'measure_current.l3'];
const homey = () => mockHomeyInstance as never;

const gridWattsPerAmp = { TN_3_PHASE: 690, IT_1_PHASE: 230, IT_3_PHASE: Math.sqrt(3) * 230 };
type Grid = keyof typeof gridWattsPerAmp;

async function charger(id: string, master: boolean, grid: Grid, phaseDrawA?: number): Promise<MockDevice> {
  const device = new MockDevice(id, id, [CIRCUIT, CHARGER, 'measure_power',
    'charger_status', 'evcharger_charging', 'evcharger_charging_state',
    ...(phaseDrawA === undefined ? [] : PHASES)], 'evcharger');
  device.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  device.setSettings({ siteId: 'site-a', circuitId: 'circuit-a', nodeType: master ? 'Master' : 'Extender',
    detectedPowerGridType: grid, circuitFuse: '20', maxChargerCurrent: '32' });
  for (const id of [CIRCUIT, CHARGER]) {
    device.setCapabilityMetadata(id, { min: 0, max: 40, step: 1, setable: true, units: 'A' });
  }
  await device.setCapabilityValue(CIRCUIT, AMPS);
  await device.setCapabilityValue(CHARGER, master ? 0 : 32);
  await device.setCapabilityValue('measure_power', master ? 0 : AMPS * gridWattsPerAmp[grid]);
  await device.setCapabilityValue('charger_status', master ? 'Paused' : 'Charging');
  await device.setCapabilityValue('evcharger_charging', !master);
  await device.setCapabilityValue('evcharger_charging_state', master ? 'plugged_in_paused' : 'plugged_in_charging');
  if (phaseDrawA !== undefined) {
    for (const phase of PHASES) await device.setCapabilityValue(phase, phaseDrawA);
    await device.setCapabilityValue(CHARGER, 32);
    await device.setCapabilityValue('measure_power', phaseDrawA * gridWattsPerAmp[grid]);
    await device.setCapabilityValue('charger_status', 'Charging');
    await device.setCapabilityValue('evcharger_charging', true);
    await device.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
  }
  return device;
}

type ChargerSession = { status: string; state: string; on: boolean };
const WAITING: ChargerSession = { status: 'Car connected', state: 'plugged_in_awaiting_start', on: false };
const PAUSED: ChargerSession = { status: 'Paused', state: 'plugged_in_paused', on: false };
const FINISHED: ChargerSession = { status: 'Completed', state: 'plugged_in_finished', on: false };

/** Puts a charger in a session that draws nothing, holding its own full current. */
async function setSession(device: MockDevice, session: ChargerSession) {
  await device.setCapabilityValue(CHARGER, 32);
  await device.setCapabilityValue('measure_power', 0);
  await device.setCapabilityValue('charger_status', session.status);
  await device.setCapabilityValue('evcharger_charging', session.on);
  await device.setCapabilityValue('evcharger_charging_state', session.state);
}

async function boot(
  flowCard?: string, grid: Grid = 'TN_3_PHASE', masterDrawA?: number,
  arrange?: (master: MockDevice, member: MockDevice) => Promise<void>,
) {
  const master = await charger(MASTER, true, grid, masterDrawA);
  const member = await charger(MEMBER, false, grid);
  const heater = new MockDevice('heater', 'Heater', ['onoff', 'measure_power'], 'heater');
  await heater.setCapabilityValue('onoff', true);
  await heater.setCapabilityValue('measure_power', 500);
  setMockDrivers({ chargers: new MockDriver('chargers', [master, member, heater]) });

  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(CAPACITY_LIMIT_KW, 20);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_PRIORITIES, { Home: { [MASTER]: 1, heater: 2, [MEMBER]: 3 } });
  settings.set(MANAGED_DEVICES, { [MASTER]: true, [MEMBER]: true, heater: true });
  settings.set(CONTROLLABLE_DEVICES, { [MASTER]: masterDrawA !== undefined, [MEMBER]: true });
  if (masterDrawA === undefined) settings.set(DEVICE_START_POLICIES, { [MASTER]: 'pels_only' });
  await arrange?.(master, member);

  let backgroundW = 1000;
  let partialInventory = false;
  const draw = () => Number(member.getActualCapabilityValue('measure_power'));
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path) => {
    if (path === 'manager/energy/live') {
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + draw() } }] };
    }
    if (path === 'manager/flow/flow/') return {};
    if (path === 'manager/flow/advancedflow/') return flowCard ? {
      manual: { name: 'Circuit current', cards: { action: { id: `homey:device:${MEMBER}:${flowCard}`, type: 'action' } } },
    } : {};
    const result = await originalGet(path);
    if (path === 'manager/devices/device' && partialInventory && result && typeof result === 'object') {
      return { ...result, 'missing-identity': { name: 'Rejected payload' } };
    }
    return result;
  });
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const writes: { id: string; capability: string; amps: number }[] = [];
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    const [, id, capability] = /^manager\/devices\/device\/([^/]+)\/capability\/([^/]+)$/u.exec(path) ?? [];
    const amps = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (!id || !capability || typeof amps !== 'number' || (capability !== CIRCUIT && capability !== CHARGER)) return;
    writes.push({ id, capability, amps });
    // A finished car takes no current, whatever is offered.
    if (member.getActualCapabilityValue('evcharger_charging_state') === FINISHED.state) return;
    if (capability === CIRCUIT) {
      const chargerAmps = Number(member.getActualCapabilityValue(CHARGER));
      const drawAmps = Math.min(amps, chargerAmps);
      await member.setCapabilityValue('measure_power', drawAmps >= 6 ? drawAmps * gridWattsPerAmp[grid] : 0);
    }
    if (id === MEMBER && capability === CHARGER) {
      const charging = amps >= 6;
      const circuitAmps = Number(master.getActualCapabilityValue(CIRCUIT));
      await member.setCapabilityValue('measure_power', charging ? Math.min(amps, circuitAmps) * gridWattsPerAmp[grid] : 0);
      await member.setCapabilityValue('charger_status', charging ? 'Charging' : 'Paused');
      await member.setCapabilityValue('evcharger_charging', charging);
    }
  });
  await createApp().onInit();
  await advance();
  // Built-in control is the default: the circuit needs no setup step, and a Flow keeps it.
  const reads = await api.ui_charging_current({ homey: homey() });
  if (flowCard) expect(reads.find((read) => read.deviceId === MASTER)?.flowCheck).toBe('conflict');
  return {
    writes, master, member,
    setBackground: (watts: number) => { backgroundW = watts; },
    setPartialInventory: () => { partialInventory = true; },
  };
}

async function advance(seconds = 30) {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
  await drainPending();
}

async function until(predicate: () => boolean) {
  for (let poll = 0; poll < 20 && !predicate(); poll += 1) await advance();
  expect(predicate()).toBe(true);
}

describe('shared Easee circuit at the Homey boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval',
      'clearInterval', 'setImmediate', 'clearImmediate'] });
    vi.setSystemTime(Date.UTC(2026, 0, 1, 17, 5));
    resetMockHomey();
    connectLiveFeed();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('lowers the circuit through its master while the master car is paused', async () => {
    const sim = await boot();
    await advance(90);
    const { devices } = await api.ui_devices({ homey: homey() });
    const master = devices.find((d) => d.id === MASTER);
    const member = devices.find((d) => d.id === MEMBER);
    expect(master?.controlAdapter?.chargingInstallation).toMatchObject({ role: 'main', mainId: MASTER });
    expect(member?.controlAdapter?.chargingInstallation)
      .toEqual({ ...master?.controlAdapter?.chargingInstallation, role: 'secondary' });
    expect(master?.steppedLoadProfile?.steps.map((step) => step.planningCurrentA)).toEqual(
      [0, ...Array.from({ length: 15 }, (_, i) => i + 6)],
    );
    expect(member?.steppedLoadProfile).toBeUndefined();
    const groups = new Map(devices.map((d) => [d.id, d.controlAdapter?.chargingInstallation?.mainId]));
    expect(groupModePriorityDeviceIds([MEMBER, 'heater', MASTER], (id) => groups.get(id), MEMBER))
      .toEqual([MASTER, MEMBER, 'heater']);

    const start = sim.writes.length;
    sim.setBackground(8500);
    await until(() => sim.writes.slice(start).some((write) => write.capability === CIRCUIT && write.amps < AMPS));
    expect(sim.writes.slice(start)).toEqual([{ id: MASTER, capability: CIRCUIT, amps: expect.any(Number) }]);
    sim.setBackground(19_500);
    await until(() => sim.writes.some((write) => write.capability === CHARGER && write.amps === 0));
    expect(sim.writes.filter((write) => write.capability === CHARGER && write.amps === 0))
      .toContainEqual({ id: MEMBER, capability: CHARGER, amps: 0 });
    expect(sim.writes.filter((write) => write.capability === CIRCUIT)
      .every((write) => write.id === MASTER && write.amps >= 6 && write.amps <= AMPS)).toBe(true);
    sim.setBackground(1000);
    await until(() => sim.writes.some((write) => write.id === MEMBER && write.capability === CHARGER && write.amps === 32));
  });

  it('keeps a lone charger off the shared route despite its saved shared setup', async () => {
    const sim = await boot();
    const start = sim.writes.length;
    setMockDrivers({ chargers: new MockDriver('chargers', [sim.master]) });
    await api.ui_refresh_devices({ homey: homey() });
    sim.setBackground(19_500);
    await advance(120);

    const { devices } = await api.ui_devices({ homey: homey() });
    const master = devices.find((device) => device.id === MASTER);
    expect(master).toBeDefined();
    expect(master?.controlAdapter?.chargingInstallation).toBeUndefined();
    expect(await api.ui_charging_current({ homey: homey() })).toEqual([]);
    expect(sim.writes.slice(start).some((write) => write.capability === CIRCUIT)).toBe(false);
  });

  it('stops writing circuit current when a member loses its standing grant', async () => {
    const sim = await boot();
    expect((await api.ui_devices({ homey: homey() })).devices.find((device) => device.id === MASTER)
      ?.controlAdapter?.chargingInstallation?.mainId).toBe(MASTER);
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [MASTER]: true, [MEMBER]: false });
    const start = sim.writes.length;
    sim.setBackground(8500);
    await advance(120);
    const { devices } = await api.ui_devices({ homey: homey() });
    expect(devices.every((device) => device.controlAdapter?.chargingInstallation === undefined)).toBe(true);
    expect(sim.writes.slice(start).some((write) => write.capability === CIRCUIT)).toBe(false);
  });

  it('sizes the shared ladder at 230 W per amp when both chargers report single-phase wiring', async () => {
    await boot(undefined, 'IT_1_PHASE');
    const { devices } = await api.ui_devices({ homey: homey() });
    const master = devices.find((device) => device.id === MASTER);
    expect(master?.steppedLoadProfile?.steps.at(-1)).toMatchObject({ planningCurrentA: 20, planningPowerW: 4600 });
  });

  it('sends a whole-amp step at the current-range boundary on a three-phase IT circuit', async () => {
    mockHomeyInstance.settings.set(EV_CHARGER_CURRENT_LIMITS, { [MEMBER]: { minA: 10, maxA: 10 } });
    const sim = await boot(undefined, 'IT_3_PHASE');
    sim.setBackground(15_500);
    await until(() => sim.writes.some((write) => write.capability === CIRCUIT));
    expect(sim.writes.filter((write) => write.capability === CIRCUIT))
      .toContainEqual({ id: MASTER, capability: CIRCUIT, amps: 10 });
  });

  it('holds circuit writes when a member reports a different circuit role', async () => {
    const sim = await boot();
    sim.member.setSettings({ ...await sim.member.getSettings(), nodeType: 'Master' });
    emitDeviceUpdate(sim.member.toHomeyApiDevice());
    await settleLiveFeed();
    const start = sim.writes.length;
    sim.setBackground(8500);
    await advance(120);
    const { devices } = await api.ui_devices({ homey: homey() });
    expect(devices.every((device) => device.controlAdapter?.chargingInstallation === undefined)).toBe(true);
    expect(sim.writes.slice(start).some((write) => write.capability === CIRCUIT)).toBe(false);
  });

  it('holds circuit writes while the device inventory is incomplete', async () => {
    const sim = await boot();
    sim.setPartialInventory();
    await api.ui_refresh_devices({ homey: homey() });
    await advance(90);
    const start = sim.writes.length;
    sim.setBackground(8500);
    await advance(120);
    const { devices } = await api.ui_devices({ homey: homey() });
    expect(devices.every((device) => device.controlAdapter?.chargingInstallation === undefined)).toBe(true);
    expect(sim.writes.slice(start).some((write) => write.capability === CIRCUIT)).toBe(false);
  });

  it.each(['circuitCurrentControlPerPhase', 'setDynamicChargerCurrent'])(
    'leaves circuit current to a Flow using %s on the other charger', async (card) => {
      const sim = await boot(card);
      sim.setBackground(8500);
      await advance(120);
      const { devices } = await api.ui_devices({ homey: homey() });
      expect(devices.every((device) => device.controlAdapter?.chargingInstallation === undefined)).toBe(true);
      expect(sim.writes.some((write) => write.capability === CIRCUIT)).toBe(false);
    },
  );

  it('keeps one car\'s learnt limit from capping or pausing the whole circuit', async () => {
    const settings = mockHomeyInstance.settings;
    settings.set(EV_CAR_OFFER_LIMITS, {
      cars: {}, chargers: { [MEMBER]: { limitA: 8, retryCount: 0, nextRetryAtMs: Date.now() + 86_400_000 } },
    });
    settings.set(EV_CHARGER_CURRENT_LIMITS, { [MASTER]: { minA: 10, maxA: 20 } });
    const sim = await boot(undefined, 'TN_3_PHASE', 7);
    await advance(300);
    expect(sim.writes).toEqual([]);
    const { devices } = await api.ui_devices({ homey: homey() });
    expect(devices.find((device) => device.id === MASTER)?.controlAdapter?.chargingInstallation?.role).toBe('main');
  });

  it('judges no car by its own draw against the circuit\'s offer', async () => {
    const sim = await boot(undefined, 'TN_3_PHASE', 7);
    await advance(600);
    expect(sim.writes).toEqual([]);
    expect(mockHomeyInstance.settings.get(EV_CAR_OFFER_LIMITS) ?? undefined).toBeUndefined();
  });

  it('starts a waiting car at the lowest current while the other car has finished', async () => {
    const sim = await boot(undefined, 'TN_3_PHASE', 0, async (master, member) => {
      // 7.8 kW of room: enough for 6 A, far from the 20 A the circuit was left at.
      mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 9.8);
      await setSession(master, FINISHED);
      await setSession(member, FINISHED);
    });
    sim.setBackground(2000);
    await advance(60);
    expect(sim.writes).toEqual([]);

    await setSession(sim.master, WAITING);
    await api.ui_refresh_devices({ homey: homey() });
    await until(() => sim.master.getActualCapabilityValue('evcharger_charging') === true);
    expect(sim.writes).toEqual([{ id: MASTER, capability: CIRCUIT, amps: 6 }]);
  });

  it('raises the shared current only once a car takes it', async () => {
    const sim = await boot(undefined, 'TN_3_PHASE', 0, async (master, member) => {
      await master.setCapabilityValue(CIRCUIT, 6);
      await member.setCapabilityValue(CIRCUIT, 6);
      await setSession(master, FINISHED);
      await setSession(member, PAUSED);
    });
    await advance(1200);
    expect(sim.writes.filter((write) => write.capability === CIRCUIT)).toEqual([]);

    await sim.member.setCapabilityValue('measure_power', 6 * gridWattsPerAmp.TN_3_PHASE);
    await sim.member.setCapabilityValue('charger_status', 'Charging');
    await sim.member.setCapabilityValue('evcharger_charging', true);
    await sim.member.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await api.ui_refresh_devices({ homey: homey() });
    await until(() => sim.writes.some((write) => write.capability === CIRCUIT && write.amps > 6));
  });
});
