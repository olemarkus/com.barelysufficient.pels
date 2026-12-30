import { describe, expect, it, vi } from 'vitest';
import * as goalWindowOptimization from '../../lib/objectives/deferredObjectives/goalWindowOptimization';
import { allocateGoalsOnDeviceHorizon } from '../../lib/objectives/deferredObjectives/jointAllocationHorizon';
import { solveWitnessedGoalWindows } from '../../lib/objectives/deferredObjectives/jointWitnessOptimization';
import { planDeferredObjectiveHorizon } from '../../lib/objectives/deferredObjectives/horizonPlanner';
import type { DeferredObjectiveHorizonInput } from '../../lib/objectives/deferredObjectives/types';
import {
  allocateJointDeviceGoals, jointPriceCosts, type JointDeviceGoal, type JointDeviceSlice,
} from '../../lib/objectives/deferredObjectives/jointDeviceAllocation';

const HOUR = 3_600_000;
const NO_GRANTS = { budgetExempt: false, limitLowerPriority: false, pauseLowerPriority: false };
const stage = { id: 'heat', usefulPowerKw: 8, admissionPowerKw: 8 };

// A higher target needs more buffered heat. Each goal credits heat from the start of the horizon.
const goal = (goalId: string, start: number, end: number, need: number, targetC = 16 + need): JointDeviceGoal => ({
  goalId, revision: 1, targetC, startsAtMs: start * HOUR, deadlineAtMs: end * HOUR,
  reserveStartsAtMs: end * HOUR, remainingKWh: need, priority: 1, permissions: NO_GRANTS,
});
const heat = (goalId: string, start: number, end: number, targetC: number): JointDeviceGoal => (
  goal(goalId, start, end, targetC - 16, targetC)
);
const slice = (hour: number, maxUsefulKWh: number, price: number | null): JointDeviceSlice => ({
  sourceBucketId: String(hour), physicalSpanStartMs: hour * HOUR, startMs: hour * HOUR,
  endMs: (hour + 1) * HOUR, price, ordinary: { maxUsefulKWh, step: stage },
  committedKWh: 0, witnesses: [],
});

const allocated = (goals: readonly JointDeviceGoal[], slices: readonly JointDeviceSlice[]) => {
  const result = allocateJointDeviceGoals(goals, slices);
  if (result.kind !== 'allocated') throw new Error(`Expected allocation, got ${result.kind}`);
  return result;
};

const bySlice = (bookings: ReturnType<typeof allocated>['bookings'], count: number): number[] => (
  Array.from({ length: count }, (_unused, i) => bookings
    .filter(({ sourceBucketId }) => sourceBucketId === String(i))
    .reduce((total, { usefulKWh }) => total + usefulKWh, 0))
);

const QUARTERS = 96;
const EXEMPT = { ...NO_GRANTS, budgetExempt: true };

function witnessedQuarters(goals: readonly JointDeviceGoal[]): JointDeviceSlice[] {
  return Array.from({ length: QUARTERS }, (_unused, i) => ({
    ...slice(i / 4, 0.25, 1 + ((i * 7) % 5)),
    endMs: (i + 1) * HOUR / 4,
    sameRungPhysicalKWh: 2,
    witnesses: goals.map(({ goalId, revision }) => ({ goalId, revision, maxUsefulKWh: 1, step: stage, permissions: EXEMPT })),
  }));
}

function expectIndependentGrants(plan: ReturnType<typeof allocated>, goals: readonly JointDeviceGoal[]): void {
  const claimed = new Set<string>();
  for (const [index, booking] of plan.bookings.entries()) {
    if (booking.authority.kind !== 'goal') continue;
    const { authority } = booking;
    const sponsor = goals.find(({ goalId }) => goalId === authority.goal.goalId)!;
    expect(authority.goal.revision).toBe(sponsor.revision);
    expect(authority.permissions).toEqual(sponsor.permissions);
    expect(booking.startMs).toBeGreaterThanOrEqual(sponsor.startsAtMs);
    expect(booking.endMs).toBeLessThanOrEqual(sponsor.deadlineAtMs);
    expect(claimed.has(booking.sourceBucketId)).toBe(false);
    claimed.add(booking.sourceBucketId);
    const progress = plan.bookings.slice(0, index + 1).reduce((sum, { usefulKWh }) => sum + usefulKWh, 0);
    expect(progress).toBeLessThanOrEqual(sponsor.remainingKWh + 1e-8);
    expect(booking.target).toEqual({ kind: 'heating', targetC: sponsor.targetC });
  }
}

