import { allocationContextFixture } from '../helpers/activePlanFixtures';
import { describe, expect, it } from 'vitest';
import type {
  DeferredObjectiveActivePlanV1, DeferredObjectiveActivePlanRevisionV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { readDeviceAuthority } from '../../lib/objectives/deferredObjectives/activePlanAuthority';
import {
  actionHours, actionSegments, bindDeviceAuthority, planningGoalKey,
} from '../../lib/objectives/deferredObjectives/deviceCommitment';
import {
  planGroupedDeviceGoals, type DeviceGoalPortfolio, type GroupedPlanningGoal,
} from '../../lib/objectives/deferredObjectives/groupedDevicePlanning';
import { groupedStandingPreparationEnd } from '../../lib/objectives/deferredObjectives/groupedAdmission';
import type { DeferredAdmissionDecision } from '../../lib/objectives/deferredObjectives/admission';
import type { CurrentDeviceAction } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import { NO_TASK_PERMISSIONS } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
import { partialDouble } from '../helpers/partialDouble';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 14, 17);
const exempt = { ...NO_TASK_PERMISSIONS, budgetExempt: true };

function goal(
  id: string, need: number, targetC?: number, startsAtMs = NOW,
): GroupedPlanningGoal {
  const user = id === 'user';
  const base = {
    enabled: true, enforcement: 'soft' as const, deadlineAtMs: NOW + HOUR,
    goalIdentity: { version: 1 as const, id, revision: 3, startsAtMs },
    ...(user ? { rescue: { exemptFromBudget: 'always' as const } } : {}),
  };
  return {
    task: partialDouble<GroupedPlanningGoal['task']>({
      deviceId: 'device', priority: 1, chargingContinuity: { kind: 'off' },
      objective: targetC === undefined
        ? { ...base, kind: 'energy', targetEnergyKWh: need }
        : { ...base, kind: 'temperature', targetTemperatureC: targetC },
      higherRankedLoadAccountedFor: true, lowerRankedPowerKw: 0,
      rescuePermissions: user ? exempt : NO_TASK_PERMISSIONS,
    }),
    profileEnergy: partialDouble<GroupedPlanningGoal['profileEnergy']>({
      reasonCode: null, energyNeededKWh: need, energyExpectedKWh: need,
    }),
    ...(targetC === undefined ? {} : { direction: 'increasing' }),
    ...(user ? { historyRunId: 'user-run' } : {}),
  };
}

const portfolio = (goals: GroupedPlanningGoal[], budget = 2): DeviceGoalPortfolio => ({
  context: allocationContextFixture('shared-context'), goals,
  steps: [{ id: 'heat', usefulPowerKw: 8, admissionPowerKw: 8 }],
  horizonInputs: {
    nowMs: NOW, priceOptimizationEnabled: true,
    priceHorizon: [{ startMs: NOW, endMs: NOW + HOUR, price: 2, moneyPrice: 2 }],
    budgetOverlays: [{ startMs: NOW, backgroundKWh: 0, grossBackgroundKWh: 0, controlledShareKWh: budget }],
    powerLimits: capacityOnlyPowerLimits(10), hasSolarProduction: false,
    higherPriorityReservations: [], higherPriorityUnbookedPowerKw: 0,
  },
});

function allocate(input: DeviceGoalPortfolio) {
  const result = planGroupedDeviceGoals(input);
  if (result.kind !== 'allocated') throw new Error(JSON.stringify(result));
  return result;
}

