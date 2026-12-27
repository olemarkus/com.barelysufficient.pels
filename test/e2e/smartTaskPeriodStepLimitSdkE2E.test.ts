// SDK-boundary e2e for how much a Smart task's stepped heater draws in a period it
// keeps: up to its booked step where cheaper booked periods follow, as much as it
// needs where none does. The full app runs on the mock Homey; the heater's own
// physics (power by level, temperature by energy) is the only simulation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import type { DevicePlanAuthority } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import type { DevicePlanDevice } from '../../lib/plan/planTypes';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemanticsCore';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES, MANAGED_DEVICES, NATIVE_EV_WIRING_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp, seedStoredPowerTrackerForTests } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = Date.UTC(2026, 10, 15);
const READY_BY_MS = DAY_MS + 6 * HOUR_MS;
const HEATER_ID = 'water-heater';
// The heater's two elements give the ladder off, low 1250 W, medium 3750 W and max 5000 W.
const POWER_BY_LEVEL: Record<string, number> = { 1: 1250, 2: 3750, 3: 5000 };
// Two dear hours, then cheaper ones up to ready-by at 06:00. The 05:00 hour is the task's reserve.
const DEAR_FIRST = [100, 100, 50, 50, 50, 50];

type Scenario = {
  prices: readonly number[];
  startC: number;
  targetC: number;
  kwhPerDegree: number;
  preparation: boolean | { targetC: number; hour: number };
};

function seedSettings(scenario: Scenario): void {
  const { settings } = mockHomeyInstance;
  const enabled = { [HEATER_ID]: true };
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Night');
  settings.set(CAPACITY_LIMIT_KW, 10);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set('daily_budget_enabled', false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, enabled);
  settings.set(CONTROLLABLE_DEVICES, enabled);
  settings.set(NATIVE_EV_WIRING_DEVICES, enabled);
  settings.set('overshoot_behaviors', { [HEATER_ID]: { action: 'set_temperature', temperature: 30 } });
  const preparation = typeof scenario.preparation === 'object' ? scenario.preparation : undefined;
  settings.set('mode_device_targets', {
    Night: { [HEATER_ID]: scenario.startC }, Home: { [HEATER_ID]: preparation?.targetC ?? scenario.targetC },
  });
  if (scenario.preparation) {
    settings.set('schedule.morning', {
      id: 'morning', name: 'Morning', enabled: true, at: preparation ? `0${preparation.hour}:00` : '06:00',
      repeat: { type: 'once', date: '2026-11-15' }, condition: { type: 'include', modes: ['Night'] },
      action: { type: 'mode', mode: 'Home', prepare: true },
    });
  }
  seedHourlyFlowPricesForTests(DAY_MS - 24 * HOUR_MS, Array.from({ length: 48 }, (_, slot) => (
    slot < 24 ? scenario.prices[0]! : scenario.prices[slot - 24] ?? scenario.prices.at(-1)!
  )));
  const rate = scenario.kwhPerDegree;
  seedStoredPowerTrackerForTests({
    objectiveProfiles: {
      [HEATER_ID]: {
        updatedAtMs: Date.now(), lastSample: { observedAtMs: Date.now(), value: scenario.startC },
        kwhPerUnit: {
          sampleCount: 60, mean: rate, m2: 0, min: rate, max: rate, confidence: 'high', lastUpdatedMs: Date.now(),
        },
        acceptedSamples: 60, rejectedSamples: 0,
        // A settled history, so the windows this run measures refine the rate rather than replace it.
        samples: Array.from({ length: 60 }, (_, index) => ({
          observedAtMs: Date.now() - (60 - index) * HOUR_MS, inputValue: 20 + index,
          kwhPerUnit: rate, progressDirection: 'increasing' as const,
        })),
      },
    },
  });
}