describe('joint device allocation', () => {
  it('credits one shared kWh to a goal that starts after it was delivered', () => {
    const goals = [goal('A', 0, 2, 1), goal('B', 1, 2, 1)];
    const slices = [slice(0, 1, 1), slice(1, 1, 2)];
    const plan = allocated(goals, slices);
    expect(bySlice(plan.bookings, 2)).toEqual([1, 0]);
    expect(plan.goals.map(({ creditedKWh }) => creditedKWh)).toEqual([1, 1]);
    expect(allocated(goals.slice().reverse(), slices.slice().reverse())).toEqual(plan);
  });

  it('splits shared work at a goal start inside one price interval', () => {
    const plan = allocated([goal('A', 0, 1, 1), goal('B', 0.5, 1, 2)], [slice(0, 2, 1)]);
    expect(plan.bookings).toMatchObject([
      { startMs: 0, usefulKWh: 1, target: { kind: 'heating', targetC: 17 } },
      { startMs: 0.5 * HOUR, usefulKWh: 1, target: { kind: 'heating', targetC: 18 } },
    ]);
    expect(plan.goals.map(({ shortfallKWh }) => shortfallKWh)).toEqual([0, 0]);
  });

  it('locks each ranked goal and then its primary window before price', () => {
    const first = { ...goal('A', 0, 2, 1), reserveStartsAtMs: HOUR };
    const plan = allocated([first, goal('B', 1, 2, 2)], [slice(0, 1, 10), slice(1, 1, 1)]);
    expect(bySlice(plan.bookings, 2)).toEqual([1, 1]);
    expect(plan.goals.map(({ usesDeadlineReserve }) => usesDeadlineReserve)).toEqual([false, false]);
  });

  it('carries heat once and gives a future goal no pre-start authority', () => {
    const power = [slice(0, 7, 1), slice(1, 4, 4), slice(2, 4, 7)];
    const early = heat('A', 0, 2, 19);
    const later = heat('B', 0, 3, 23);
    const shared = allocated([early, later], power);
    expect(bySlice(shared.bookings, 3)).toEqual([7, 0, 0]);
    expect(shared.bookings[0]?.target).toEqual({ kind: 'heating', targetC: 23 });
    const staggered = allocated([early, { ...later, startsAtMs: HOUR }], power);
    expect(bySlice(staggered.bookings, 3)).toEqual([3, 4, 0]);
    expect(staggered.bookings[0]?.target).toEqual({ kind: 'heating', targetC: 19 });
  });

  it('heats to 22 °C with one goal grant, then reaches 24 °C on ordinary capacity', () => {
    const permissions = { ...NO_GRANTS, budgetExempt: true };
    const user = { ...heat('user', 0, 1, 22), permissions, priority: 0 };
    const prepare = heat('prepare', 0, 1, 24);
    const plan = allocated([user, prepare], [{
      ...slice(0, 2, 1), sameRungPhysicalKWh: 8,
      witnesses: [{ goalId: user.goalId, revision: 1, maxUsefulKWh: 6, step: stage, permissions }],
    }]);
    expect(plan.bookings).toMatchObject([
      { startMs: 0, endMs: 0.75 * HOUR, usefulKWh: 6, target: { kind: 'heating', targetC: 22 },
        authority: { kind: 'goal', goal: { goalId: 'user' }, permissions } },
      { startMs: 0.75 * HOUR, endMs: HOUR, usefulKWh: 2, target: { kind: 'heating', targetC: 24 },
        authority: { kind: 'ordinary' } },
    ]);
    expect(plan.goals.map(({ shortfallKWh }) => shortfallKWh)).toEqual([0, 0]);
  });

  it('uses the supplied ordinary room through the latest included deadline', () => {
    const ordinary: DeferredObjectiveHorizonInput = {
      nowMs: 0, powerLimit: { kind: 'unlimited' }, steps: [stage], commitment: { kind: 'uncommitted' },
      objective: {
        id: 'device', kind: 'energy', enforcement: 'soft', fullyReserved: true, lowerRankedReserve: () => 0,
        continuousHeating: 'off',
        deadlineAtMs: HOUR, deadlineMarginMs: 0, energyNeededKWh: 1,
      },
      buckets: [0, 1].map((hour) => ({
        room: { kind: 'unbounded' },
        id: String(hour), sourceBucketId: String(hour),
        startMs: hour * HOUR, endMs: (hour + 1) * HOUR, price: 5, maxUsefulEnergyKWh: 1,
      })),
    };
    const { result: plan } = allocateGoalsOnDeviceHorizon(ordinary, [
      { heating: 'off', goal: goal('A', 0, 1, 1), plan: planDeferredObjectiveHorizon(ordinary) },
      { heating: 'off', goal: goal('B', 1, 2, 2), plan: planDeferredObjectiveHorizon({
        ...ordinary, objective: { ...ordinary.objective, deadlineAtMs: 2 * HOUR },
      }) },
    ]);
    expect(plan).toMatchObject({
      kind: 'allocated',
      bookings: [{ startMs: 0, usefulKWh: 1 }, { startMs: HOUR, usefulKWh: 1 }],
      goals: [{ shortfallKWh: 0 }, { shortfallKWh: 0 }],
    });
  });

  it('uses the ordinary policy cap and a real standalone plan to bound a thermal witness', () => {
    const user = { ...heat('user', 0, 1, 22), permissions: { ...NO_GRANTS, budgetExempt: true }, priority: 0 };
    const prepare = heat('prepare', 0, 1, 24);
    const ordinary: DeferredObjectiveHorizonInput = {
      nowMs: 0, powerLimit: { kind: 'unlimited' }, steps: [stage], commitment: { kind: 'uncommitted' },
      objective: {
        id: 'device', kind: 'temperature', enforcement: 'soft', fullyReserved: true, lowerRankedReserve: () => 0,
        continuousHeating: 'off',
        deadlineAtMs: HOUR, deadlineMarginMs: 0, energyNeededKWh: 8,
      },
      buckets: [{
        room: { kind: 'unbounded' },
        id: 'house', sourceBucketId: 'native', physicalSpanStartMs: 0, startMs: 0, endMs: HOUR,
        price: 5, maxUsefulEnergyKWh: 2,
      }],
    };
    const { result: plan } = allocateGoalsOnDeviceHorizon(ordinary, [
      { heating: 'off', goal: prepare, plan: planDeferredObjectiveHorizon(ordinary) },
      { heating: 'off', goal: user, plan: planDeferredObjectiveHorizon({
        ...ordinary, objective: { ...ordinary.objective, energyNeededKWh: 6 },
        buckets: ordinary.buckets.map((bucket) => ({ ...bucket, maxUsefulEnergyKWh: undefined })),
      }) },
    ]);
    expect(plan).toMatchObject({
      kind: 'allocated',
      bookings: [
        { usefulKWh: 6, endMs: 0.75 * HOUR, target: { targetC: 22 }, authority: { kind: 'goal' } },
        { usefulKWh: 2, startMs: 0.75 * HOUR, target: { targetC: 24 }, authority: { kind: 'ordinary' } },
      ],
    });
  });

  it.each(['limitLowerPriority', 'pauseLowerPriority'] as const)(
    'keeps one budget share when a thermal witness only grants %s', (permission) => {
      const permissions = { ...NO_GRANTS, [permission]: true };
      const user = { ...heat('user', 0, 1, 22), permissions, priority: 0 };
      const prepare = heat('prepare', 0, 1, 24);
      const plan = allocated([user, prepare], [{
        ...slice(0, 2, 1), sameRungPhysicalKWh: 8,
        witnesses: [{ goalId: user.goalId, revision: 1, maxUsefulKWh: 2, step: stage, permissions }],
      }]);
      expect(plan.bookings).toMatchObject([{ usefulKWh: 2, authority: { kind: 'ordinary' } }]);
    },
  );

  it('withdraws a privileged forecast amount once earlier heating reaches its ceiling', () => {
    const permissions = { ...NO_GRANTS, budgetExempt: true };
    const user = { ...heat('user', 0, 2, 22), permissions, priority: 0 };
    const earlier = heat('first', 0, 1, 22);
    const later = heat('last', 0, 3, 24);
    const slices = [slice(0, 6, 2), {
      ...slice(1, 0, 1), sameRungPhysicalKWh: 8,
      witnesses: [{ goalId: user.goalId, revision: 1, maxUsefulKWh: 6, step: stage, permissions }],
    }, slice(2, 2, 3)];
    const plan = allocated([user, earlier, later], slices);
    expect(bySlice(plan.bookings, 3)).toEqual([6, 0, 2]);
    expect(plan.bookings.every(({ authority }) => authority.kind === 'ordinary')).toBe(true);
    expect(allocated([later, earlier, user], slices.slice().reverse())).toEqual(plan);
  });

  it('uses the smaller higher-temperature witness after the lower target is satisfied', () => {
    const permissions = { ...NO_GRANTS, budgetExempt: true };
    const early = heat('early', 0, 1, 17);
    const low = { ...heat('low', 0, 2, 17), permissions };
    const high = { ...heat('high', 0, 2, 17.75), permissions };
    const power = [slice(0, 1, 2), {
      ...slice(1, 0, 1),
      witnesses: [
        { goalId: low.goalId, revision: 1, maxUsefulKWh: 1, step: stage, permissions },
        { goalId: high.goalId, revision: 1, maxUsefulKWh: 0.75, step: stage, permissions },
      ],
    }];
    const plan = allocated([early, low, high], power);

    expect(bySlice(plan.bookings, 2)).toEqual([1, 0.75]);
    expect(plan.bookings.at(-1)).toMatchObject({
      target: { kind: 'heating', targetC: 17.75 }, authority: { kind: 'goal', goal: { goalId: 'high' } },
    });
    expect(plan.goals.every(({ shortfallKWh }) => shortfallKWh === 0)).toBe(true);
    expect(allocated([high, low, early], [power[0]!, { ...power[1]!, witnesses: power[1]!.witnesses.slice().reverse() }]))
      .toEqual(plan);
  });

  it.each(['same interval', 'later interval'])('withdraws a completed goal grant in the %s', (placement) => {
    const permissions = { ...NO_GRANTS, budgetExempt: true };
    // The same target, so the grant cannot first heat to a lower one.
    const source = { ...goal('A', 0, 2, 1, 18), permissions };
    const sibling = { ...goal('B', 0, 2, 2), priority: 0 };
    const witness = { goalId: source.goalId, revision: 1, step: stage, permissions };
    const power = placement === 'same interval' ? [{
      ...slice(0, 1, 1), witnesses: [{ ...witness, maxUsefulKWh: 2 }],
    }] : [slice(0, 1, 1), {
      ...slice(1, 0, 2), witnesses: [{ ...witness, maxUsefulKWh: 1 }],
    }];

    const plan = allocated([source, sibling], power);
    expect(plan.bookings).toMatchObject([{ usefulKWh: 1, authority: { kind: 'ordinary' } }]);
    expect(plan.goals.find(({ goalId }) => goalId === 'B')?.shortfallKWh).toBe(1);
  });

  it('uses another witness whose own goal still has work', () => {
    const budget = { ...NO_GRANTS, budgetExempt: true };
    const limit = { ...NO_GRANTS, limitLowerPriority: true };
    const completed = { ...goal('A', 0, 2, 1), permissions: budget, priority: 0 };
    const available = { ...goal('B', 0, 2, 2), permissions: limit, priority: 1 };
    const plan = allocated([completed, available], [slice(0, 1, 1), {
      ...slice(1, 0, 2), witnesses: [
        { goalId: 'A', revision: 1, maxUsefulKWh: 1, step: stage, permissions: budget },
        { goalId: 'B', revision: 1, maxUsefulKWh: 1, step: stage, permissions: limit },
      ],
    }]);
    expect(plan.bookings.at(-1)?.authority).toEqual({ kind: 'goal', goal: { goalId: 'B', revision: 1 }, permissions: limit });
    expect(plan.goals.every(({ shortfallKWh }) => shortfallKWh === 0)).toBe(true);
  });

  it.each([2, 3])('keeps %i overlapping thermal proofs usable across 96 native intervals', (goalCount) => {
    const goals = Array.from({ length: goalCount }, (_unused, i) => ({
      ...goal(String(i), 0, 24, 0.3 * QUARTERS * (i + 1)), priority: i, permissions: EXEMPT,
    }));
    const slices = witnessedQuarters(goals);
    const solve = vi.spyOn(goalWindowOptimization, 'optimizeGoalWindows');
    try {
      const plan = allocated(goals, slices);
      expect(solve.mock.calls.length).toBeLessThanOrEqual(4);
      expect(plan.goals.every(({ shortfallKWh }) => shortfallKWh < 1e-8)).toBe(true);
      expectIndependentGrants(plan, goals);
      expect(allocated(goals.slice().reverse(), slices.slice().reverse())).toEqual(plan);
    } finally {
      solve.mockRestore();
    }
  });

  it.each([0.45, 0.6])('bounds competing thermal grants while preparing for %f kWh per quarter', (rate) => {
    const sponsors = [0.2, 0.4].map((share, i): JointDeviceGoal => ({
      ...heat(String(i), 0, 24, 20 + i * 2), remainingKWh: share * QUARTERS, priority: i, permissions: EXEMPT,
    }));
    const preparation = { ...heat('preparation', 0, 24, 24), remainingKWh: rate * QUARTERS, priority: 2 };
    const goals = [...sponsors, preparation];
    const slices = witnessedQuarters(sponsors);
    const plan = allocated(goals, slices);
    expectIndependentGrants(plan, goals);
    expect(plan.goals[0]?.shortfallKWh).toBeCloseTo(0);
    expect(plan.goals[1]?.shortfallKWh).toBeCloseTo(0);
    if (rate === 0.45) {
      expect(plan.goals[2]?.shortfallKWh).toBeCloseTo(0);
    } else {
      expect(plan.optimality).toBe('bounded');
      expect(plan.goals[2]?.shortfallKWh).toBeCloseTo(2.7);
    }
    const ordinary = allocated(goals, slices.map((entry) => ({ ...entry, witnesses: [] })));
    expect(plan.goals[2]!.creditedKWh).toBeGreaterThan(ordinary.goals[2]!.creditedKWh);
  });

  it('books a different rung as one complete witness without adding ordinary room', () => {
    const permissions = { ...NO_GRANTS, limitLowerPriority: true };
    const sponsor = { ...goal('A', 0, 1, 2), permissions };
    const sibling = goal('B', 0, 1, 3);
    const ordinary = { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 };
    const higher = { id: 'high', usefulPowerKw: 2, admissionPowerKw: 2 };
    const plan = allocated([sponsor, sibling], [{
      ...slice(0, 1, 1), ordinary: { maxUsefulKWh: 1, step: ordinary },
      witnesses: [{ goalId: 'A', revision: 1, maxUsefulKWh: 2, step: higher, permissions }],
    }]);

    expect(plan.bookings).toMatchObject([
      { startMs: 0, endMs: HOUR, usefulKWh: 2, step: higher, authority: { kind: 'goal', goal: { goalId: 'A' } } },
    ]);
    expect(plan.goals.find(({ goalId }) => goalId === 'B')?.shortfallKWh).toBe(1);
  });

  it('retains the feasible witnesses after an early thermal proof becomes unusable', () => {
    const permissions = { ...NO_GRANTS, budgetExempt: true };
    const ceilings = [0.25, 0.75, 1, 1.25, 1.5, 1.75, 2];
    const witnessed = ceilings.map((ceiling, index) => ({
      ...heat(String(index), 0, 8, 16 + ceiling), permissions,
    }));
    const power = [slice(0, 0.5, 1), ...witnessed.map((goal, index) => ({
      ...slice(index + 1, 0, 2),
      witnesses: [{ goalId: goal.goalId, revision: 1, maxUsefulKWh: 0.25, step: stage, permissions }],
    }))];
    const plan = allocated([
      { ...heat('high', 0, 8, 19), priority: 0 },
      { ...heat('early', 0, 1, 16.5), priority: 1 },
      ...witnessed,
    ], power);
    expect(bySlice(plan.bookings, 8)).toEqual([0.5, 0, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25]);
    expect(plan.goals.find(({ goalId }) => goalId === 'high')?.creditedKWh).toBe(2);
  });

  it('reports an unsupported horizon when the required witness alternatives exceed its search bound', () => {
    const permissions = { ...NO_GRANTS, budgetExempt: true };
    const witnessed = Array.from({ length: 65 }, (_unused, i) => ({
      ...heat(String(i), 0, 2, 16 + (i + 1) / 100), permissions,
    }));
    const power = [slice(0, 1, 1), {
      ...slice(1, 0, 2),
      witnesses: witnessed.map(({ goalId }) => ({ goalId, revision: 1, maxUsefulKWh: 0.5, step: stage, permissions })),
    }];
    expect(allocateJointDeviceGoals([heat('high', 0, 2, 19), ...witnessed], power)).toEqual({
      kind: 'unsupported', reason: 'witness_states',
    });
  });

  it('proves eight falling thermal envelopes with ordinary work in one solve', () => {
    const high = { ...heat('early high', 0, 3, 20), permissions: EXEMPT };
    const lower = [19, 18, 17].map((targetC, index) => heat(`later ${index}`, 3 + index, 4 + index, targetC));
    const windows = [0, 1, 2, 3, 4, 5].map((hour): JointDeviceSlice => ({
      ...slice(hour, 2, 1),
      witnesses: hour < 3
        ? [{ goalId: high.goalId, revision: 1, maxUsefulKWh: 4, step: stage, permissions: EXEMPT }] : [],
    }));
    const solve = vi.spyOn(goalWindowOptimization, 'optimizeGoalWindows');
    try {
      const plan = allocated([high, ...lower], windows);
      expect(solve).toHaveBeenCalledTimes(1);
      expect(plan.optimality).toBe('exact');
      expect(bySlice(plan.bookings, 6)).toEqual([2, 2, 0, 0, 0, 0]);
      expect(plan.bookings.every(({ authority }) => authority.kind === 'ordinary')).toBe(true);
      expect(plan.goals.map(({ shortfallKWh }) => shortfallKWh)).toEqual([0, 0, 0, 0]);
    } finally {
      solve.mockRestore();
    }
  });

  it.each([{ falls: 2, calls: 4 }, { falls: 6, calls: 1 }])(
    'proves the ordinary 36-hour thermal plan with $falls falling targets in $calls solves', ({ falls, calls }) => {
      const goals = [
        ...Array.from({ length: falls }, (_unused, i) => heat(`mode ${i}`, 0, i + 1, 23 - i)),
        heat('user', 0, 36, 17),
      ];
      const slices = Array.from({ length: 144 }, (_unused, i) => ({
        ...slice(i / 4, 2, 1 + i % 7), endMs: (i + 1) * HOUR / 4,
      }));
      const solve = vi.spyOn(goalWindowOptimization, 'optimizeGoalWindows');
      try {
        const plan = allocated(goals, slices);
        expect(solve).toHaveBeenCalledTimes(calls);
        expect(plan.optimality).toBe('exact');
        expect(plan.goals.every(({ shortfallKWh }) => shortfallKWh === 0)).toBe(true);
        expect(plan.bookings.every(({ endMs }) => endMs <= HOUR)).toBe(true);
      } finally {
        solve.mockRestore();
      }
    },
  );

  it('keeps a verified bounded schedule when shared thermal bounds permit too much, even after numeric retries', () => {
    const goals = [heat('early hot', 0, 1, 20), heat('lower', 0, 2, 19), heat('lowest', 0, 3, 18),
      heat('idle', 0, 4, 17), heat('later hot', 4, 36, 22)];
    const slices = Array.from({ length: 144 }, (_unused, i) => ({
      ...slice(i / 4, 2, i >= 4 && i < 16 ? 1 : 5), endMs: (i + 1) * HOUR / 4,
    }));
    const original = goalWindowOptimization.optimizeGoalWindows;
    const solve = vi.spyOn(goalWindowOptimization, 'optimizeGoalWindows');
    try {
      const plan = allocated(goals, slices);
      expect(solve).toHaveBeenCalledTimes(4);
      expect(plan.optimality).toBe('bounded');
      expect(plan.goals.every(({ shortfallKWh }) => shortfallKWh === 0)).toBe(true);
      expect(plan.bookings.every(({ startMs }) => startMs < HOUR || startMs >= 4 * HOUR)).toBe(true);
      let attempts = 0;
      solve.mockClear();
      solve.mockImplementation((...args) => {
        attempts += 1;
        return attempts === 2 || attempts === 3 ? undefined : original(...args);
      });
      const recovered = allocated(goals, slices);
      expect(recovered.optimality).toBe('bounded');
      expect(recovered.bookings.every(({ authority }) => authority.kind === 'ordinary')).toBe(true);
      expect(solve).toHaveBeenCalledTimes(6);
    } finally {
      solve.mockRestore();
    }
  });

  it('shares the program limit across falling thermal ceilings and witness choices', () => {
    const permissions = { ...NO_GRANTS, budgetExempt: true };
    const high = { ...heat('high', 0, 1, 23), permissions };
    const lower = [22, 21, 20, 19, 18, 17].map((targetC, index) => (
      heat(String(index), index + 1, index + 2, targetC)
    ));
    const windows = [{
      ...slice(0, 6, 1),
      witnesses: [{ goalId: 'high', revision: 1, maxUsefulKWh: 7, step: stage, permissions }],
    }, ...lower.map((_goal, index) => slice(index + 1, 1, 2))];

    expect(allocateJointDeviceGoals([high, ...lower], windows)).toEqual({
      kind: 'unsupported', reason: 'witness_states',
    });
  });

  it('does not impose a lower deadline target on heat already carried from a higher one', () => {
    const plan = allocated([
      heat('high now', 0, 1, 23),
      heat('lower later', 0, 2, 19),
    ], [slice(0, 7, 8), slice(1, 8, 1)]);
    expect(bySlice(plan.bookings, 2)).toEqual([7, 0]);
    expect(plan.goals.map(({ shortfallKWh }) => shortfallKWh)).toEqual([0, 0]);
  });

  it('ranks negative, zero and missing prices without creating extra work', () => {
    const slices = [slice(0, 1, 0), slice(1, 1, null), slice(2, 1, -8)];
    expect(bySlice(allocated([goal('A', 0, 3, 1), goal('B', 0, 3, 1)], slices).bookings, 3)).toEqual([0, 0, 1]);
    expect(bySlice(allocated([goal('A', 0, 3, 2.5), goal('B', 0, 3, 1)], slices).bookings, 3)).toEqual([1, 0.5, 1]);
    expect(jointPriceCosts([{ price: null }, { price: 0 }, { price: -8 }])).toEqual([3, 2, 1]);
  });

  it('uses a common anchor for the joint price bands', () => {
    const a = goal('A', 0, 2, 1);
    const b = goal('B', 2, 3, 2);
    expect(jointPriceCosts([{ price: 103 }, { price: 100 }, { price: 97 }])).toEqual([2, 2, 1]);
    const plan = allocated([a, b], [slice(0, 1, 103), slice(1, 1, 100), slice(2, 1, 97)]);
    expect(bySlice(plan.bookings, 3)).toEqual([1, 0, 1]);
  });

  it('prefers a compatible committed amount without making it mandatory energy', () => {
    const plan = allocated([goal('A', 0, 3, 1), goal('B', 0, 3, 1)], [
      { ...slice(0, 1, 3), committedKWh: 1 },
      { ...slice(1, 1, 4), committedKWh: 1 },
      slice(2, 1, 1),
    ]);
    expect(bySlice(plan.bookings, 3)).toEqual([1, 0, 0]);
  });

  it('keeps preferred progress before reserve ahead of compatible saved energy', () => {
    const a = { ...goal('A', 0, 2, 1), reserveStartsAtMs: HOUR };
    const result = allocated([a, goal('B', 0, 2, 1)], [
      slice(0, 1, 8), { ...slice(1, 1, 1), committedKWh: 1 },
    ]);
    expect(bySlice(result.bookings, 2)).toEqual([1, 0]);
  });

  it('requires one witness for every privilege and books non-overlapping physical spans', () => {
    const first: JointDeviceGoal = { ...goal('A', 0, 1, 2), permissions: { ...NO_GRANTS, budgetExempt: true } };
    const second: JointDeviceGoal = { ...goal('B', 0, 1, 2), permissions: { ...NO_GRANTS, limitLowerPriority: true } };
    const both = { ...NO_GRANTS, budgetExempt: true, limitLowerPriority: true };
    const halfSpeed = { id: 'heat', usefulPowerKw: 2, admissionPowerKw: 3 };
    const jointly = {
      ...slice(0, 1, 1), ordinary: { step: halfSpeed, maxUsefulKWh: 1 },
      witnesses: [{ goalId: 'A', revision: 1, permissions: both, maxUsefulKWh: 2, step: halfSpeed }],
    };
    expect(bySlice(allocated([first, second], [jointly]).bookings, 1)).toEqual([1]);
    const authorized = { ...first, permissions: both };
    const plan = allocated([authorized, second], [jointly]);
    expect(plan.bookings).toMatchObject([
      { startMs: 0, endMs: HOUR / 2, usefulKWh: 1, authority: { kind: 'ordinary' } },
      { startMs: HOUR / 2, endMs: HOUR, usefulKWh: 1, authority: { kind: 'goal',
        goal: { goalId: 'A', revision: 1 }, permissions: both,
      } },
    ]);
    expect(plan.goals.map(({ creditedKWh }) => creditedKWh)).toEqual([2, 2]);
  });
});

