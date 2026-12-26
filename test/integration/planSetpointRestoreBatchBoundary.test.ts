import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import type { MeteredPlanInputDevice } from '../../lib/plan/planTypes';
import { isTemperaturePlanDevice } from '../../lib/plan/planTemperatureDevice';
import { buildExecutableSteppedLoadIntent } from '../utils/executionDecisionFixture';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { buildPlanInputDevice } from '../utils/planTestUtils';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { fixtureTemperatureSetpoints, fixtureModeRead } from '../helpers/temperatureSetpointsFixture';
import { withCapacityPace } from '../helpers/capacityPaceFixture';
import { configuredHardCap } from '../helpers/configuredHardCap';
import { withGridImportLimit } from '../helpers/powerLimitSettings';

const NOW_MS = Date.UTC(2026, 0, 15, 12, 30);
const LIMITED_TARGET = 19;
const REQUESTED_TARGET = 22;
const SETTINGS = {
  capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' as const }, limitKw: 20, marginKw: 0.2, periodMinutes: 60 as const,
};
const LIMIT = { action: 'set_temperature' as const, temperature: LIMITED_TARGET };

const pump = (priority: number, currentTarget = LIMITED_TARGET, on = true, targetOnly = false) => buildPlanInputDevice({
  id: 'pump', name: 'Pump', deviceType: 'temperature', priority,
  binaryCapabilityId: targetOnly ? undefined : 'onoff',
  ...(targetOnly ? {} : { binaryControl: { on } }),
  currentTarget, currentTemperature: 21,
  targets: [{ id: 'target_temperature', value: currentTarget, unit: '°C', min: 5, max: 30, step: 0.5 }],
  currentDrawKw: on ? 1 : 0, expectedPowerKw: on ? 1 : 6, shedBehavior: LIMIT,
});
const direct = (priority: number) => buildPlanInputDevice({
  id: `direct-${priority}`, name: `Direct ${priority}`, deviceType: 'onoff', priority,
  binaryCapabilityId: 'onoff', binaryControl: { on: false }, currentDrawKw: 0, expectedPowerKw: 0.5,
});

async function recoveryPlan(
  devices: MeteredPlanInputDevice[], paceKw = 10, previouslyShed = true, gridImportLimitKw: number | null = null,
) {
  const state = createPlanEngineState();
  state.shedDecisions.lastPlannedDeviceIds = new Set(devices.map(({ id }) => id));
  if (previouslyShed) state.shedDecisions.lastPlannedShedIds = new Set(devices.map(({ id }) => id));
  else state.shedDecisions.lastPlannedKeptIds = new Set(devices.map(({ id }) => id));
  const temperatureIds = new Set(devices.filter(isTemperaturePlanDevice).map(({ id }) => id));
  const getShedBehavior = (id: string) => temperatureIds.has(id) ? LIMIT : { action: 'turn_off' as const };
  const settings = withGridImportLimit(SETTINGS, gridImportLimitKw);
  const builder = new PlanBuilder({
    ...planBuilderWiring(),
    capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
    getCapacitySettings: () => configuredHardCap(settings),
    // The meter sees the pump's 1 kW, or a 1 kW background while a pump is OFF.
    getPowerTracker: () => withCapacityPace({ lastTimestamp: Date.now(), lastPowerW: 1000 }, settings, paceKw),
    getShedBehavior,
    prepareTemperatureSetpoints: fixtureTemperatureSetpoints({
      getShedBehavior,
      modes: fixtureModeRead({ Home: Object.fromEntries([...temperatureIds].map((id) => [id, REQUESTED_TARGET])) }),
    }),
  }, state);
  return builder.buildDevicePlanSnapshot(devices);
}