async function runHeaterTask(scenario: Scenario, simulateUntilMs = READY_BY_MS) {
  seedSettings(scenario);
  const heater = new MockDevice(HEATER_ID, 'Water heater',
    ['onoff', 'measure_power', 'max_power_3000', 'measure_temperature', 'target_temperature'], 'heater');
  heater.setDriverIdentity({ ownerUri: 'homey:app:no.hoiax' });
  heater.setSettings({ HeaterNomPower: '1250', HeaterNomPower2: '3750' });
  heater.setCapabilityMetadata('target_temperature', { min: 20, max: 75, step: 0.5 });
  await heater.setCapabilityValue('onoff', true);
  await heater.setCapabilityValue('measure_power', 0);
  await heater.setCapabilityValue('max_power_3000', '1');
  await heater.setCapabilityValue('measure_temperature', scenario.startC);
  await heater.setCapabilityValue('target_temperature', scenario.startC);
  setMockDrivers({ heater: new MockDriver('heater', [heater]) });
  let heaterW = 0;
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 500 + heaterW } }] }
      : originalGet(path)
  ));
  const app = createApp();
  await app.onInit();
  expect(await api.ui_smart_task_create({
    homey: mockHomeyInstance as never, body: {
      deviceId: HEATER_ID, kind: 'temperature', target: scenario.targetC,
      readyByLocalTime: '06:00', deadlineAtMs: READY_BY_MS,
    },
  })).toEqual({ ok: true });

  let temperature = scenario.startC;
  const drawsByHour = new Map<number, number[]>();
  const statuses = new Set<string | undefined>();
  const temperaturesByHour = new Map<number, number>();
  let earlyPlan: DevicePlanDevice | undefined;
  let firstAuthority: DevicePlanAuthority | undefined;
  // Minute by minute to ready-by: the heater heats at its level's power while below its target.
  while (Date.now() < simulateUntilMs) {
    const on = await heater.getCapabilityValue('onoff') === true;
    const level = String(await heater.getCapabilityValue('max_power_3000'));
    const target = Number(await heater.getCapabilityValue('target_temperature'));
    heaterW = on && temperature < target ? POWER_BY_LEVEL[level] ?? 0 : 0;
    const hour = Math.floor((Date.now() - DAY_MS) / HOUR_MS);
    if (!temperaturesByHour.has(hour)) temperaturesByHour.set(hour, temperature);
    drawsByHour.set(hour, [...drawsByHour.get(hour) ?? [], heaterW]);
    await heater.setCapabilityValue('measure_power', heaterW);
    await vi.advanceTimersByTimeAsync(60_000);
    temperature += heaterW / 1000 / 60 / scenario.kwhPerDegree;
    await heater.setCapabilityValue('measure_temperature', Math.round(temperature * 100) / 100);
    await drainPending();
    const commitment = app.deferredObjectiveActivePlanRecorder?.getPlanningSnapshot().plansByDeviceId[HEATER_ID];
    if (commitment?.authority && (!scenario.preparation || commitment.authority.goals.length === 2)) {
      firstAuthority ??= commitment.authority;
    }
    if (Date.now() >= DAY_MS + 15 * 60_000) {
      earlyPlan ??= app.planService.getLatestPlanSnapshot()?.devices.find(({ id }) => id === HEATER_ID);
    }
    statuses.add(commitment?.latest?.planStatus);
  }
  const draws = (hour: number) => drawsByHour.get(hour) ?? [];
  const minutesAt = (hour: number, watts: number) => draws(hour).filter((draw) => draw === watts).length;
  return {
    temperature, statuses, firstAuthority, temperaturesByHour, earlyPlan,
    peakW: (hour: number) => Math.max(0, ...draws(hour)), minutesAt,
  };
}

