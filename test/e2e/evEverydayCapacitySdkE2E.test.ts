import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { CAPACITY_PRIORITIES, GRID_IMPORT_ENABLED, GRID_IMPORT_LIMIT_KW } from '../../lib/utils/settingsKeys';
import { EV_SMART_TASK_SETTINGS } from '../../packages/shared-domain/src/settings/evSmartTaskSettings';
import {
  createEverydayCharger, everydayChargingProfile, observeChargingCommands, seedEverydayHome,
} from '../helpers/evEverydayCharging';
import { buildSetpointBatteryDevice } from '../helpers/homeBatteryMock';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp, seedStoredPowerTrackerForTests } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const DAY = Date.UTC(2026, 0, 15);
const HOUR = 3_600_000;
const HIGH = 'priority-car';
const LOW = 'other-car';
const LOW_TASK = { targetPercent: 80, deadlineMs: 14 * HOUR };

const advance = async (minutes: number) => {
  await vi.advanceTimersByTimeAsync(minutes * 60_000);
  await drainPending();
};

type Scenario = 'two cars' | 'battery' | 'solar';

function seedTasks(ids: string[], scenario: Scenario, capacityKw: number, low: typeof LOW_TASK) {
  const { settings } = mockHomeyInstance;
  seedEverydayHome(ids, capacityKw, scenario === 'solar');
  settings.set(GRID_IMPORT_ENABLED, true);
  settings.set(GRID_IMPORT_LIMIT_KW, capacityKw);
  settings.set(CAPACITY_PRIORITIES, { Home: { [HIGH]: 1, [LOW]: 2 } });
  if (scenario === 'battery') {
    settings.set(EV_SMART_TASK_SETTINGS, { [HIGH]: { pauseOnBatteryDischarge: true } });
  }
  if (scenario === 'solar') {
    settings.set('price_optimization_settings', {
      [HIGH]: { enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 0 },
    });
  }
  seedStoredPowerTrackerForTests({
    objectiveProfiles: Object.fromEntries(ids.map(id => [id, everydayChargingProfile()])),
    ...(scenario === 'solar' ? { exportBuckets: { '2026-01-14T11:00:00.000Z': 4 } } : {}),
  });
  seedHourlyFlowPricesForTests(DAY, Array.from({ length: 24 }, (_, hour) => hour < 2 ? 100 : 10));
  for (const id of ids) {
    settings.set(`deferred_objective.${id}`, {
      enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent: id === LOW ? low.targetPercent : 80, deadlineAtMs: DAY + (id === LOW ? low.deadlineMs : 14 * HOUR),
    });
  }
}

async function startHome(scenario: Scenario, capacityKw = 12, low = LOW_TASK) {
  const high = await createEverydayCharger(HIGH, scenario === 'solar');
  // Reverse discovery order so only the household's priority can put HIGH first.
  const chargers = scenario === 'two cars' ? [await createEverydayCharger(LOW), high] : [high];
  const battery = buildSetpointBatteryDevice({ id: 'battery', claimValue: 'anti_feed' });
  const devices = scenario === 'battery' ? [...chargers, battery] : chargers;
  setMockDrivers({ home: new MockDriver('home', devices) });
  const ids = chargers.map(charger => charger.idValue);
  seedTasks(ids, scenario, capacityKw, low);
  const writes = observeChargingCommands(chargers);
  const get = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  // The house leaves no starting room while the tasks take their first planning turns.
  let baseW = capacityKw * 1000 - 500;
  let poll = 0;
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path !== 'manager/energy/live') return get(path);
    const loadW = devices.reduce((sum, device) => sum + Number(device.getActualCapabilityValue('measure_power')), 0);
    const W = baseW + loadW + (poll++ % 5);
    return { items: [{ type: 'cumulative', id: 'meter-main', values: { W } }] };
  });
  const app = createApp({ withoutPowerMeasurement: true, preserveStartupRestoreStabilization: true });
  await app.onInit();
  await advance(2);
  const { homey } = app;
  const { deferredObjectiveActivePlans } = await api.ui_bootstrap({ homey });
  if (low !== LOW_TASK) ids.splice(ids.indexOf(LOW), 1);
  for (const id of ids) {
    expect(writes.get(id)).toEqual([]);
    const plan = deferredObjectiveActivePlans?.plansByDeviceId[id];
    expect(plan).toMatchObject({ objectiveKind: 'ev_soc', observedValue: 40, targetValue: 80 });
    // 40 percentage points at 0.25 kWh each. Everyday charging is never a booking.
    expect(plan?.latest?.energyNeededKWh).toBeCloseTo(10);
    expect(plan?.latest?.hours.reduce((sum, hour) => sum + hour.plannedKWh, 0)).toBeCloseTo(10);
    expect(plan?.latest?.hours.every(hour => hour.startsAtMs >= DAY + 2 * HOUR)).toBe(true);
  }
  baseW = 600;
  await advance(8);
  return { high, battery, writes, homey, setBasePower: (watts: number) => { baseW = watts; } };
}