type SmallWindow = { start: number; end: number; reserve: number; need: number };

// Heat counts from the start of the horizon, also for a goal that starts later.
const heatBy = (amounts: readonly number[], to: number): number => amounts.slice(0, to).reduce((a, b) => a + b, 0);

const score = (amounts: readonly number[], windows: readonly SmallWindow[]): number[] => [
  ...windows.map(({ end, need }) => -Math.min(need, heatBy(amounts, end))),
  ...windows.map(({ reserve, need }) => -Math.min(need, heatBy(amounts, reserve))),
  amounts[0]! + 3 * amounts[1]! + 2 * amounts[2]!,
  amounts.reduce((a, b) => a + b, 0),
];

/** The highest target among the goals covering an hour caps the heat carried to its end.
 * After that cap falls, a run of hours may instead stay idle. */
function withinThermalCeilings(amounts: readonly number[], windows: readonly SmallWindow[]): boolean {
  const ceilings = amounts.map((_amount, hour) => Math.max(0, ...windows
    .filter(({ start, end }) => start <= hour && hour < end).map(({ need }) => need)));
  if (amounts.some((amount, hour) => amount > 0 && ceilings[hour] === 0)) return false;
  let highest = 0;
  for (let start = 0; start < amounts.length;) {
    const ceiling = ceilings[start]!;
    let end = start + 1;
    while (end < amounts.length && ceilings[end] === ceiling) end += 1;
    const idle = amounts.slice(start, end).every((amount) => amount === 0);
    if (ceiling > 0 && heatBy(amounts, end) > ceiling && (ceiling >= highest || !idle)) return false;
    highest = Math.max(highest, ceiling);
    start = end;
  }
  return true;
}

