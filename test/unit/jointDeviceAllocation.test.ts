import { describe, expect, it } from 'vitest';
import { allocateGoalsOnDeviceHorizon } from '../../lib/objectives/deferredObjectives/jointAllocationHorizon';
import { planDeferredObjectiveHorizon } from '../../lib/objectives/deferredObjectives/horizonPlanner';
import type { DeferredObjectiveHorizonInput } from '../../lib/objectives/deferredObjectives/types';
import {
  allocateJointDeviceGoals, jointPriceCosts, type JointDeviceGoal, type JointDeviceSlice,
} from '../../lib/objectives/deferredObjectives/jointDeviceAllocation';

const HOUR = 3_600_000;
const NO_GRANTS = { budgetExempt: false, limitLowerPriority: false, pauseLowerPriority: false };
const stage = { id: 'heat', usefulPowerKw: 8, admissionPowerKw: 8 };

const goal = (goalId: string, start: number, end: number, need: number): JointDeviceGoal => ({
  goalId, revision: 1, kind: 'energy', startsAtMs: start * HOUR, deadlineAtMs: end * HOUR,
  reserveStartsAtMs: end * HOUR, remainingKWh: need, priority: 1, permissions: NO_GRANTS,
});
const heat = (goalId: string, start: number, end: number, targetC: number): JointDeviceGoal => ({
  ...goal(goalId, start, end, targetC - 16), kind: 'heating', targetC,
});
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

describe('joint device allocation', () => {
  it('uses the single shared kWh a per-goal cheapest-first fill would miss', () => {
    const goals = [goal('A', 0, 2, 1), goal('B', 1, 2, 1)];
    const slices = [slice(0, 1, 1), slice(1, 1, 2)];
    const plan = allocated(goals, slices);
    expect(bySlice(plan.bookings, 2)).toEqual([0, 1]);
    expect(plan.goals.map(({ creditedKWh }) => creditedKWh)).toEqual([1, 1]);
    expect(allocated(goals.slice().reverse(), slices.slice().reverse())).toEqual(plan);
  });

  it('clips shared work when a goal starts inside one price interval', () => {
    const plan = allocated([goal('A', 0, 1, 1), goal('B', 0.5, 1, 1)], [slice(0, 2, 1)]);
    expect(plan.bookings).toMatchObject([{ startMs: 0.5 * HOUR, usefulKWh: 1 }]);
    expect(plan.goals.map(({ creditedKWh }) => creditedKWh)).toEqual([1, 1]);
  });

  it('locks each ranked goal and then its primary window before price', () => {
    const first = { ...goal('A', 0, 2, 1), reserveStartsAtMs: HOUR };
    const plan = allocated([first, goal('B', 1, 2, 1)], [slice(0, 1, 10), slice(1, 1, 1)]);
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

  it('uses the ordinary policy cap and a real standalone plan to bound a thermal witness', () => {
    const user = { ...heat('user', 0, 1, 22), permissions: { ...NO_GRANTS, budgetExempt: true }, priority: 0 };
    const prepare = heat('prepare', 0, 1, 24);
    const ordinary: DeferredObjectiveHorizonInput = {
      nowMs: 0, powerLimit: { kind: 'unlimited' }, steps: [stage], commitment: { kind: 'uncommitted' },
      objective: {
        id: 'device', kind: 'temperature', enforcement: 'soft', fullyReserved: true, lowerRankedReserveKw: 0,
        deadlineAtMs: HOUR, deadlineMarginMs: 0, energyNeededKWh: 8,
      },
      buckets: [{
        id: 'house', sourceBucketId: 'native', physicalSpanStartMs: 0, startMs: 0, endMs: HOUR,
        price: 5, maxUsefulEnergyKWh: 2,
      }],
    };
    const plan = allocateGoalsOnDeviceHorizon(ordinary, [
      { goal: prepare, plan: planDeferredObjectiveHorizon(ordinary) },
      { goal: user, plan: planDeferredObjectiveHorizon({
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
    const b = goal('B', 2, 3, 1);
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

const score = (amounts: readonly number[], windows: readonly SmallWindow[]): number[] => [
  ...windows.map(({ start, end, need }) => -Math.min(need, amounts.slice(start, end).reduce((a, b) => a + b, 0))),
  ...windows.map(({ start, reserve, need }) => -Math.min(need, amounts.slice(start, reserve).reduce((a, b) => a + b, 0))),
  amounts[0]! + 3 * amounts[1]! + 2 * amounts[2]!,
  amounts.reduce((a, b) => a + b, 0),
];

const compareScore = (left: readonly number[], right: readonly number[]): number => (
  left.map((value, i) => value - right[i]!).find((diff) => diff !== 0) ?? 0
);

it('matches exhaustive integer plans for small cumulative windows, reserves and capacities', () => {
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
            .filter((amounts) => amounts.every((value, i) => value <= capacities[i]!))
            .map((amounts) => score(amounts, [first, second])).sort(compareScore)[0]!;
          const { bookings } = allocated(goals, slices);
          expect(score(bySlice(bookings, 3), [first, second])).toEqual(expected);
        }
      }
    }
  }
});
