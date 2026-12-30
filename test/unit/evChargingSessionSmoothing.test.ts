import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import type { DeferredObjectiveActivePlanRevisionV1, DeferredObjectivePlanInterval } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { planDeferredObjectiveHorizon } from '../../lib/objectives/deferredObjectives/horizonPlanner';
import { buildHoursFromHorizonPlan, resolveCoordinatedScheduleUpdate }
  from '../../lib/objectives/deferredObjectives/activePlanSchedule';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import { carryMergedCommitmentFields } from '../../lib/objectives/deferredObjectives/activePlanRevisionBuild';
import { inactiveTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { partialDouble } from '../helpers/partialDouble';
import type { ChargingContinuityAllowance } from '../../lib/objectives/deferredObjectives/priorityAllocation';
import { smoothEvChargingPlan } from '../../lib/objectives/deferredObjectives/evChargingSessionSmoothing';
import type {
  DeferredObjectiveHorizonBucket,
  DeferredObjectiveHorizonInput,
  DeferredObjectiveHorizonPlan,
  DeferredObjectiveStep,
} from '../../lib/objectives/deferredObjectives/types';

const START_MS = Date.UTC(2026, 10, 14, 0);
const QUARTER_MS = 15 * 60_000;
const HOUR_MS = 4 * QUARTER_MS;

const AUTOMATIC: ChargingContinuityAllowance = { kind: 'automatic', costDisplay: { unit: 'kr', divisor: 1 } };

const manual = (maxExtraCostPerBreak: number): ChargingContinuityAllowance => ({
  kind: 'manual', maxExtraCostPerBreak, costDisplay: { unit: 'kr', divisor: 1 },
});
const STEPS: DeferredObjectiveStep[] = [
  { id: 'off', usefulPowerKw: 0, admissionPowerKw: 0 },
  { id: 'charge', usefulPowerKw: 2, admissionPowerKw: 2 },
];

const scenario = (
  prices: readonly number[],
  options: {
    energyKWh?: number;
    moneyPrices?: readonly number[];
    steps?: DeferredObjectiveStep[];
    bucketOverrides?: Readonly<Record<number, Partial<DeferredObjectiveHorizonBucket>>>;
    deadlineMarginMs?: number;
    fullyReserved?: boolean;
    durationMs?: number;
    nowMs?: number;
  } = {},
) => {
  const steps = options.steps ?? STEPS;
  const durationMs = options.durationMs ?? QUARTER_MS;
  const priceHorizon: PriceHorizonEntry[] = prices.map((price, index) => ({
    startMs: START_MS + index * durationMs,
    endMs: START_MS + (index + 1) * durationMs,
    price,
    moneyPrice: options.moneyPrices?.[index] ?? price,
  }));
  const input: DeferredObjectiveHorizonInput = {
    nowMs: options.nowMs ?? START_MS,
    objective: {
      id: 'ev-energy-task', kind: 'energy', enforcement: 'soft',
      energyNeededKWh: options.energyKWh ?? 1,
      deadlineAtMs: START_MS + prices.length * durationMs,
      deadlineMarginMs: options.deadlineMarginMs ?? 0,
      fullyReserved: options.fullyReserved ?? false,
      continuousHeating: 'off', lowerRankedReserve: () => 0,
    },
    steps,
    buckets: priceHorizon.map(({ startMs, endMs, price }, index) => {
      const id = new Date(startMs).toISOString();
      return { id, sourceBucketId: id, startMs, endMs, price, room: { kind: 'unbounded' }, ...options.bucketOverrides?.[index] };
    }),
    powerLimit: { kind: 'limited', admissionCeilingKw: null },
    commitment: { kind: 'uncommitted' },
  };
  const plan = planDeferredObjectiveHorizon(input);
  return {
    plan, steps, priceHorizon, input,
    smooth: (commitment?: DeferredObjectivePlanInterval[], allowance: ChargingContinuityAllowance = AUTOMATIC) => (
      smoothEvChargingPlan(plan, steps, priceHorizon, commitment, allowance)
    ),
  };
};

const energy = (plan: DeferredObjectiveHorizonPlan): number => plan.plannedBuckets.reduce(
  (sum, bucket) => sum + bucket.plannedUsefulEnergyKWh, 0,
);

const runCount = (plan: DeferredObjectiveHorizonPlan): number => {
  let runs = 0;
  let previousEnd: number | undefined;
  for (const bucket of plan.plannedBuckets.filter((candidate) => candidate.plannedUsefulEnergyKWh > 0)) {
    if (previousEnd !== bucket.startMs) runs += 1;
    previousEnd = bucket.endMs;
  }
  return runs;
};

const bookedQuarters = (plan: DeferredObjectiveHorizonPlan): number[] => plan.plannedBuckets
  .filter((bucket) => bucket.booked)
  .map((bucket) => (bucket.startMs - START_MS) / QUARTER_MS);

const cost = (
  plan: DeferredObjectiveHorizonPlan,
  prices: readonly PriceHorizonEntry[],
  field: 'price' | 'moneyPrice',
): number => plan.plannedBuckets.reduce((sum, bucket) => {
  const period = prices.find((candidate) => candidate.startMs <= bucket.startMs && candidate.endMs >= bucket.endMs);
  if (!period) throw new Error('Fixture price coverage is incomplete');
  return sum + bucket.plannedUsefulEnergyKWh * period[field];
}, 0);

describe('EV scheduled charging session smoothing', () => {
  it('joins four booked hours into a four-hour block when the hourly price premium fits', () => {
    const fixture = scenario([10, 1, 0.99, 1.2, 1, 1], { durationMs: HOUR_MS, energyKWh: 8 });
    const smoothed = fixture.smooth(undefined, manual(0.4));
    expect(bookedQuarters(fixture.plan)).toEqual([4, 8, 16, 20]);
    expect(bookedQuarters(smoothed)).toEqual([4, 8, 12, 16]);
    expect(energy(smoothed)).toBe(8);
    expect(smoothed.chargingContinuity?.extraCost).toBeCloseTo(0.4, 12);
    expect(smoothed.chargingContinuity).toMatchObject({ breaksAvoided: 1, priceUnit: 'kr' });
  });

  it('keeps two hourly runs when the extra cost exceeds the manual allowance', () => {
    const fixture = scenario([10, 1, 0.99, 1.2, 1, 1], { durationMs: HOUR_MS, energyKWh: 8 });
    const unchanged = fixture.smooth(undefined, manual(0.39));
    expect(bookedQuarters(unchanged)).toEqual([4, 8, 16, 20]);
    expect(runCount(unchanged)).toBe(2);
    expect(unchanged.chargingContinuity).toBeUndefined();
  });

  it('keeps the planner rung when the supplied physical ladder is not sorted', () => {
    const fixture = scenario([1, 1.08, 1], {
      steps: [{ id: 'fast', usefulPowerKw: 4, admissionPowerKw: 4 }, ...STEPS],
    });
    expect(fixture.smooth().currentBucket?.expectedStepId).toBe('charge');
  });

  it('moves delivery into a short gap, removes the cheap donor booking and conserves energy', () => {
    const fixture = scenario([1, 1.08, 1]);
    const original = structuredClone(fixture.plan);
    const smoothed = fixture.smooth();

    expect(bookedQuarters(fixture.plan)).toEqual([0, 2]);
    expect(bookedQuarters(smoothed)).toEqual([0, 1]);
    expect(runCount(smoothed)).toBe(1);
    expect(energy(smoothed)).toBeCloseTo(energy(fixture.plan), 12);
    expect(smoothed.plannedUsefulEnergyKWh).toBe(fixture.plan.plannedUsefulEnergyKWh);
    expect(smoothed.plannedBuckets.filter((bucket) => bucket.booked).every((bucket) => bucket.keepCharging)).toBe(true);
    expect(smoothed.plannedBuckets[2]?.plannedAdmissionPowerKw ?? 0).toBe(0);
    expect(fixture.plan).toEqual(original);
  });

  it('takes donor energy from the tail without creating a hole in its remaining run', () => {
    const fixture = scenario([1, 1.08, 1, 1], { energyKWh: 1.5 });
    const smoothed = fixture.smooth();

    expect(bookedQuarters(smoothed)).toEqual([0, 1, 2]);
    expect(energy(smoothed)).toBeCloseTo(1.5, 12);
    expect(smoothed.plannedBuckets[3]?.plannedUsefulEnergyKWh).toBe(0);
  });

  it('preserves unrelated opportunistic zero-energy bookings', () => {
    const fixture = scenario([1, 1.08, 1, 10, 0.5], {
      bucketOverrides: { 4: { maxUsefulEnergyKWh: 0 } },
    });
    expect(fixture.plan.plannedBuckets[4]).toMatchObject({ booked: true, plannedUsefulEnergyKWh: 0 });
    const smoothed = fixture.smooth();
    expect(bookedQuarters(smoothed)).toEqual([0, 1, 4]);
    expect(smoothed.plannedBuckets[4]).toEqual(fixture.plan.plannedBuckets[4]);
  });

  it('supports a multi-rung charger when the booked runs use the same rung', () => {
    const fixture = scenario([1, 1.08, 1], {
      steps: [...STEPS, { id: 'fast', usefulPowerKw: 4, admissionPowerKw: 4 }],
    });
    expect(bookedQuarters(fixture.smooth())).toEqual([0, 1]);
  });

  it('values an Automatic break at 1 kWh of the original energy-weighted money price', () => {
    const fixture = scenario([1, 2.99, 1], { energyKWh: 1 });
    expect(runCount(fixture.smooth())).toBe(1);
    const tooDear = scenario([1, 3.01, 1], { energyKWh: 1 });
    expect(tooDear.smooth()).toBe(tooDear.plan);
  });

  it.each([
    { prices: [1, 1.08, 1], moneyPrices: [1, 2, 1] },
    { prices: [1, 1.12, 1], moneyPrices: [1, 1.01, 1] },
  ])('enforces both import-money and solar-adjusted planning cost bounds: %j', (options) => {
    const fixture = scenario(options.prices, { moneyPrices: options.moneyPrices });
    expect(fixture.smooth(undefined, manual(0.05))).toEqual(fixture.plan);
  });

  it.each([[0, 0.01, 0], [-1, -0.92, -1]])(
    'does not spend extra money against a zero or negative baseline: %j', (...prices) => {
      const fixture = scenario(prices);
      expect(fixture.smooth()).toEqual(fixture.plan);
    },
  );

  it('can bridge without spending against a negative base if both costs fall', () => {
    const fixture = scenario([1, 2, 1], { moneyPrices: [-1, -2, -1] });
    const [first, gap, last] = fixture.plan.plannedBuckets;
    if (!first || !gap || !last) throw new Error('Missing fixture buckets');
    const plan = { ...fixture.plan, plannedBuckets: [first, { ...gap, price: 0 }, last] };
    const joined = smoothEvChargingPlan(plan, fixture.steps, fixture.priceHorizon, undefined, AUTOMATIC);
    expect(bookedQuarters(joined)).toEqual([0, 1]);
    expect(joined.chargingContinuity?.extraCost).toBeCloseTo(-0.5, 12);
  });

  it('compares a manual kr allowance with native øre prices', () => {
    const fixture = scenario([100, 120, 100]);
    const allowance = (maxExtraCostPerBreak: number): ChargingContinuityAllowance => ({
      kind: 'manual', maxExtraCostPerBreak, costDisplay: { unit: 'kr', divisor: 100 },
    });
    expect(fixture.smooth(undefined, allowance(0.09))).toBe(fixture.plan);
    expect(fixture.smooth(undefined, allowance(0.10)).chargingContinuity).toEqual({
      breaksAvoided: 1, extraCost: 0.10, priceUnit: 'kr',
    });
  });

  it('enforces the combined price premium against the original bookings', () => {
    // Either pair can join for 0.12. A three-interval run needs 0.47,
    // which exceeds the combined 0.32 allowed for two breaks.
    const prices = [1, 1.24, 1.7, 1, 1.24, 1.7, 1];
    const allowance = manual(0.16);
    for (const pairPrices of [prices.slice(0, 4), prices.slice(3)]) {
      const pair = scenario(pairPrices, { nowMs: START_MS - 1 });
      expect(runCount(pair.plan)).toBe(2);
      const joined = pair.smooth(undefined, allowance);
      expect(runCount(joined)).toBe(1);
      expect(joined.chargingContinuity?.extraCost).toBeCloseTo(0.12, 12);
    }
    const fixture = scenario(prices, { energyKWh: 1.5, nowMs: START_MS - 1 });
    const smoothed = fixture.smooth(undefined, allowance);
    expect(runCount(smoothed)).toBe(2);
    expect(bookedQuarters(smoothed)).toEqual([0, 1, 6]);
    expect(energy(smoothed)).toBeCloseTo(energy(fixture.plan), 12);
    expect(cost(smoothed, fixture.priceHorizon, 'moneyPrice') - cost(fixture.plan, fixture.priceHorizon, 'moneyPrice'))
      .toBeCloseTo(0.12, 12);
    const both = fixture.smooth(undefined, manual(0.4));
    expect(runCount(both)).toBe(1);
    expect(both.chargingContinuity?.breaksAvoided).toBe(2);
  });

  it('retains the original plan when a gap price is unavailable', () => {
    const fixture = scenario([1, 1.08, 1]);
    const missingGap = fixture.priceHorizon.filter((_, index) => index !== 1);
    expect(smoothEvChargingPlan(fixture.plan, fixture.steps, missingGap, undefined, AUTOMATIC)).toEqual(fixture.plan);
  });

  it('slides across a three-hour gap when the donor cannot supply a bridge', () => {
    const fixture = scenario([1, 2, 4, 4, 1], { durationMs: HOUR_MS, energyKWh: 4, nowMs: START_MS - 1 });
    expect(bookedQuarters(fixture.plan)).toEqual([0, 16]);
    const joined = fixture.smooth(undefined, manual(2));
    expect(bookedQuarters(joined)).toEqual([0, 4]);
    expect(joined.chargingContinuity?.extraCost).toBeCloseTo(2, 12);
  });

  it('does not slide or move energy into the current hour', () => {
    const fixture = scenario([1, 2, 4, 4, 1], { durationMs: HOUR_MS, energyKWh: 4 });
    expect(fixture.smooth(undefined, manual(20))).toBe(fixture.plan);
  });

  it('joins the main booking while keeping a separate departure tail intact', () => {
    const fixture = scenario([1, 1.08, 1, 9, 1], { energyKWh: 1.5 });
    const tail = fixture.plan.plannedBuckets[4];
    expect(tail?.plannedUsefulEnergyKWh).toBe(0.5);
    const plan: DeferredObjectiveHorizonPlan = { ...fixture.plan,
      departureTail: { kind: 'scheduled', startsAtMs: START_MS + 4 * QUARTER_MS, targetBeforePercent: 75 } };
    const smoothed = smoothEvChargingPlan(plan, fixture.steps, fixture.priceHorizon, undefined, AUTOMATIC);

    expect(bookedQuarters(smoothed)).toEqual([0, 1, 4]);
    expect(smoothed.plannedBuckets[4]).toBe(tail);
    expect(smoothed.chargingContinuity?.breaksAvoided).toBe(1);
  });

  it('keeps the schedule if joining the main booking would only move a break before the tail', () => {
    const fixture = scenario([1, 1.08, 1, 1], { energyKWh: 1.5 });
    const plan: DeferredObjectiveHorizonPlan = { ...fixture.plan,
      departureTail: { kind: 'scheduled', startsAtMs: START_MS + 3 * QUARTER_MS, targetBeforePercent: 75 } };
    expect(smoothEvChargingPlan(plan, fixture.steps, fixture.priceHorizon, undefined, AUTOMATIC)).toBe(plan);
  });

  it('keeps two future runs when the gap has less house capacity than the charging step needs', () => {
    const prices = [1, 1.08, 1];
    const nowMs = START_MS - 1;
    const allowance = manual(1);
    expect(runCount(scenario(prices, { nowMs }).smooth(undefined, allowance))).toBe(1);
    const fixture = scenario(prices, { nowMs, bucketOverrides: { 1: { room: { kind: 'forecast', kw: 1 } } } });

    expect(fixture.plan.plannedBuckets[1]).toMatchObject({
      current: false, availableStepId: 'charge', usefulEnergyCapacityKWh: 0.25,
    });
    const unchanged = fixture.smooth(undefined, allowance);
    expect(runCount(unchanged)).toBe(2);
    expect(bookedQuarters(unchanged)).toEqual([0, 2]);
  });

  it('does not join runs that reserve different charging rungs', () => {
    const fixture = scenario([1, 1.08, 1], {
      energyKWh: 1.5,
      fullyReserved: true,
      steps: [...STEPS, { id: 'fast', usefulPowerKw: 4, admissionPowerKw: 4 }],
      bucketOverrides: {
        0: { room: { kind: 'forecast', kw: 2 } }, 1: { room: { kind: 'forecast', kw: 2 } }, 2: { room: { kind: 'forecast', kw: 4 } },
      },
    });
    expect(fixture.smooth()).toEqual(fixture.plan);
  });

  it('leaves an incomplete or deadline-reserve allocation alone', () => {
    const incomplete = scenario([1, 1.08, 1], { energyKWh: 2 });
    expect(incomplete.plan.unplannedUsefulEnergyKWh).toBeGreaterThan(0);
    expect(incomplete.smooth()).toEqual(incomplete.plan);

    const reserve = scenario([1, 1.08, 1], { deadlineMarginMs: QUARTER_MS, energyKWh: 1.5 });
    expect(reserve.plan.usesDeadlineReserve).toBe(true);
    expect(reserve.smooth()).toEqual(reserve.plan);
  });

  it('does not redistribute an existing commitment', () => {
    const fixture = scenario([1, 1.08, 1]);
    const commitment = fixture.plan.plannedBuckets.filter((bucket) => bucket.booked).map((bucket) => ({
      startsAtMs: bucket.startMs, endsAtMs: bucket.endMs, plannedKWh: bucket.plannedUsefulEnergyKWh,
    }));
    expect(fixture.smooth(commitment)).toEqual(fixture.plan);
  });

  describe('energy added to a saved plan', () => {
    const HELD = [0, 1];
    const grown = (prices: readonly number[], options: {
      heldOffsets?: readonly number[]; energyKWh?: number; nowMs?: number; allowance?: ChargingContinuityAllowance;
    } = {}) => {
      const fixture = scenario(prices, {
        energyKWh: options.energyKWh ?? 1.5, ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
      });
      const commitment = (options.heldOffsets ?? HELD).map((offset): DeferredObjectivePlanInterval => ({
        startsAtMs: START_MS + offset * QUARTER_MS, endsAtMs: START_MS + (offset + 1) * QUARTER_MS, plannedKWh: 0.5,
      }));
      const replanned = planDeferredObjectiveHorizon({
        ...fixture.input, commitment: { kind: 'committed', hours: commitment },
      });
      const plan = smoothEvChargingPlan(
        replanned, fixture.steps, fixture.priceHorizon, commitment, options.allowance ?? AUTOMATIC,
      );
      return { commitment, replanned, plan };
    };
    const BEFORE = START_MS - 1;

    it.each([
      ['before the run starts', BEFORE],
      ['while the run is in progress', START_MS],
    ])('joins the run %s', (_when, nowMs) => {
      const { commitment, replanned, plan } = grown([1, 1, 1.2, 1.2, 1.1], { nowMs });
      expect(bookedQuarters(replanned)).toEqual([0, 1, 4]);
      expect(bookedQuarters(plan)).toEqual([0, 1, 2]);
      expect(energy(plan)).toBeCloseTo(1.5, 12);
      expect(plan.chargingContinuity?.breaksAvoided).toBe(1);

      // The recorder keeps the saved quarters and marks them as part of the run.
      const evaluation = inactiveTaskEvaluation('ev', START_MS + 5 * QUARTER_MS, 60);
      evaluation.planning = { kind: 'allocated', plan };
      const { effectiveHours } = resolveCoordinatedScheduleUpdate(
        partialDouble<DeferredObjectiveDiagnostic>({ evaluation }), false, commitment,
        partialDouble<DeferredObjectiveActivePlanRevisionV1>({ hours: commitment }),
        buildHoursFromHorizonPlan(evaluation) ?? [], nowMs, false,
      );
      expect(effectiveHours.map((hour) => [
        (hour.startsAtMs - START_MS) / QUARTER_MS, hour.plannedKWh, hour.keepCharging,
      ])).toEqual([[0, 0.5, true], [1, 0.5, true], [2, 0.5, true]]);
    });

    it('reports a later join on top of the ones the saved plan already holds', () => {
      const revision = (breaksAvoided: number, extraCost: number) => (
        partialDouble<DeferredObjectiveActivePlanRevisionV1>({
          hours: [], chargingContinuity: { breaksAvoided, extraCost, priceUnit: 'kr' },
        })
      );
      expect(carryMergedCommitmentFields(revision(1, 0.25), revision(2, 0.5), false).chargingContinuity)
        .toEqual({ breaksAvoided: 3, extraCost: 0.75, priceUnit: 'kr' });
      expect(carryMergedCommitmentFields(revision(1, 0.25), revision(2, 0.5), true).chargingContinuity)
        .toEqual({ breaksAvoided: 1, extraCost: 0.25, priceUnit: 'kr' });
    });

    it('joins the front of a later run', () => {
      const { plan } = grown([1, 9, 1.1, 1.05, 1.05], { heldOffsets: [3, 4], nowMs: BEFORE });
      expect(bookedQuarters(plan)).toEqual([2, 3, 4]);
    });

    it('never empties a saved quarter to close a break', () => {
      // The cheap saved quarter at the end stays, so one break remains.
      const { plan } = grown([1, 1.1, 1.1, 1.1, 1.1, 1], { heldOffsets: [0, 5], nowMs: BEFORE });
      expect(bookedQuarters(plan)).toEqual(expect.arrayContaining([0, 5]));
      expect(energy(plan)).toBeCloseTo(1.5, 12);
    });

    it('keeps the cheap quarter when joining costs more than the allowance', () => {
      const { plan } = grown([1, 1, 4, 4, 1.1], { nowMs: BEFORE, allowance: manual(0.1) });
      expect(bookedQuarters(plan)).toEqual([0, 1, 4]);
    });

    it('joins a first booking as a fresh plan does when the saved plan held none', () => {
      const prices = [1, 1.08, 1];
      const { plan } = grown(prices, { heldOffsets: [], energyKWh: 1 });
      expect(bookedQuarters(plan)).toEqual(bookedQuarters(scenario(prices).smooth()));
      expect(runCount(plan)).toBe(1);
    });
  });

  it('keeps opportunistic capacity available when a marked committed task cannot finish', () => {
    const fixture = scenario([1, 1.08, 1], { energyKWh: 2 });
    const commitment: DeferredObjectivePlanInterval[] = [{
      startsAtMs: START_MS, endsAtMs: START_MS + QUARTER_MS, plannedKWh: 0.5, keepCharging: true,
    }];
    const replayed = fixture.smooth(commitment);
    expect(replayed.unplannedUsefulEnergyKWh).toBeGreaterThan(0);
    expect(replayed.plannedBuckets.every((bucket) => bucket.booked)).toBe(true);
  });

  it('shrinks a committed latest run from its end as the remaining need falls', () => {
    const fixture = scenario([1, 1.08, 1, 1], { energyKWh: 1.5 });
    const joined = fixture.smooth();
    const commitment: DeferredObjectivePlanInterval[] = joined.plannedBuckets
      .filter((bucket) => bucket.keepCharging)
      .map((bucket) => ({
        startsAtMs: bucket.startMs, endsAtMs: bucket.endMs,
        plannedKWh: bucket.plannedUsefulEnergyKWh, keepCharging: true,
      }));
    expect(commitment).toHaveLength(3);

    const replanned = planDeferredObjectiveHorizon({
      ...fixture.input,
      objective: { ...fixture.input.objective, energyNeededKWh: 1, allocationOrder: 'latest' },
      commitment: { kind: 'committed', hours: commitment },
    });
    const replayed = smoothEvChargingPlan(replanned, fixture.steps, fixture.priceHorizon, commitment, AUTOMATIC);

    expect(replayed.plannedBuckets.filter((bucket) => bucket.plannedUsefulEnergyKWh > 0)
      .map((bucket) => (bucket.startMs - START_MS) / QUARTER_MS)).toEqual([0, 1]);
    expect(runCount(replayed)).toBe(1);
  });

  it.each([
    // Two runs: the cheaper later one carries the need, and the current quarter stays recorded.
    { committedOffsets: [0, 1, 4, 5], expectedOffsets: [0, 4, 5], unavailableOffset: undefined },
    { committedOffsets: [0, 1, 2], expectedOffsets: [0, 1, 2], unavailableOffset: 1 },
    { committedOffsets: [0, 1, 2, 3], expectedOffsets: [0, 1, 2], unavailableOffset: 2 },
  ])('releases the unused part with commitment at $committedOffsets and a capacity hole at $unavailableOffset', ({
    committedOffsets, expectedOffsets, unavailableOffset,
  }) => {
    const bucketOverrides = unavailableOffset === undefined ? undefined
      : { [unavailableOffset]: { maxUsefulEnergyKWh: 0 } };
    const fixture = scenario([1, 1.1, 1, 9, 1, 1], { energyKWh: 1, bucketOverrides });
    const commitment = committedOffsets.map((offset): DeferredObjectivePlanInterval => ({
      startsAtMs: START_MS + offset * QUARTER_MS, endsAtMs: START_MS + (offset + 1) * QUARTER_MS,
      plannedKWh: 0.5, keepCharging: true,
    }));
    const plan = smoothEvChargingPlan(planDeferredObjectiveHorizon({
      ...fixture.input, commitment: { kind: 'committed', hours: commitment },
    }), fixture.steps, fixture.priceHorizon, commitment, AUTOMATIC);
    const evaluation = inactiveTaskEvaluation('ev', fixture.input.objective.deadlineAtMs, 60);
    evaluation.planning = { kind: 'allocated', plan };
    const diag = partialDouble<DeferredObjectiveDiagnostic>({ evaluation });
    const latest = partialDouble<DeferredObjectiveActivePlanRevisionV1>({ hours: commitment });
    const { effectiveHours } = resolveCoordinatedScheduleUpdate(
      diag, false, commitment, latest, buildHoursFromHorizonPlan(evaluation) ?? [], START_MS, false,
    );

    expect(effectiveHours.map((hour) => (hour.startsAtMs - START_MS) / QUARTER_MS)).toEqual(expectedOffsets);
  });

  it('replays continuous coverage without rebooking the removed cheap donor at settlement', () => {
    const fixture = scenario([1, 1.08, 1]);
    const selected = fixture.smooth();
    const commitment: DeferredObjectivePlanInterval[] = selected.plannedBuckets
      .filter((bucket) => bucket.booked)
      .map((bucket) => ({
        startsAtMs: bucket.startMs, endsAtMs: bucket.endMs,
        plannedKWh: bucket.plannedUsefulEnergyKWh,
        ...(bucket.keepCharging ? { keepCharging: true as const } : {}),
      }));
    const replanned = planDeferredObjectiveHorizon({
      ...fixture.input, commitment: { kind: 'committed', hours: commitment },
    });
    expect(replanned.plannedBuckets[2]).toMatchObject({ booked: true, plannedUsefulEnergyKWh: 0 });
    const replayed = smoothEvChargingPlan(replanned, fixture.steps, fixture.priceHorizon, commitment, AUTOMATIC);

    expect(bookedQuarters(replayed)).toEqual([0, 1]);
    expect(energy(replayed)).toBeCloseTo(energy(selected), 12);
    expect(replayed.plannedBuckets.filter((bucket) => bucket.booked).every((bucket) => bucket.keepCharging)).toBe(true);
  });
});