const compareScore = (left: readonly number[], right: readonly number[]): number => (
  left.map((value, i) => value - right[i]!).find((diff) => diff !== 0) ?? 0
);

it('matches exhaustive integer plans for small thermal windows, reserves and capacities', () => {
  const starts = [0, 1, 2];
  const windows = starts.flatMap((start) => (
    [1, 2, 3].filter((end) => end > start).map((end) => ({ start, end }))
  ));
  // Interval difference constraints with integer bounds have integer vertices.
  // Exhausting the eight binary slice choices compares against a full optimum.
  for (const a of windows) {
    for (const b of windows) {
      for (const need of [1, 2]) {
        const first = { ...a, need, reserve: a.end - 1 };
        const second = { ...b, need: 1, reserve: b.end };
        const goals = [first, second].map(({ start, end, reserve, need: kWh }, i) => ({
          ...goal(String(i), start, end, kWh), priority: i, reserveStartsAtMs: reserve * HOUR,
        }));
        for (let mask = 0; mask < 8; mask += 1) {
          const capacities = starts.map((i) => (mask >> i) & 1);
          const slices = capacities.map((cap, i) => slice(i, cap, [1, 3, 2][i]!));
          const candidates = Array.from({ length: 8 }, (_unused, bits) => starts.map((i) => (bits >> i) & 1));
          const expected = candidates
            .filter((amounts) => amounts.every((value, i) => value <= capacities[i]!)
              && withinThermalCeilings(amounts, [first, second]))
            .map((amounts) => score(amounts, [first, second])).sort(compareScore)[0]!;
          const { bookings } = allocated(goals, slices);
          expect(score(bySlice(bookings, 3), [first, second])).toEqual(expected);
        }
      }
    }
  }
});

