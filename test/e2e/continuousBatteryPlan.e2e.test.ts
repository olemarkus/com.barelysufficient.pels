import type Homey from 'homey';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import api from '../../api';
import type { ContinuousBatteryPlanConfig } from '../../packages/contracts/src/continuousBatteryPlan';
import { CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';
import { buildSetpointBatteryDevice } from '../helpers/homeBatteryMock';
import type { HomeyEnergyApi } from '../../lib/utils/homeyEnergy';
import type { SmartTaskCandidateRequest } from '../../packages/contracts/src/smartTaskEdit';
import {
  BATTERY_CONTROL_DEVICES, CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, DEBUG_LOGGING_TOPICS,
  OPERATING_MODE_SETTING, PRICE_SCHEME,
} from '../../lib/utils/settingsKeys';

const BATTERY = 'home-battery';
const HOUR_MS = 3_600_000;
const CONFIG: ContinuousBatteryPlanConfig = {
  enabled: true, usableCapacityKWh: 10, minimumReservePercent: 20,
  roundTripEfficiency: 0.9, wearCostPerKWh: 0.03,
  priceUnit: 'EUR', exportPolicy: { kind: 'household_only' },
};
const context = () => ({ homey: mockHomeyInstance as unknown as Homey.App['homey'] });

function importPrice(hour: number, cheapLater: boolean): number {
  if (cheapLater) return hour >= 4 && hour < 7 ? 0.05 : 0.3;
  return hour < 4 ? 0.05 : 0.5;
}

type Home = {
  app: ReturnType<typeof createApp>;
  battery: MockDevice;
  put: MockInstance<typeof mockHomeyInstance.api.put>;
  logs: MockInstance<ReturnType<typeof createApp>['log']>;
  advance(polls: number): Promise<void>;
  setHouseW(watts: number): void;
};

async function startHome(
  cheapLater = false, initialPercent = 20, solar?: MockDevice, pricesEndAtMs = Number.POSITIVE_INFINITY,
  batteryIds: readonly string[] = [BATTERY],
  /** A battery that delivers no more than this, W, whatever it is asked. */
  dischargeCapW: Readonly<Record<string, number>> = {},
  externalCharger?: MockDevice,
): Promise<Home> {
  const batteries = batteryIds.map((id) => {
    const device = buildSetpointBatteryDevice({ id, claimValue: 'anti_feed', stepW: 5 });
    device.setActualCapabilityValue('measure_battery', initialPercent);
    return device;
  });
  const [battery] = batteries;
  if (battery === undefined) throw new Error('A home needs a battery');
  const heater = new MockDevice('heater', 'Heater', ['onoff', 'measure_power'], 'socket');
  await heater.setCapabilityValue('onoff', true);
  await heater.setCapabilityValue('measure_power', 1000);
  const extraDevices = [solar, externalCharger].filter((device) => device !== undefined);
  setMockDrivers({ home: new MockDriver('home', [...batteries, heater, ...extraDevices]) });
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(PRICE_SCHEME, 'homey');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 5);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set('managed_devices', {
    heater: true,
    ...(externalCharger ? { [externalCharger.idValue]: true } : {}),
  });
  mockHomeyInstance.settings.set('controllable_devices', { heater: true });
  mockHomeyInstance.settings.set('capacity_priorities', {
    Home: { heater: 1, ...Object.fromEntries(batteryIds.map((id, index) => [id, index + 2])) },
  });
  mockHomeyInstance.settings.set(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, Object.fromEntries(batteryIds.map(id => [id, CONFIG])));
  const prices: HomeyEnergyApi = {
    fetchDynamicElectricityPrices: async ({ date }) => ({
      interval: 60, priceUnit: 'EUR', pricesPerInterval: Array.from({ length: 24 }, (_, hour) => ({
        periodStart: new Date(Date.parse(`${date}T00:00:00Z`) + hour * HOUR_MS).toISOString(),
        value: importPrice(hour, cheapLater),
      })).filter(price => Date.parse(price.periodStart) < pricesEndAtMs),
    }),
  };
  mockHomeyInstance.api._dynamicElectricityPrices = prices.fetchDynamicElectricityPrices;
  let houseW = 1800;
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      const batteryW = batteries.reduce((total, device) => total + Number(device.getActualCapabilityValue('measure_power')), 0);
      const solarW = Number(solar?.getActualCapabilityValue('measure_power') ?? 0);
      return {
        items: [{ type: 'cumulative', id: 'meter-main', values: { W: houseW + Number(batteryW) - solarW } }],
        ...(solar ? { totalGenerated: { W: solarW } } : {}),
      };
    }
    return originalGet(path);
  });
  const put = vi.spyOn(mockHomeyInstance.api, 'put');
  const app = createApp();
  const logs = vi.spyOn(app, 'log');
  await app.onInit();
  return {
    app, battery, put, logs,
    setHouseW: watts => { houseW = watts; },
    advance: async polls => {
      for (let poll = 0; poll < polls; poll += 1) {
        await vi.advanceTimersByTimeAsync(10_000);
        await drainPending();
        for (const [index, device] of batteries.entries()) {
          if (device.getActualCapabilityValue('target_power_mode') === 'homey') {
            const target = Number(device.getActualCapabilityValue('target_power'));
            const capW = dischargeCapW[batteryIds[index] ?? ''];
            device.setActualCapabilityValue('measure_power', capW === undefined ? target : Math.max(target, -capW));
          }
        }
        // The real UI refresh route publishes the simulated battery's current
        // report, its own mode included, as the battery's reports would. Its
        // meter reading can wait for a rebuild it queued, which runs only once
        // the clock reaches the rebuild's minimum spacing.
        await settleWithClock(api.ui_refresh_devices(context()));
      }
    },
  };
}

