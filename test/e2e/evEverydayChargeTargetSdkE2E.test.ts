import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import {
  CAPACITY_PRIORITIES, EV_CHARGE_TARGET_SETTINGS, FLOW_PRICES_TODAY, PRICE_SCHEME,
} from '../../lib/utils/settingsKeys';
import {
  createEverydayCharger, everydayChargingProfile, observeChargingCommands, seedEverydayHome,
} from '../helpers/evEverydayCharging';
import { MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp, seedStoredPowerTrackerForTests, seedStoredPriceCacheForTests } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const ID = 'charger';
const START = Date.UTC(2026, 0, 2);
const MINUTE = 60_000;

const advance = async (minutes: number) => {
  await vi.advanceTimersByTimeAsync(minutes * MINUTE);
  await drainPending();
};

const boot = async (stepped: boolean, percent = 40, scenario: 'normal' | 'missed' | 'zero' = 'normal') => {
  const charger = await createEverydayCharger(ID, stepped, percent);
  const devices = [charger];
  if (scenario === 'zero') {
    // An idle charger of higher priority reserves enough forecast power to leave no step.
    const other = await createEverydayCharger('first', false, 80);
    other.setSettings({ load: 6000 });
    devices.push(other);
    mockHomeyInstance.settings.set(CAPACITY_PRIORITIES, { Home: { first: 1, [ID]: 2 } });
  }
  setMockDrivers({ ev: new MockDriver('ev', devices) });
  const commands = observeChargingCommands(devices).get(ID)!;
  const { settings } = mockHomeyInstance;
  seedEverydayHome(devices.map(({ idValue }) => idValue), scenario === 'zero' ? 6 : 20, stepped);
  settings.set(PRICE_SCHEME, 'flow');
  // One cheap quarter between two dear ones. Later quarters can cover the rest.
  seedStoredPriceCacheForTests(FLOW_PRICES_TODAY, {
    dateKey: '2026-01-02', pricesByHour: {}, updatedAt: new Date().toISOString(),
    pricesByPeriod: Array.from({ length: 96 }, (_, index) => ({
      startsAt: new Date(START + index * 15 * MINUTE).toISOString(),
      durationMinutes: 15,
      totalPrice: [100, 1, 100][index] ?? 10,
    })),
  });
  seedStoredPowerTrackerForTests({ objectiveProfiles: { [ID]: everydayChargingProfile(percent) } });
  settings.set(`deferred_objective.${ID}`, {
    enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent: 80,
    deadlineAtMs: START + (scenario === 'missed' ? 10 : 720) * MINUTE,
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  let poll = 0;
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path) => {
    if (path !== 'manager/energy/live') return originalGet(path);
    const drawW = devices.reduce((sum, device) => sum + Number(device.getActualCapabilityValue('measure_power')), 0);
    const watts = 500 + drawW + (poll++ % 10);
    return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: watts } }] };
  });
  const app = createApp();
  await app.onInit();
  const { homey } = app;
  const report = async (level: number) => {
    await charger.setCapabilityValue('measure_battery', level);
    await api.ui_refresh_devices({ homey });
    await advance(2);
  };
  const task = async () => (await api.ui_bootstrap({ homey })).deferredObjectiveActivePlans?.plansByDeviceId[ID];
  const status = async () => (await api.ui_plan({ homey })).plan?.devices?.find(({ id }) => id === ID)?.status;
  const charging = () => charger.getCapabilityValue('evcharger_charging');
  await advance(3);
  return { commands, charging, report, task, status, homey };
};

describe.each([false, true])('EV everyday level with a higher Smart task (stepped=%s)', (stepped) => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(START);
    resetMockHomey();
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([45, 62])('crosses a booked quarter without cycling and hands back at %i percent', async (level) => {
    const ev = await boot(stepped);
    const bookings = (await ev.task())?.latest?.hours.map(({ startsAtMs }) => (startsAtMs - START) / MINUTE);
    expect(bookings?.slice(0, 2)).toEqual([15, 45]);
    expect((await ev.status())?.cardKind).toBe(stepped ? 'stepped' : 'binary');
    expect(await ev.charging()).toBe(true);
    await ev.report(45);
    await advance(12);
    if (level > 50) {
      await ev.report(50);
      await ev.report(level);
    }
    expect(ev.commands).not.toContain(0);
    expect(await ev.charging()).toBe(true);
    await advance(15);
    expect(await ev.charging()).toBe(level < 50);
    expect(ev.commands.filter((watts) => watts === 0)).toHaveLength(level < 50 ? 0 : 1);
  });

  it('hands control back to the waiting task when the everyday stop is removed', async () => {
    const ev = await boot(stepped);
    expect(await ev.charging()).toBe(true);
    mockHomeyInstance.settings.set(EV_CHARGE_TARGET_SETTINGS, {});
    await advance(2);
    expect(await ev.charging()).toBe(false);
    mockHomeyInstance.settings.set(EV_CHARGE_TARGET_SETTINGS, { [ID]: { targetPercent: 100, chargeBeforeLevelKnown: true } });
    await advance(2);
    expect(await ev.charging()).toBe(false);
    expect((await ev.task())?.targetValue).toBe(80);
    await advance(10);
    expect(await ev.charging()).toBe(true);
  });

  it('respects session margins at both levels and hands back on cancellation', async () => {
    const ev = await boot(stepped, 49);
    expect(await ev.charging()).toBe(true);
    await ev.report(50);
    expect((await ev.status())?.reason?.text).toBe('Reached its battery target (50%)');
    expect(await ev.charging()).toBe(false);
    expect((await ev.task())?.targetValue).toBe(80);
    await ev.report(49);
    expect(await ev.charging()).toBe(false);
    await ev.report(47);
    expect(await ev.charging()).toBe(false);
    await ev.report(46);
    expect(await ev.charging()).toBe(true);
    await advance(6);
    await ev.report(80);
    expect(await ev.charging()).toBe(false);
    await ev.report(79);
    expect(await ev.charging()).toBe(false);
    await ev.report(76);
    expect(await ev.charging()).toBe(true);
    expect(await api.ui_smart_task_cancel({ homey: ev.homey, body: { deviceId: ID } })).toEqual({ ok: true });
    await advance(3);
    expect(await ev.charging()).toBe(false);
  });

  it('charges past the everyday level on free power in a quarter booked at zero kWh', async () => {
    const ev = await boot(stepped, 62, 'zero');
    const first = (await ev.task())?.latest?.hours[0];
    expect(first).toMatchObject({ endsAtMs: START + 15 * MINUTE, plannedKWh: 0 });
    expect(first?.startsAtMs).toBeLessThanOrEqual(Date.now());
    expect(await ev.charging()).toBe(true);
  });

  it('uses the edited everyday level after a missed deadline', async () => {
    const ev = await boot(stepped, 62, 'missed');
    expect(await ev.charging()).toBe(true);
    mockHomeyInstance.settings.set(EV_CHARGE_TARGET_SETTINGS, { [ID]: { targetPercent: 70, chargeBeforeLevelKnown: true } });
    await advance(10);
    const history = await api.ui_deferred_objective_history({ homey: ev.homey });
    expect(history.entriesByDeviceId[ID]).toMatchObject([{ outcome: 'missed' }]);
    expect(await ev.charging()).toBe(true);
    await ev.report(70);
    expect(await ev.charging()).toBe(false);
  });
});