describe('staged witness programme budget', () => {
  it.each([
    { envelopes: 1, tranches: 96, failure: 'none', calls: 3 },
    { envelopes: 4, tranches: 96, failure: 'none', calls: 3 },
    { envelopes: 4, tranches: 96, failure: 'all', calls: 6 },
    { envelopes: 7, tranches: 6, failure: 'none', calls: 16 },
    { envelopes: 8, tranches: 6, failure: 'none', calls: 3 },
    { envelopes: 16, tranches: 6, failure: 'none', calls: 3 },
    { envelopes: 16, tranches: 96, failure: 'first', calls: 3 },
    { envelopes: 17, tranches: 6, failure: 'none', calls: 0 },
  ])('bounds $envelopes thermal envelopes with $tranches tranches and numerical failure $failure',
    ({ envelopes, tranches, failure, calls }) => {
      const capacities = [0.25, 1, 1, 0.25, 1, 1, ...Array<number>(tranches - 6).fill(0)];
      const windows = [{ start: 0, end: tranches, reserveStart: tranches, needKWh: 2.5 }];
      const costs = [capacities.map((_, i) => Number(i % 3 !== 0)), capacities.map((_, i) => i + 1)];
      const slices = [0, 3].map((start) => ({
        start, end: start + 3, capacityKWh: 1.25,
        ordinary: { start, end: start + 1 },
        witnesses: [0.25, 3].map((limit, index) => ({
          start: start + 1 + index, end: start + 2 + index, sliceCapacityKWh: 1.25, wholeRung: false,
          goalCeiling: { from: 0, to: start + 2 + index, limit },
        })),
      }));
      const thermalEnvelopes = Array.from({ length: envelopes }, () => []);
      const solve = vi.spyOn(goalWindowOptimization, 'optimizeGoalWindows');
      if (failure === 'first') solve.mockImplementationOnce(() => undefined);
      if (failure === 'all') solve.mockImplementation(() => undefined);
      try {
        const result = solveWitnessedGoalWindows(capacities, windows, thermalEnvelopes, costs, slices);
        expect(solve).toHaveBeenCalledTimes(calls);
        if (envelopes > 16) {
          expect(result).toBe('witness_states');
        } else if (failure === 'all') {
          expect(result).toBeUndefined();
        } else {
          expect(result).toMatchObject({
            prefix: [0, 0.25, 0.25, 1.25, 1.5, 1.5, 2.5, ...Array<number>(tranches - 6).fill(2.5)],
            optimality: 'bounded',
          });
        }
      } finally {
        solve.mockRestore();
      }
    });
});