describe('setpoint raises share the restore batch through the full plan', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });
  afterEach(() => vi.useRealTimers());

  const keptIds = (plan: Awaited<ReturnType<typeof recoveryPlan>>) => plan.devices
    .filter(({ plannedState }) => plannedState === 'keep').map(({ id }) => id).sort();
  const plannedTargetOf = (plan: Awaited<ReturnType<typeof recoveryPlan>>) => {
    const planned = plan.devices.find(({ id }) => id === 'pump');
    if (!planned || !isTemperaturePlanDevice(planned)) throw new Error('missing temperature pump');
    return planned.plannedTarget;
  };

  describe.each([
    { kind: 'a pump with a switch', targetOnly: false },
    { kind: 'a thermostat without a switch', targetOnly: true },
  ])('$kind', ({ targetOnly }) => {
    const ranked = (pumpRank: number, ranks: number[]) => ranks.map((rank) => (
      rank === pumpRank ? pump(rank, LIMITED_TARGET, true, targetOnly) : direct(rank)
    ));

    it.each([1, 2, 3])('resumes with two relays in one cycle from rank %s', async (pumpRank) => {
      for (const reverse of [false, true]) {
        const devices = ranked(pumpRank, [1, 2, 3]);
        const plan = await recoveryPlan(reverse ? devices.reverse() : devices);
        expect(keptIds(plan)).toEqual(devices.map(({ id }) => id).sort());
        expect(plannedTargetOf(plan)).toBe(REQUESTED_TARGET);
      }
    });

    it.each([1, 2, 3, 4])('takes one of the three batch slots at rank %s of four', async (pumpRank) => {
      const plan = await recoveryPlan(ranked(pumpRank, [1, 2, 3, 4]).reverse());
      const lastId = pumpRank === 4 ? 'pump' : 'direct-4';
      expect(plan.devices.filter(({ plannedState }) => plannedState === 'shed').map(({ id }) => id)).toEqual([lastId]);
      expect(plannedTargetOf(plan)).toBe(pumpRank === 4 ? LIMITED_TARGET : REQUESTED_TARGET);
    });

    it.each([
      // 1.5 kW of room fits one restore; half of it does not fit a second.
      { limit: 'half the room', paceKw: 2.5, gridLimitKw: null },
      { limit: 'one device per cycle with grid control on', paceKw: 10, gridLimitKw: 15 },
    ])('keeps to $limit in priority order', async ({ paceKw, gridLimitKw }) => {
      for (const pumpRank of [1, 2]) {
        const plan = await recoveryPlan(ranked(pumpRank, [1, 2]).reverse(), paceKw, true, gridLimitKw);
        expect(keptIds(plan)).toEqual([pumpRank === 1 ? 'pump' : 'direct-1']);
        expect(plannedTargetOf(plan)).toBe(pumpRank === 1 ? REQUESTED_TARGET : LIMITED_TARGET);
      }
    });
  });

  it.each([LIMITED_TARGET, REQUESTED_TARGET])('still prices a real OFF start whose current target is %s', async (currentTarget) => {
    // 19 C represents the unchanged setpoint policy; 22 C also covers a pump
    // turned OFF under turn_off before its owner selected a setpoint limit.
    const rejected = await recoveryPlan([pump(1, currentTarget, false)], 2);
    expect(rejected.devices[0]).toMatchObject({
      plannedState: 'shed', reason: { code: 'insufficient_headroom', needKw: 6.6 },
    });
    const admitted = await recoveryPlan([pump(1, currentTarget, false)], 9);
    expect(admitted.devices[0].plannedState).toBe('keep');
  });

  it.each([
    { previouslyShed: true, paceKw: 3.5, gridLimitKw: null },
    { previouslyShed: false, paceKw: 3.5, gridLimitKw: null },
    { previouslyShed: false, paceKw: 10, gridLimitKw: 15 },
  ])('keeps an ON temperature/stepped device on its priced rung path ($previouslyShed, grid $gridLimitKw kW)', async ({
    previouslyShed, paceKw, gridLimitKw,
  }) => {
    const hybrid = buildPlanInputDevice({
      id: 'hybrid', name: 'Hybrid', priority: 1, deviceType: 'temperature',
      binaryCapabilityId: 'onoff', binaryControl: { on: true },
      currentDrawKw: 1, expectedPowerKw: 1, planningPowerKw: 1,
      currentTarget: LIMITED_TARGET, currentTemperature: 21,
      targets: [{ id: 'target_temperature', value: LIMITED_TARGET, unit: '°C', min: 5, max: 30, step: 0.5 }],
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0 }, { id: 'low', planningPowerW: 1000 },
          { id: 'mid', planningPowerW: 2000 }, { id: 'max', planningPowerW: 6000 },
        ],
      },
      selectedStepId: 'low', desiredStepId: 'max', shedBehavior: LIMIT,
    });
    // Capacity-only cases have 2.5 kW of room. With grid control on, the full 5 kW rise
    // fits, but the concurrent setpoint raise limits the electrical increase to one rung.
    const plan = await recoveryPlan([hybrid], paceKw, previouslyShed, gridLimitKw);
    const planned = plan.devices[0];
    expect(planned).toMatchObject({ desiredStepId: 'mid', reason: { code: 'restore_need', needKw: 1.2 } });
    expect(buildExecutableSteppedLoadIntent(planned)?.desired.stepId).toBe('mid');
  });
});