describe('fresh grouped planning', () => {
  it('keeps the single-goal exemption at 22 °C and buys the remaining 2 kWh once at ordinary cost', () => {
    const user = goal('user', 6, 22);
    const preparation = goal('preparation', 8, 24);
    const result = allocate(portfolio([user, preparation]));
    expect(allocate(portfolio([preparation, user]))).toEqual(result);
    // Replaying the exact draw subspans as preferences must not split a grant twice.
    expect(allocate({ ...portfolio([user, preparation]), commitment: actionHours(result.allocation) })).toEqual(result);
    expect(result.allocation.goals).toEqual([
      planningGoalKey(preparation.task.objective), planningGoalKey(user.task.objective),
    ]);
    expect(result.allocation.actions).toMatchObject([
      { startMs: NOW, endMs: NOW + 0.75 * HOUR, plannedKWh: 6, sponsor: 1, permissions: exempt,
        target: { kind: 'temperature', targetC: 22 } },
      { startMs: NOW + 0.75 * HOUR, endMs: NOW + HOUR, plannedKWh: 2, permissions: NO_TASK_PERMISSIONS,
        target: { kind: 'temperature', targetC: 24 } },
    ]);
    expect(result.allocation.actions[1]).not.toHaveProperty('sponsor');
    expect(result.goals).toMatchObject([
      { goalId: 'preparation', actionIndices: [0, 1], shortfallKWh: 0 },
      { goalId: 'user', historyRunId: 'user-run', revision: 3, shortfallKWh: 0 },
    ]);
    expect(result.goals[0]).not.toHaveProperty('historyRunId');
  });

  it('preserves actual cooling setpoints and rejects incompatible directions', () => {
    const user = { ...goal('user', 6, 22), direction: 'decreasing' as const };
    const prepare = goal('prepare', 8, 20);
    const result = allocate(portfolio([user, { ...prepare, direction: 'decreasing' }]));
    expect(result.allocation.actions).toMatchObject([
      { plannedKWh: 6, sponsor: 1, target: { targetC: 22 } },
      { plannedKWh: 2, target: { targetC: 20 } },
    ]);
    expect(planGroupedDeviceGoals(portfolio([user, prepare]))).toEqual({
      kind: 'unsupported', reason: 'thermal_direction',
    });
  });

  it('limits energy grants to their actual window, even with an earlier commitment', () => {
    const late = goal('user', 2, undefined, NOW + HOUR / 2);
    const input = portfolio([late, goal('other', 8)], 0);
    const result = allocate({
      ...input, commitment: [{ startsAtMs: NOW, endsAtMs: NOW + HOUR, plannedKWh: 8 }],
    });
    expect(result.allocation.actions).toMatchObject([
      { startMs: NOW + HOUR / 2, plannedKWh: 2, permissions: exempt, target: { kind: 'energy' } },
    ]);
    expect(result.goals).toMatchObject([
      { goalId: 'other', creditedKWh: 2, shortfallKWh: 6, actionIndices: [0] },
      { goalId: 'user', creditedKWh: 2, shortfallKWh: 0, actionIndices: [0] },
    ]);
  });

  it('never pairs one goal’s budget grant with a sibling’s permission to use a higher rung', () => {
    const budget = goal('user', 8);
    const boost = goal('boost', 8);
    const input = portfolio([
      { ...budget, task: { ...budget.task, lowerRankedPowerKw: null } },
      { ...boost, task: {
        ...boost.task, lowerRankedPowerKw: null,
        objective: { ...boost.task.objective, rescue: { limitLowerPriorityDevices: 'always' } },
        rescuePermissions: { ...NO_TASK_PERMISSIONS, limitLowerPriority: true },
      } },
    ]);
    const result = allocate({
      ...input, steps: [{ id: 'low', admissionPowerKw: 2, usefulPowerKw: 2 }, ...input.steps],
    });
    expect(result.allocation.actions).toMatchObject([
      { plannedKWh: 2, stepId: 'low', permissions: NO_TASK_PERMISSIONS },
    ]);
    expect(result.goals.map(({ shortfallKWh }) => shortfallKWh)).toEqual([6, 6]);
  });

  it('credits an overlapping energy span to two goals without a pre-start credit', () => {
    const late = goal('later', 4, undefined, NOW + HOUR / 2);
    const result = allocate(portfolio([goal('early', 8), late], 8));
    expect(result.allocation.actions).toMatchObject([{ plannedKWh: 4 }, { plannedKWh: 4 }]);
    expect(result.goals).toMatchObject([
      { goalId: 'early', creditedKWh: 8, actionIndices: [0, 1] },
      { goalId: 'later', creditedKWh: 4, actionIndices: [1] },
    ]);
  });

  it('round-trips the exact bound and rejects a different sponsor, grant set or target', () => {
    const { allocation } = allocate(portfolio([goal('user', 6, 22), goal('prepare', 8, 24)]));
    const latest = partialDouble<DeferredObjectiveActivePlanRevisionV1>({
      revision: 2, revisedAtMs: NOW, allocationContext: allocation.context,
      hours: actionHours(allocation), reservationSegments: actionSegments(allocation),
    });
    const plan = partialDouble<DeferredObjectiveActivePlanV1>({
      deviceId: 'device', deadlineAtMs: NOW + HOUR, latest, commitment: { committedAtMs: NOW, hours: latest.hours },
    });
    const stored = bindDeviceAuthority('device', latest, allocation)!;
    expect(readDeviceAuthority(stored, plan)).toEqual(stored);
    for (const change of [
      { sponsor: 0 }, { permissions: { ...exempt, limitLowerPriority: true } },
      { target: { kind: 'temperature', targetC: 24 } }, { permissions: undefined }, { sponsor: undefined },
    ]) {
      const actions = [{ ...stored.actions[0], ...change }, stored.actions[1]];
      expect(readDeviceAuthority({ ...stored, actions }, plan)).toBeUndefined();
    }
  });
});

it('bounds standing preparation by the exact ordinary action and never authorizes a sponsored action', () => {
  const preparation = { scheduleId: 'home', mode: 'Home', at: '18:00', atMs: NOW + HOUR, targetC: 24 };
  const decision: DeferredAdmissionDecision = {
    kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false,
    modePreparationTemperature: { kind: 'claimed', target: preparation },
  };
  const action: CurrentDeviceAction = {
    sourceBucketId: 'period', startMs: NOW, endMs: NOW + HOUR / 2,
    plannedKWh: 1, plannedAdmissionPowerKw: 2, stepId: 'heat',
    target: { kind: 'temperature', targetC: 24 }, permissions: NO_TASK_PERMISSIONS,
  };
  expect(groupedStandingPreparationEnd(action, decision)).toBe(action.endMs);
  expect(groupedStandingPreparationEnd({ ...action, sponsor: 0 }, decision)).toBeUndefined();
  expect(groupedStandingPreparationEnd({ ...action, permissions: exempt }, decision)).toBeUndefined();
  expect(groupedStandingPreparationEnd({ ...action, target: { kind: 'temperature', targetC: 22 } }, decision))
    .toBeUndefined();
});