describe('a Smart task heater in a period it keeps (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(DAY_MS - 10 * 60_000);
    resetMockHomey();
    setMockDrivers({});
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('meets a task and the preparation it shares a heater with by running as they need on flat prices', async () => {
    // 28 degrees at 0.75 kWh per degree is 21 kWh. Every booking is at the 1250 W step,
    // which holds 7.7 kWh by 06:00, and no cheaper period follows any of them.
    const run = await runHeaterTask({ prices: [70], startC: 35, targetC: 63, kwhPerDegree: 0.75, preparation: true });
    for (const hour of [0, 1, 2, 3]) expect(run.peakW(hour)).toBe(5000);
    expect(run.temperature).toBeGreaterThanOrEqual(63);
    expect(run.statuses).not.toContain('cannot_meet');
  }, 120_000);

  it('waits for cheaper hours with a single task that can finish later', async () => {
    const run = await runHeaterTask({
      prices: [100, 50, 50, 50, 100, 100], startC: 35, targetC: 55, kwhPerDegree: 0.4,
      preparation: false,
    }, DAY_MS + HOUR_MS);
    expect(run.peakW(0)).toBe(0);
    expect(run.earlyPlan?.reason.code).toBe(PLAN_REASON_CODES.deferredObjectiveAvoid);
  }, 120_000);

  it('gives a booked dear hour up when the task and preparation can finish later', async () => {
    const run = await runHeaterTask({
      prices: [100, 50, 50, 50, 100, 100], startC: 35, targetC: 55, kwhPerDegree: 0.4,
      preparation: { targetC: 56, hour: 5 },
    });
    const actions = run.firstAuthority?.actions;
    expect(actions?.find(({ startMs, endMs }) => startMs <= DAY_MS && DAY_MS < endMs)).toMatchObject({
      plannedAdmissionPowerKw: 1.25, target: { targetC: 56 },
    });
    expect(run.peakW(0)).toBe(0);
    expect(run.earlyPlan).toMatchObject({
      reason: { code: PLAN_REASON_CODES.deferredObjectiveAvoid },
      modePreparation: { targetC: 56, atMs: DAY_MS + 5 * HOUR_MS },
    });
    expect(run.statuses).not.toContain('cannot_meet');
    expect(run.temperaturesByHour.get(5)).toBeGreaterThanOrEqual(56);
    expect(run.temperature).toBeGreaterThanOrEqual(55);
  }, 120_000);

  it('keeps both dear periods to their booked step when the last hour can finish the task', async () => {
    // Created just after midnight: 40 degrees at 0.45 kWh per degree is 18 kWh. The cheaper 02:00
    // to 05:00 hours hold 15 kWh at 5000 W and the two dear hours book 1250 W each; the last hour
    // before ready-by covers the rest, so neither dear hour climbs.
    vi.setSystemTime(DAY_MS + 30_000);
    const run = await runHeaterTask({
      prices: DEAR_FIRST, startC: 25, targetC: 65, kwhPerDegree: 0.45, preparation: false,
    });
    expect([run.peakW(0), run.peakW(1)]).toEqual([1250, 1250]);
    for (const hour of [2, 3]) expect(run.peakW(hour)).toBe(5000);
    expect(run.temperature).toBeGreaterThanOrEqual(65);
  }, 120_000);

  it('raises a dear period when the task would otherwise miss', async () => {
    // 24 kWh: both dear bookings, the cheaper hours and the last hour at 5000 W hold 22.5 kWh.
    // The first dear hour climbs to 3750 W, the lowest step that covers the rest.
    vi.setSystemTime(DAY_MS + 30_000);
    const run = await runHeaterTask({
      prices: DEAR_FIRST, startC: 25, targetC: 65, kwhPerDegree: 0.6, preparation: false,
    });
    expect([run.peakW(0), run.peakW(1)]).toEqual([3750, 1250]);
    expect(run.minutesAt(0, 3750)).toBeGreaterThanOrEqual(45);
    for (const hour of [2, 3, 4]) expect(run.peakW(hour)).toBe(5000);
    expect(run.temperature).toBeGreaterThanOrEqual(65);
    expect(run.statuses).not.toContain('cannot_meet');
  }, 120_000);
});