describe('Everyday charging while Smart tasks wait for cheaper power', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
        'clearTimeout', 'clearInterval', 'clearImmediate',
      ],
    });
    vi.setSystemTime(DAY + 43 * 60_000);
    resetMockHomey();
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('starts both cars with room for both', async () => {
    const { writes } = await startHome('two cars');
    expect(writes.get(HIGH)).toEqual([3680]);
    expect(writes.get(LOW)).toEqual([3680]);
  });

  it('starts the higher priority car first and hands the room to the other at 50%', async () => {
    const { high, writes, homey } = await startHome('two cars', 6);
    expect(writes.get(HIGH)).toEqual([3680]);
    expect(writes.get(LOW)).toEqual([]);
    await high.setCapabilityValue('measure_battery', 50);
    await Promise.all([api.ui_refresh_devices({ homey }), advance(8)]);
    expect(writes.get(HIGH)).toEqual([3680, 0]);
    expect(writes.get(LOW)).toEqual([3680]);
    const settled = await api.ui_bootstrap({ homey });
    const revision = settled.deferredObjectiveActivePlans?.plansByDeviceId[HIGH]?.latest;
    // The early draw updates both the learned rate and the level. Only 30 points remain.
    if (!revision?.rateMean) throw new Error('Expected the settled charging rate');
    expect(revision.energyNeededKWh).toBeCloseTo(30 * revision.rateMean);
  });

  it('plans the other car around the everyday charging above it', async () => {
    // HIGH books from 02:00 and charges to its everyday 50% before that. LOW needs an hour before 02:00.
    const { writes, homey } = await startHome('two cars', 6, { targetPercent: 54, deadlineMs: 2 * HOUR });
    expect(writes.get(HIGH)).toEqual([3680]);
    const { deferredObjectiveActivePlans } = await api.ui_bootstrap({ homey });
    const latest = deferredObjectiveActivePlans?.plansByDeviceId[LOW]?.latest;
    expect(latest?.floorShortfallCause).toBe('higher_priority_load');
    // 6 kW less HIGH's 3.68 kW leaves no room for LOW's own 3.68 kW.
    expect(latest?.hours.reduce((sum, hour) => sum + hour.plannedKWh, 0)).toBe(0);
  });

  it('pauses ordinary charging when the home battery starts discharging', async () => {
    const { battery, writes, homey } = await startHome('battery');
    expect(writes.get(HIGH)).toEqual([3680]);
    await battery.setCapabilityValue('measure_power', -1000);
    await Promise.all([api.ui_refresh_devices({ homey }), advance(3)]);
    expect(writes.get(HIGH)).toEqual([3680, 0]);
  });

  it('still books the full 40% to 80% after a wait with no early charging', async () => {
    vi.setSystemTime(DAY + HOUR + 43 * 60_000);
    const { writes, homey } = await startHome('solar');
    // Just after the 01:58 settle, before the first cheap hour.
    await advance(6);
    expect(writes.get(HIGH)).toEqual([]);
    const { deferredObjectiveActivePlans } = await api.ui_bootstrap({ homey });
    const hours = deferredObjectiveActivePlans?.plansByDeviceId[HIGH]?.latest?.hours;
    expect(hours?.reduce((sum, hour) => sum + hour.plannedKWh, 0)).toBeCloseTo(10);
    await advance(4);
    expect(writes.get(HIGH)?.at(-1)).toBeGreaterThan(0);
  });

  it('only takes solar surplus before a booking when the owner requires it', async () => {
    const { writes, setBasePower } = await startHome('solar');
    expect(writes.get(HIGH)).toEqual([]);
    setBasePower(-2500);
    await advance(8);
    expect(writes.get(HIGH)?.at(-1)).toBeGreaterThan(0);
    expect(writes.get(HIGH)?.every(watts => watts <= 2500)).toBe(true);
  });
});