/** Await `work`, moving the fake clock in small steps while it waits on a timer. */
async function settleWithClock<T>(work: Promise<T>): Promise<T> {
  let settled = false;
  const done = work.finally(() => { settled = true; });
  for (let step = 0; step < 100 && !settled; step += 1) await vi.advanceTimersByTimeAsync(100);
  return done;
}

function setpoints(home: Home, deviceId = BATTERY): number[] {
  return home.put.mock.calls.flatMap(([path, body]) => (
    path === `manager/devices/device/${deviceId}/capability/target_power`
      && typeof (body as { value: unknown }).value === 'number'
      ? [(body as { value: number }).value] : []
  ));
}

describe('continuous battery plan through the Homey SDK', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'] });
    vi.setSystemTime(Date.UTC(2026, 9, 27, 0, 5));
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    mockHomeyInstance.api._solarForecastByDate = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('plans from real prices and observed demand, claims and charges through the existing actuator', async () => {
    const home = await startHome();
    await home.advance(8);
    const payload = await api.ui_devices(context());
    const read = payload.continuousBatteryPlans[BATTERY];
    expect(read.status).toBe('planned');
    // No full cycle in eight minutes: the owner says it is still measuring.
    expect(payload.batteryEfficiencyMeasurements[BATTERY]).toEqual({ status: 'measuring', cycles: 0, cyclesNeeded: 3 });
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(setpoints(home).some(watts => watts > 0)).toBe(true);
    expect(setpoints(home).every(watts => watts <= 2500)).toBe(true);
  });

  it('plans two batteries together in priority order, sharing the charging room the house leaves', async () => {
    const SECOND = 'second-battery';
    const home = await startHome(false, 20, undefined, Number.POSITIVE_INFINITY, [BATTERY, SECOND]);
    await home.advance(8);
    const plans = (await api.ui_devices(context())).continuousBatteryPlans;
    const first = plans[BATTERY];
    const second = plans[SECOND];
    if (first?.status !== 'planned' || second?.status !== 'planned') throw new Error('Expected both batteries planned');
    // The later battery plans against the house the first one left: its grid
    // import counts both batteries and stays within the 5 kW limit, and in no
    // period does one battery charge while the other supplies.
    second.plan.periods.forEach((period, index) => {
      expect(period.gridImportKWh * HOUR_MS / period.durationMs).toBeLessThanOrEqual(5 + 1e-6);
      const other = first.plan.periods[index];
      if (other === undefined) throw new Error('Both plans cover the same periods');
      expect(other.batteryPowerKW * period.batteryPowerKW).toBeGreaterThanOrEqual(0);
    });
    expect(setpoints(home, BATTERY).some(watts => watts > 0)).toBe(true);
    expect(setpoints(home, SECOND).some(watts => watts > 0)).toBe(true);
  });

  it('plans the house onto the other battery once a battery shows it delivers less', async () => {
    // Dear now, cheap from 04:00: stored energy is worth using now.
    const SECOND = 'second-battery';
    const home = await startHome(true, 80, undefined, Number.POSITIVE_INFINITY, [BATTERY, SECOND], { [BATTERY]: 500 });
    const firstNow = async () => {
      const plans = (await api.ui_devices(context())).continuousBatteryPlans;
      const first = plans[BATTERY];
      const second = plans[SECOND];
      if (first?.status !== 'planned' || second?.status !== 'planned') throw new Error('Expected both batteries planned');
      return { first: first.plan.periods[0], second: second.plan.periods[0] };
    };
    await home.advance(6);
    // The first battery's plan supplies the house; the second's leaves it to the first.
    const before = await firstNow();
    expect(before.first?.reason).toBe('supply_house');
    expect(before.first?.batteryPowerKW).toBeLessThan(-1.5);
    expect(before.second?.batteryPowerKW ?? 0).toBeGreaterThan(-0.2);
    // It delivers 0.5 kW. Once PELS has seen that, the next plan gives the
    // rest of the 1.8 kW house to the second battery.
    await home.advance(24);
    const after = await firstNow();
    expect(after.first?.batteryPowerKW).toBeGreaterThan(-0.6);
    expect(after.second?.batteryPowerKW).toBeLessThan(-1);
    expect(-((after.first?.batteryPowerKW ?? 0) + (after.second?.batteryPowerKW ?? 0))).toBeLessThanOrEqual(1.8);
    expect(setpoints(home, SECOND).at(-1)).toBeLessThan(-1000);
  });

  it('plans two batteries around a smart task and the capacity limit together', async () => {
    // Cheap until 04:00: both batteries charge, the heater has a task to finish by 08:00,
    // and the house has 5 kW.
    const SECOND = 'second-battery';
    const home = await startHome(false, 20, undefined, Number.POSITIVE_INFINITY, [BATTERY, SECOND]);
    await home.advance(3);
    const task: SmartTaskCandidateRequest = {
      deviceId: 'heater', kind: 'energy', target: 2, readyByLocalTime: '08:00',
      deadlineAtMs: Date.UTC(2026, 9, 27, 8, 0),
    };
    expect(await api.ui_smart_task_create({ homey: mockHomeyInstance as never, body: task })).toMatchObject({ ok: true });
    const meterW: number[] = [];
    for (let poll = 0; poll < 12; poll += 1) {
      await home.advance(1);
      const live = await mockHomeyInstance.api.get('manager/energy/live') as { items: { values: { W: number } }[] };
      meterW.push(live.items[0]?.values.W ?? 0);
    }
    const plans = (await api.ui_devices(context())).continuousBatteryPlans;
    const first = plans[BATTERY];
    const second = plans[SECOND];
    if (first?.status !== 'planned' || second?.status !== 'planned') throw new Error('Expected both batteries planned');
    // Both batteries charge in the cheap hours, never one against the other,
    // and the later battery's plan, which counts the first's charge and the
    // task's booked energy, stays within the limit in every period.
    expect(first.plan.periods[0]?.batteryPowerKW).toBeGreaterThan(0);
    second.plan.periods.forEach((period, index) => {
      expect(period.gridImportKWh * HOUR_MS / period.durationMs).toBeLessThanOrEqual(5 + 1e-6);
      expect((first.plan.periods[index]?.batteryPowerKW ?? 0) * period.batteryPowerKW).toBeGreaterThanOrEqual(0);
    });
    // Live, the batteries charge only into the room the house leaves: the
    // meter stays within the 5 kW limit, and the heater keeps running.
    expect(Math.max(...meterW)).toBeLessThanOrEqual(5000 + 50);
    expect(setpoints(home, BATTERY).some(watts => watts > 0)).toBe(true);
    expect(home.put.mock.calls.some(([path, body]) => (
      path === 'manager/devices/device/heater/capability/onoff' && (body as { value: unknown }).value === false
    ))).toBe(false);
  });

  it('starts planning from meter samples after the owner enables a previously disabled plan', async () => {
    const home = await startHome();
    mockHomeyInstance.settings.set(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, { [BATTERY]: { ...CONFIG, enabled: false } });
    await home.advance(4);
    expect(((await api.ui_devices(context())).continuousBatteryPlans[BATTERY]).status).toBe('disabled');
    mockHomeyInstance.settings.set(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, { [BATTERY]: CONFIG });
    home.setHouseW(2100);
    await home.advance(4);
    expect(((await api.ui_devices(context())).continuousBatteryPlans[BATTERY]).status).toBe('planned');
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(setpoints(home).some(watts => watts > 0)).toBe(true);
  });

  it('holds control at zero while waiting for cheaper prices, without the native schedule taking over', async () => {
    const home = await startHome(true);
    await home.advance(8);
    expect(((await api.ui_devices(context())).continuousBatteryPlans[BATTERY]).status).toBe('planned');
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(setpoints(home)).toContain(0);
    expect(setpoints(home).every(watts => watts === 0)).toBe(true);
  });

  it('keeps the idle claim after the owner disables price planning', async () => {
    const home = await startHome(true);
    await home.advance(8);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    mockHomeyInstance.settings.set(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, { [BATTERY]: { ...CONFIG, enabled: false } });
    await home.advance(4);
    expect(((await api.ui_devices(context())).continuousBatteryPlans[BATTERY]).status).toBe('disabled');
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(home.battery.getActualCapabilityValue('target_power')).toBe(0);
  });

  it('protects the minimum reserve when capacity pressure asks for battery relief', async () => {
    const home = await startHome(true);
    await home.advance(8);
    home.put.mockClear();
    home.setHouseW(6500);
    await home.advance(8);
    expect(setpoints(home).every(watts => watts >= 0)).toBe(true);
  });

  it('stops commanding the battery without restoring its mode when Power-limit control is switched off', async () => {
    const home = await startHome(true);
    await home.advance(8);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    mockHomeyInstance.settings.set('controllable_devices', { heater: true, [BATTERY]: false });
    await home.advance(4);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect((await api.ui_devices(context())).continuousBatteryPlans[BATTERY]).toMatchObject({ status: 'waiting', reason: 'control_unavailable' });
  });

  it('stops economic discharge and stores the unpriced export when the house starts exporting', async () => {
    const home = await startHome(true, 80);
    await home.advance(8);
    expect(setpoints(home).some(watts => watts < 0)).toBe(true);
    home.put.mockClear();
    home.setHouseW(-1000);
    await home.advance(5);
    // The 1 kW export, less the draw margin, is worth more stored than exported for nothing.
    expect(setpoints(home)).toContain(900);
    expect(setpoints(home).every(watts => watts >= 0)).toBe(true);
  });

  it('holds scheduled discharge while a watch-only charger draws power and resumes after it stops', async () => {
    const charger = new MockDevice(
      'external-ev', 'External charger', ['measure_power', 'evcharger_charging', 'evcharger_charging_state'], 'evcharger',
    );
    charger.setActualCapabilityValue('measure_power', 0);
    charger.setActualCapabilityValue('evcharger_charging', true);
    charger.setActualCapabilityValue('evcharger_charging_state', 'plugged_in_awaiting_start');
    const home = await startHome(true, 80, undefined, undefined, undefined, undefined, charger);
    mockHomeyInstance.settings.set(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, {
      [BATTERY]: { ...CONFIG, holdDischargeDuringEvCharging: true },
    });
    await home.advance(8);
    expect(setpoints(home).at(-1)).toBeLessThan(0);

    // The external scheduler starts the session, and the house meter sees the load.
    charger.setActualCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    charger.setActualCapabilityValue('measure_power', 1200);
    home.setHouseW(3000);
    await home.advance(12);
    expect(setpoints(home).at(-1)).toBe(0);

    const scheduled = (await api.ui_devices(context())).continuousBatteryPlans[BATTERY];
    expect(scheduled.status === 'planned' && scheduled.plan.periods[0]?.reason).toBe('supply_house');
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');

    // A state report can end the session even while the old power value lingers.
    charger.setActualCapabilityValue('evcharger_charging_state', 'plugged_out');
    home.setHouseW(1800);
    await home.advance(2);
    expect(setpoints(home).at(-1)).toBe(0);
    await home.advance(8);
    expect(setpoints(home).at(-1)).toBeLessThan(0);
    expect(home.put.mock.calls.some(([path]) => path.includes('/device/external-ev/'))).toBe(false);
  });

  it('tracks profitable export economics without exposing or executing the export candidate', async () => {
    mockHomeyInstance.settings.set(DEBUG_LOGGING_TOPICS, ['plan']);
    mockHomeyInstance.settings.set('export_price_enabled', true);
    mockHomeyInstance.settings.set('export_price_source', 'manual');
    mockHomeyInstance.settings.set('export_spot_factor', 0);
    mockHomeyInstance.settings.set('export_fixed', 1);
    const home = await startHome(true, 80);
    await home.advance(8);

    const evaluations = home.logs.mock.calls.flatMap(args => args.flatMap((arg: unknown) => {
      if (typeof arg !== 'string' || !arg.startsWith('{')) return [];
      const event = JSON.parse(arg) as Record<string, unknown>;
      return event.event === 'battery_export_shadow_evaluated' ? [event] : [];
    }));
    expect(evaluations).toContainEqual(expect.objectContaining({
      deviceId: BATTERY, mode: 'shadow', selection: 'export_candidate',
    }));
    expect(evaluations.some(event => typeof event.estimatedSavings === 'number' && event.estimatedSavings > 0)).toBe(true);

    const read = (await api.ui_devices(context())).continuousBatteryPlans[BATTERY];
    expect(read.status).toBe('planned');
    if (read.status !== 'planned') throw new Error('Expected the household plan');
    expect(read.plan.periods.every(period => period.gridExportKWh === 0)).toBe(true);
    expect(setpoints(home).some(watts => watts < 0)).toBe(true);
    expect(setpoints(home).every(watts => watts >= -1800)).toBe(true);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');

    home.put.mockClear();
    home.setHouseW(0);
    await home.advance(5);
    expect(setpoints(home)).toContain(0);
    expect(setpoints(home).every(watts => watts >= 0)).toBe(true);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
  });

  it('sells beyond the house through the existing actuator once the owner opts in, without solar', async () => {
    mockHomeyInstance.settings.set('export_price_enabled', true);
    mockHomeyInstance.settings.set('export_price_source', 'manual');
    mockHomeyInstance.settings.set('export_spot_factor', 0);
    mockHomeyInstance.settings.set('export_fixed', 1);
    const selling = { ...CONFIG, exportPolicy: { kind: 'price_export', netExportCeilingKW: 3 } } as const;
    // 03:00 is the last full-price hour before the cheap 04:00 to 07:00 window: energy
    // sold now is bought back cheaply, so this hour's sale beats any later one.
    vi.setSystemTime(Date.UTC(2026, 9, 27, 3, 5));
    const home = await startHome(true, 80);
    mockHomeyInstance.settings.set(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, { [BATTERY]: selling });
    await home.advance(8);

    const read = (await api.ui_devices(context())).continuousBatteryPlans[BATTERY];
    if (read.status !== 'planned' || !('exportDecision' in read)) throw new Error('Expected a selling plan');
    expect(read.exportDecision.kind).toBe('selling');
    expect(read.plan.periods[0]?.reason).toBe('export_energy');
    // The house draws 1.8 kW: a sale discharges past it, within the 2.5 kW range.
    expect(setpoints(home).some(watts => watts < -1800)).toBe(true);
    expect(setpoints(home).every(watts => watts >= -2500)).toBe(true);

    // Turning selling off keeps the claim and supplies the house only.
    home.put.mockClear();
    mockHomeyInstance.settings.set(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, { [BATTERY]: CONFIG });
    await home.advance(5);
    expect(setpoints(home).length).toBeGreaterThan(0);
    expect(setpoints(home).every(watts => watts >= -1800)).toBe(true);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
  });

  it('waits for battery charging to be measured before curtailing the remaining solar export', async () => {
    const solar = new MockDevice('pv', 'Roof inverter', ['measure_power', 'meter_power', 'target_power'], 'solarpanel');
    for (const [capability, value] of [['measure_power', 5000], ['meter_power', 42], ['target_power', 6000]] as const) {
      await solar.setCapabilityValue(capability, value);
    }
    solar.setCapabilityMetadata('target_power', { min: 0, max: 6000, step: 1, setable: true });
    mockHomeyInstance.api._solarForecastByDate = Object.fromEntries(['2026-10-27', '2026-10-28'].map(date => [date, {
      resolution: 60, points: Array.from({ length: 24 }, (_, hour) => ({
        t: new Date(Date.parse(`${date}T00:00:00Z`) + hour * HOUR_MS).toISOString(), watts: 5000,
      })),
    }]));
    mockHomeyInstance.settings.set('export_price_enabled', true);
    mockHomeyInstance.settings.set('export_price_source', 'manual');
    mockHomeyInstance.settings.set('export_spot_factor', 0);
    mockHomeyInstance.settings.set('export_fixed', -0.05);
    const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
    const home = await startHome(false, 20, solar);
    await home.advance(8);
    const read = (await api.ui_devices(context())).continuousBatteryPlans[BATTERY];
    expect(read.status, JSON.stringify(read)).toBe('planned');
    expect(setpoints(home).some(watts => watts > 0)).toBe(true);
    const batteryReadingsAtCurtail: number[] = [];
    home.put.mockImplementation(async (path, body) => {
      if (path === 'manager/devices/device/pv/capability/target_power') {
        batteryReadingsAtCurtail.push(Number(home.battery.getActualCapabilityValue('measure_power')));
      }
      return originalPut(path, body);
    });
    // The battery reports a temporary pause. Its target remains a request,
    // and the next meter sample must let charging land before reducing PV.
    home.battery.setActualCapabilityValue('measure_power', 0);
    await settleWithClock(api.ui_refresh_devices(context()));
    mockHomeyInstance.settings.set('inverter_curtailment_devices', { pv: true });
    // No curtailment while the battery reads the pause.
    await home.advance(1);
    expect(batteryReadingsAtCurtail.every(watts => watts > 0)).toBe(true);
    await home.advance(6);
    expect(batteryReadingsAtCurtail.length).toBeGreaterThan(0);
    expect(batteryReadingsAtCurtail.every(watts => watts > 0)).toBe(true);
  });

  it('retains ownership across restart and stops commanding the battery without a mode write on opt-out', async () => {
    const home = await startHome(true);
    await home.advance(8);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    await home.app.onUninit();
    home.put.mockClear();
    const restarted = createApp({ withoutPowerMeasurement: true });
    await restarted.onInit();
    const modeWrites = () => home.put.mock.calls.flatMap(([path, body]) => (
      path === `manager/devices/device/${BATTERY}/capability/target_power_mode` ? [(body as { value: unknown }).value] : []
    ));
    await home.advance(4);
    const resumed = (await api.ui_devices(context())).continuousBatteryPlans[BATTERY];
    expect(resumed.status, JSON.stringify(resumed)).toBe('planned');
    expect(modeWrites()).toEqual([]);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');

    mockHomeyInstance.settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    await home.advance(4);
    expect(modeWrites()).toEqual([]);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
  });

  it('falls back to a managed idle setpoint when the price plan runs out', async () => {
    vi.setSystemTime(Date.UTC(2026, 9, 27, 1, 40));
    const home = await startHome(true, 20, undefined, Date.UTC(2026, 9, 27, 2));
    await home.advance(8);
    const before = (await api.ui_devices(context())).continuousBatteryPlans[BATTERY];
    expect(before.status, JSON.stringify(before)).toBe('planned');
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    // Past 02:00 no published price covers the hour, so no plan can run.
    await home.advance(150);
    expect((await api.ui_devices(context())).continuousBatteryPlans[BATTERY])
      .toMatchObject({ status: 'waiting', reason: 'prices_unavailable' });
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(home.battery.getActualCapabilityValue('target_power')).toBe(0);
  });

  it('respects a manual mode change in the battery app', async () => {
    const home = await startHome(true);
    await home.advance(8);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    home.put.mockClear();
    home.battery.setActualCapabilityValue('target_power_mode', 'trade_mode');
    await api.ui_refresh_devices(context());
    await home.advance(4);
    expect(home.battery.getActualCapabilityValue('target_power_mode')).toBe('trade_mode');
    expect(home.put.mock.calls.some(([path, body]) => path === `manager/devices/device/${BATTERY}/capability/target_power_mode`
      && (body as { value: unknown }).value === 'homey')).toBe(false);
  });
});
