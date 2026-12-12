import { planDepartureTail, type DepartureTailInput } from '../../lib/objectives/deferredObjectives/departureTail';
import { ZERO_ENERGY_RESOLUTION } from '../../lib/objectives/deferredObjectives/diagnosticFields';
import type { DeferredObjectiveHorizonInput } from '../../lib/objectives/deferredObjectives/types';
import { planDeferredObjectiveHorizon } from '../../lib/objectives/deferredObjectives';
import { resolveDeferredObjectivePowerLimit } from '../../lib/objectives/deferredObjectives/policyHorizon';
import { CAPACITY_ONLY_HORIZON_LIMIT, powerLimits } from '../helpers/powerLimitSettings';
import type {
  DeferredObjective,
  DeferredObjectiveHorizonBucket,
  DeferredObjectiveStep,
} from '../../lib/objectives/deferredObjectives';

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 0, 1, 17);

const defaultSteps: DeferredObjectiveStep[] = [
  { id: 'off', usefulPowerKw: 0, admissionPowerKw: 0 },
  { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 },
  { id: 'medium', usefulPowerKw: 2, admissionPowerKw: 2 },
  { id: 'max', usefulPowerKw: 3, admissionPowerKw: 3 },
];

// Relative price tier for a bucket. The allocator fills cheapest-first, so a
// lower price behaves like the old `'preferred'`; these representative values
// keep `preferred < neutral < avoid` ordering so the cheapest-first expectations
// in the fixtures below are unchanged. Pass an explicit `price` in `overrides` to
// override.
const PRICE_BY_TIER = { preferred: 10, neutral: 50, avoid: 100 } as const;
const bucket = (
  hourOffset: number,
  tier: keyof typeof PRICE_BY_TIER = 'neutral',
  overrides: Partial<DeferredObjectiveHorizonBucket> = {},
): DeferredObjectiveHorizonBucket => ({
  id: `h${hourOffset}`,
  startMs: NOW_MS + (hourOffset * HOUR_MS),
  endMs: NOW_MS + ((hourOffset + 1) * HOUR_MS),
  price: PRICE_BY_TIER[tier],
  ...overrides,
});

const objective = (overrides: Partial<DeferredObjective> = {}): DeferredObjective => ({
  fullyReserved: false,
  lowerRankedReserveKw: 0,
  deadlineMarginMs: 0,
  id: 'charger',
  kind: 'ev_soc',
  enforcement: 'soft',
  energyNeededKWh: 2,
  deadlineAtMs: NOW_MS + (4 * HOUR_MS),
  ...overrides,
});

const plannedBySourceBucket = (
  buckets: ReturnType<typeof planDeferredObjectiveHorizon>['plannedBuckets'],
  sourceBucketId: string,
): number => {
  let planned = 0;
  for (const plannedBucket of buckets) {
    if (plannedBucket.sourceBucketId === sourceBucketId) {
      planned += plannedBucket.plannedUsefulEnergyKWh;
    }
  }
  return planned;
};

const plannedBucket = (
  buckets: ReturnType<typeof planDeferredObjectiveHorizon>['plannedBuckets'],
  id: string,
) => buckets.find((candidate) => candidate.id === id);

describe('planDeferredObjectiveHorizon', () => {
  it.each(['fresh', 'committed', 'expanded'] as const)(
    'keeps the heater claimed in the final second of an equally priced hour (%s allocation)',
    (allocationKind) => {
      const plan = planDeferredObjectiveHorizon({
        powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
        aheadOfHourMilestone: false,
        commitment: { kind: 'uncommitted' },
        nowMs: NOW_MS + HOUR_MS - 1000,
        objective: objective({ kind: 'temperature', energyNeededKWh: 0.6 }),
        steps: defaultSteps,
        buckets: [bucket(0), bucket(1), bucket(2)],
        ...(allocationKind === 'fresh' ? {} : {
          commitment: {
            kind: 'committed' as const,
            hours: allocationKind === 'committed'
              ? [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 0.6 }]
              : [],
          },
        }),
      });

      expect(plan.currentBucket?.plannedUsefulEnergyKWh).toBeGreaterThan(0);
      expect(plan.currentBucket?.plannedUsefulEnergyKWh).toBeLessThan(0.001);
      expect(plan.currentHourClaim).toBe('claimed');
      expect(plan.expectedStepId).toBe('low');
      expect(plan.currentHourFacts.cheaperHourAhead).toBe(false);
      expect(plan.currentHourFacts.coldStartFeasible).toBe(false);
    },
  );

  it('waits through the current bucket when future preferred windows cover the objective', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective(),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'avoid'),
        bucket(1, 'preferred'),
        bucket(2, 'preferred'),
      ],
    });

    expect(plan.status).toBe('on_track');
    expect(plan.expectedStepId).toBeNull();
    expect(plan.currentBucket?.plannedUsefulEnergyKWh).toBe(0);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBeCloseTo(1);
  });

  it('plans against the lowest non-zero step even when a higher step exists', () => {
    // We commit to running the lowest step for the full hour; higher steps may
    // be denied mid-bucket, so the planner does not bet on stepping up. With a
    // 2 kWh need across two preferred hours and a 1 kW low step, the plan must
    // schedule both hours instead of stuffing 2 kWh into one hour via 'high'.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (2 * HOUR_MS),
      }),
      steps: [
        { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 },
        { id: 'high', usefulPowerKw: 2, admissionPowerKw: 2 },
      ],
      buckets: [
        bucket(0, 'avoid'),
        bucket(1, 'preferred'),
      ],
    });

    // Both hours are needed to fit 2 kWh at the 1 kW low step, so the dearer
    // current hour is booked too — running in a relatively pricier hour is no
    // longer a risk signal; status reflects only feasibility.
    expect(plan.status).toBe('on_track');
    expect(plan.statusDetail).toBe('planned_with_margin');
    expect(plan.expectedStepId).toBe('low');
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
  });

  it('requests the lowest current step that keeps the selected windows on track', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective(),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
      ],
    });

    expect(plan.status).toBe('on_track');
    expect(plan.expectedStepId).toBe('low');
    expect(plan.currentBucket?.plannedUsefulEnergyKWh).toBeCloseTo(1);
  });

  it('keeps committed hours even when a fresh optimization would prefer another bucket', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'avoid'),
        bucket(1, 'preferred'),
        bucket(2, 'avoid'),
      ],
      commitment: {
        kind: 'committed',
        hours: [
          { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
          { startsAtMs: NOW_MS + (2 * HOUR_MS), endsAtMs: (NOW_MS + (2 * HOUR_MS)) + 3_600_000, plannedKWh: 1 },
        ],
      },
    });

    // Honours the committed hours (h0, h2) over the cheaper fresh-optimal h1; the
    // need fits, and running in the dearer committed hours is not a risk signal.
    expect(plan.status).toBe('on_track');
    expect(plan.expectedStepId).toBe('low');
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBe(0);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBeCloseTo(1);
  });

  it('recovers via expansion when committed plan is empty and feasible uncommitted buckets remain', () => {
    // Prod scenario (Connected 300, 2026-05-27 morning shower): a smart task
    // created with current temp already above target gets a committed empty
    // list because there was nothing to plan. Then a hot-water
    // draw crashes the tank below target mid-task → status flips cannot_meet
    // with a now-positive energyNeededKWh. The previous behaviour treated the
    // empty commitment as a "stale cannot_meet decision must not silently
    // recover" signal and left the task to fail. New behaviour: expansion
    // fires against the remaining horizon and books hours.
    //
    // The current hour (h0) is uncommitted, so expansion fills it cheapest-first
    // like any other hour — the device runs now rather than idling while behind
    // target. A committed current hour would instead be left to phase-1
    // (`committedHourSet` skip); only the uncommitted current hour is filled
    // here. Stability against transient flips comes from the executor's
    // within-hour step climbing (it delivers the committed kWh integral even if
    // a single snapshot looks short) and from the filled current hour
    // self-committing for subsequent cycles.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
        bucket(2, 'preferred'),
      ],
      commitment: { kind: 'committed', hours: [] },
    });

    // Cheapest-first expansion (equal price → ascending time) fills h0 then h1.
    expect(plan.status).toBe('on_track');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBe(0);
  });

  it('reports cannot_meet while still running the only available hour when the target is physically out of reach', () => {
    // Replacement regression for the old "no silent recovery" invariant: the
    // genuinely unrecoverable case is one the horizon physically cannot deliver
    // — here a single hour (deadline NOW+1h) against a need (5 kWh) that exceeds
    // even the top step's one-hour capacity (max = 3 kW → 3 kWh). The task
    // honestly reports cannot_meet AND still runs the available current hour at
    // the floor step (delivering what it can) rather than idling — `cannot_meet`
    // drives the device, see `admission.PLANNABLE_STATUSES`.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 5,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
      ],
      commitment: { kind: 'committed', hours: [] },
    });

    expect(plan.status).toBe('cannot_meet');
    // The current hour is served at the floor step (1 kWh) instead of stranded.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(1);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(4);
  });

  it('expansion fills an uncommitted current bucket cheapest-first instead of stranding it', () => {
    // An UNCOMMITTED current bucket has no settled budget to protect, so
    // expansion fills it like any other hour rather than leaving the device off
    // while behind target (the production strand fix — see
    // `bucketAllocation.expandCommittedAllocation`). The cheapest-first sort
    // still defers an expensive current hour behind cheaper future hours, so
    // "wait for a cheaper hour" is preserved; here all hours are equal price so
    // the current hour (h0) is filled first by the ascending-time tiebreak.
    //
    // Setup: current bucket (h0) is preferred and uncommitted. Committed hour is
    // h2. Need exceeds the committed allocation, so expansion books the residual
    // into h0.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
        bucket(2, 'preferred'),
      ],
      commitment: {
        kind: 'committed',
        hours: [
          { startsAtMs: NOW_MS + (2 * HOUR_MS), endsAtMs: (NOW_MS + (2 * HOUR_MS)) + 3_600_000, plannedKWh: 1 },
        ],
      },
    });

    expect(plan.status).toBe('on_track');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBe(0);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBeCloseTo(1);
  });

  it('expansion never re-claims a COMMITTED current bucket (phase-1 owns its settled budget)', () => {
    // The protected half of the invariant: when the current hour IS committed,
    // its budget is the settled contract for the hour (partial consumption in
    // flight). Phase-1 fills it; expansion must not augment it via the
    // `committedHourSet` skip. Here h0 is the committed current hour at 1 kWh and
    // h1 is an uncommitted future hour. The residual beyond h0's floor capacity
    // spills into h1, never re-claiming h0 beyond its phase-1 fill.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (2 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
      ],
      commitment: {
        kind: 'committed',
        hours: [
          { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
        ],
      },
    });

    expect(plan.status).toBe('on_track');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    // h0 (committed current) stays at its phase-1 floor fill of 1 kWh; the
    // residual goes to the uncommitted future hour h1, not back into h0.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
  });

  it('expands a committed plan when residual energy is needed and uncommitted preferred buckets remain', () => {
    // Prod scenario (Connected 300, 2026-05-26): a smart task reached `satisfied`
    // at 22:58 with the original commitment fully delivered, then drifted below
    // target through the night as standby loss accumulated. `energyNeededKWh`
    // recomputed on each cycle, but the committed-replan path could only fill
    // *within* the original committed hours — never adding the still-available
    // cheap preferred buckets remaining in the horizon. Result: status stayed
    // `cannot_meet` for 7 hours and the tank reached the deadline ~8 °C below
    // target despite a wide selection of unused preferred buckets.
    //
    // Modelled here as a non-empty commitment (hour 0 = 1 kWh) facing a
    // refreshed need of 2 kWh: the committed hour delivers 1 kWh; the residual
    // 1 kWh must spill into an uncommitted preferred bucket. Hour 1 wins the
    // sort (preferred + earliest among ties), so it gets the expansion. Hour 2
    // stays unallocated because the need is already met.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral'),
        bucket(1, 'preferred'),
        bucket(2, 'preferred'),
      ],
      commitment: {
        kind: 'committed',
        hours: [
          { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
        ],
      },
    });

    expect(plan.status).toBe('on_track');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBe(0);
  });

  it('does not double-allocate when phase-2 expansion follows phase-1 within a committed hour', () => {
    // Phase-2 expansion still fills *uncommitted* hours only; it must not
    // claim a committed hour a second time after phase-1 already filled it
    // up to step capacity. With 2 kWh need, low-step useful = 1 kW, and a
    // single committed hour h0 (floor: 0.5 kWh), phase-1 fills h0 to bucket
    // step capacity (1 kWh) and phase-2 spills the remaining 1 kWh into
    // h1 — h0 is never visited twice.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
        bucket(2, 'preferred'),
      ],
      commitment: {
        kind: 'committed',
        hours: [
          { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 0.5 },
        ],
      },
    });

    // h0 fills to step capacity (1 kWh at low step), not its prior 0.5 floor.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    // h1 absorbs the remaining 1 kWh via phase-2 expansion.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
  });

  it('absorbs slow drift into the committed hour up to step capacity without expanding', () => {
    // Production scenario (Connected 300, 2026-05-27 evening task): primary
    // bucket was committed at 0.71 kWh on rev 1; energyNeededKWh climbed to
    // 1.22 kWh over 50 min of natural cooling. Pre-fix, phase-1 capped at
    // 0.71 and phase-2 spilled 0.51 kWh of slivers into 8 future hours,
    // writing 9 schedule_revised revisions in one clock hour. Post-fix,
    // phase-1 fills the committed hour up to step capacity (1 kWh at low
    // step in this test, 1.25 kWh at floor `low` in prod, 2.75 kWh at
    // promoted `max` for fully-reserved tasks). No phase-2 expansion fires;
    // the hour set is unchanged, so the recorder's `sameHourSchedule` gate
    // suppresses revision writes for the drift entirely.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 0.9,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
        bucket(2, 'preferred'),
      ],
      commitment: {
        kind: 'committed',
        hours: [
          { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 0.5 },
        ],
      },
    });

    expect(plan.status).toBe('on_track');
    // h0 absorbs all 0.9 kWh (well below the 1 kWh step capacity); no spill.
    // h0 is the COMMITTED current bucket — phase-1 fills it, and phase-2
    // expansion leaves it alone via the `committedHourSet` skip (its settled
    // budget is the contract for the hour). That's what lets drift absorb into
    // the primary committed hour instead of forking into new uncommitted hours.
    // (An *uncommitted* current hour would instead be filled by expansion — see
    // 'expansion fills an uncommitted current bucket cheapest-first…'.)
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(0.9);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBe(0);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBe(0);
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(0.9);
  });

  it('bounds an hour by its headroom ENERGY when nothing else is contending for it', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 1.5,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred', { reservedHeadroomKw: 0.4 }),
        bucket(1, 'preferred', { reservedHeadroomKw: 4 }),
        bucket(2, 'preferred', { reservedHeadroomKw: 4 }),
      ],
    });

    // 0.4 kW of room for an hour is 0.4 kWh, and a 1 kW step takes it in 24
    // minutes. The hard cap is an hourly ENERGY allowance
    // (`notes/safe-pace-two-constraints.md`: `hourlyAllowanceKWh`, with
    // `sustainableRateKw` "the same value read as a rate"), so drawing above the
    // average rate for part of an hour is ordinary — the instantaneous question
    // belongs to the live capacity guard, which has real measurements. No
    // higher-priority task is contending here, so no rate test applies.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(0.4);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBeCloseTo(0.1);
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(1.5);
  });

  it('treats missing reservedHeadroomKw as no headroom cap (back-compat)', () => {
    // Buckets without a `reservedHeadroomKw` forecast (e.g. no planning ceiling or
    // backgroundKWh unavailable) must not collapse the per-hour cap to
    // zero. The allocator falls back to step capacity ∧ daily-budget,
    // identical to pre-headroom-cap behavior.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
        bucket(2, 'preferred'),
      ],
    });

    // No headroom cap → each bucket fills to step capacity (1 kWh at low).
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
  });

  it('subtracts higher-priority energy after prorating a partial current hour', () => {
    const halfwayMs = NOW_MS + (HOUR_MS / 2);
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: halfwayMs,
      objective: objective({ energyNeededKWh: 0.5, deadlineAtMs: NOW_MS + HOUR_MS }),
      steps: defaultSteps,
      buckets: [bucket(0, 'preferred', {
        maxUsefulEnergyKWh: 2,
        higherPriorityEnergyReservations: [{
          startMs: halfwayMs,
          endMs: NOW_MS + HOUR_MS,
          plannedKWh: 0.5,
        }],
      })],
    });

    // Base 2 kWh/hour prorates to 1 kWh for the remaining half-hour, then the
    // higher task's 0.5 kWh remaining-span claim leaves exactly 0.5 kWh.
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(0.5);
  });

  it('runs the fresh optimizer for an explicitly uncommitted horizon', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
        bucket(2, 'preferred'),
      ],
      commitment: { kind: 'uncommitted' },
    });

    expect(plan.status).toBe('on_track');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plan.unplannedUsefulEnergyKWh).toBe(0);
  });

  it('reports at_risk (feasible_above_floor) when the floor falls short but climbing a higher step fits', () => {
    // 2 kWh needed in a single 1-hour bucket. The guaranteed floor (low = 1 kW)
    // delivers only 1 kWh, so the commitment is short — but the executor climbs
    // to higher steps when capacity allows, and the top step (max = 3 kW) would
    // fit the full 2 kWh. That is reachable-by-climbing, not impossible, so the
    // verdict is at_risk rather than a flat cannot_meet false negative.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral'),
      ],
    });

    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('feasible_above_floor');
    // The commitment itself still only plans the guaranteed floor (1 kWh).
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(1);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(1);
  });

  it('still reports cannot_meet when the target does not fit even at the top step', () => {
    // 10 kWh needed in a single 1-hour bucket. Even the top step (max = 3 kW)
    // delivers only 3 kWh, so the target is physically unreachable — climbing
    // cannot rescue it and the verdict stays cannot_meet.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 10,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral'),
      ],
    });

    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
  });

  it('keeps cannot_meet for a single-step device that cannot climb', () => {
    // A device with one usable step (e.g. an EV charger) has no higher step to
    // climb to, so a floor shortfall is a genuine miss, not feasible_above_floor.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: [
        { id: 'charge', usefulPowerKw: 1, admissionPowerKw: 1 },
      ],
      buckets: [
        bucket(0, 'neutral'),
      ],
    });

    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
  });

  it('climbs a committed plan up to step capacity when the floor is short', () => {
    // 2 kWh needed in a single 1-hour committed bucket. Floor step `low`
    // (1 kW useful) can only deliver 1 kWh — short by 1 kWh. The climb
    // probe at top step `max` (3 kW useful) fills the same committed hour
    // up to step capacity (3 kWh available) so the energy fits at climb
    // step → verdict softens from cannot_meet to at_risk
    // (feasible_above_floor). Committed kWh is the floor (preserved by the
    // recorder's merge), not a per-hour ceiling on phase-1/climb fills.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
      ],
      commitment: {
        kind: 'committed',
        hours: [
          { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
        ],
      },
    });

    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('feasible_above_floor');
    // Floor still allocates 1 kWh of useful energy in the committed bucket;
    // the remaining 1 kWh is what the climb step would need to deliver.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(1);
  });

  it('keeps cannot_meet when even the climb step cannot fit the need into the committed horizon', () => {
    // 4 kWh needed in a single 1-hour committed bucket. Floor `low` (1 kWh
    // capacity) delivers 1 kWh; climb step `max` (3 kWh capacity) still
    // leaves 1 kWh unplanned — no future hours to expand into. Verdict
    // stays cannot_meet. The single-bucket horizon isolates this from the
    // committed-plan-expansion path.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 4,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
      ],
      commitment: {
        kind: 'committed',
        hours: [
          { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 },
        ],
      },
    });

    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(3);
  });

  // The case that used to vanish. The status stays honestly `cannot_meet` — the
  // target really is out of reach — but the budget still had a hand in it, and
  // before this the surface said "Cannot finish" with no mention of the budget
  // and no route to the permission that would free part of the shortfall.
  it('records the budget as a contributing cause when uncapping helps but still misses', () => {
    // 14 kWh needed across four 1-hour buckets. Uncapped the ladder tops out at
    // 3 kW, so 12 kWh is the physical ceiling — the target misses either way.
    // The per-bucket cap of 0.5 kWh holds it to 2 kWh, so lifting the cap would
    // plan 10 kWh more: the budget is implicated without being the whole story.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 14,
        deadlineAtMs: NOW_MS + (4 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(1, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(2, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(3, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
      ],
    });

    // Primary status untouched: the target is genuinely unreachable.
    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
    expect(plan.budgetContributedToShortfall).toBe(true);
  });

  it('leaves the budget unimplicated when uncapping would change nothing', () => {
    // No per-bucket cap at all: the shortfall is purely the ladder against time.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 14,
        deadlineAtMs: NOW_MS + (4 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [bucket(0, 'neutral'), bucket(1, 'neutral'), bucket(2, 'neutral'), bucket(3, 'neutral')],
    });

    expect(plan.statusDetail).toBe('target_cannot_be_met');
    expect(plan.budgetContributedToShortfall).toBe(false);
  });

  it.each([2, 3])('keeps a reservation-only shortfall out of the budget verdict (%s kWh need)', (needKWh) => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: needKWh, deadlineAtMs: NOW_MS + HOUR_MS }),
      steps: [{ id: 'on', usefulPowerKw: 3, admissionPowerKw: 3 }],
      buckets: [bucket(0, 'neutral', {
        // The raw budget already exceeds the device's hourly capacity.
        maxUsefulEnergyKWh: 5,
        higherPriorityEnergyReservations: [{
          startMs: NOW_MS, endMs: NOW_MS + HOUR_MS, plannedKWh: 4,
        }],
      })],
    });
    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
    expect(plan.budgetContributedToShortfall).toBe(false);
    expect(plan.plannedUsefulEnergyKWh).toBe(1);
  });

  it('records budget contribution on a single-rung charger while retaining reservation claims', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 4, deadlineAtMs: NOW_MS + HOUR_MS }),
      steps: [{ id: 'on', usefulPowerKw: 3, admissionPowerKw: 3 }],
      buckets: [bucket(0, 'neutral', {
        maxUsefulEnergyKWh: 1.5,
        higherPriorityEnergyReservations: [{
          startMs: NOW_MS, endMs: NOW_MS + HOUR_MS, plannedKWh: 1,
        }],
      })],
    });
    expect(plan.status).toBe('cannot_meet');
    expect(plan.budgetContributedToShortfall).toBe(true);
    expect(plan.plannedUsefulEnergyKWh).toBe(0.5);
  });

  it('reports at_risk (limited_by_daily_budget) when the floor is short only because of the per-bucket budget cap', () => {
    // 3 kWh needed across four 1-hour buckets, each capped at 0.5 kWh by the
    // per-bucket daily-budget cap (`maxUsefulEnergyKWh`). The floor can place only
    // 2.0 kWh, and climbing a higher step cannot help — the cap bounds every step
    // equally. But with the cap lifted the device physically fits the full 3 kWh,
    // so the shortfall is budget-bound: at_risk, not a physical cannot_meet.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 3,
        deadlineAtMs: NOW_MS + (4 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(1, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(2, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(3, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
      ],
    });

    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('limited_by_daily_budget');
    expect(plan.budgetContributedToShortfall).toBe(true);
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(1);
  });

  it('attributes a budget-bound plan to the budget even when the TOP step exceeds forecast headroom', () => {
    // Prod 2026-08-09, Elbillader: a 1-phase EV charger configured 6 A-32 A
    // (`ev_charger_1_phase`, max 7360 W) behind a 5 kW hard cap. Its top rung's
    // admission power alone exceeds the cap, so every hour's forecast headroom is
    // below it — and `resolveBucketStepCapacityKWh` zeroes a bucket outright when
    // the step's admission power exceeds `reservedHeadroomKw`, rather than clamping.
    //
    // Both feasibility probes ran at that top rung, so both booked nothing and
    // reported "does not fit" no matter what the budget did. The plan fell through
    // to `cannot_meet` / `target_cannot_be_met`, telling the owner the deadline was
    // physically impossible and offering no recourse — when a middle rung fits the
    // headroom comfortably and the real constraint was the soft daily budget, whose
    // remedy ("may go over daily budget") the budget attribution is what surfaces.
    //
    // Scaled-down shape: headroom 2.5 kW admits `low` and `medium` but not `max`.
    // Four hours × 2 kW = 8 kWh covers the 6 kWh needed once the cap is lifted, so
    // this IS budget-bound; the 0.5 kWh/h cap is the only thing making it short.
    const steps: DeferredObjectiveStep[] = [
      { id: 'off', usefulPowerKw: 0, admissionPowerKw: 0 },
      { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 },
      { id: 'medium', usefulPowerKw: 2, admissionPowerKw: 2 },
      { id: 'max', usefulPowerKw: 7.36, admissionPowerKw: 7.36 },
    ];
    const squeezed = (hourOffset: number) => bucket(hourOffset, 'neutral', {
      maxUsefulEnergyKWh: 0.5,
      reservedHeadroomKw: 2.5,
    });
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 6, deadlineAtMs: NOW_MS + (4 * HOUR_MS) }),
      steps,
      buckets: [squeezed(0), squeezed(1), squeezed(2), squeezed(3)],
    });

    // The floor is genuinely short — 4 × 0.5 kWh against 6 kWh needed.
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(4);
    // …and the soft daily budget is why, so the owner gets the budget recourse
    // rather than a flat "Cannot finish".
    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('limited_by_daily_budget');
  });

  it('keeps cannot_meet when even the budget-uncapped horizon cannot fit (physical/time limit)', () => {
    // Same per-bucket budget caps, but 20 kWh is needed: even with the cap lifted,
    // four hours at the top step (3 kW) deliver only 12 kWh. The shortfall is
    // genuinely physical/time-bound, not budget-bound — so a budget cap must not
    // mask it as recoverable.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 20,
        deadlineAtMs: NOW_MS + (4 * HOUR_MS),
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(1, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(2, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
        bucket(3, 'neutral', { maxUsefulEnergyKWh: 0.5 }),
      ],
    });

    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
  });

  it('reports at_risk (estimate_uncertain) when the floor shortfall fits inside the variance margin', () => {
    // Single-step device (so climbing can't rescue) with no budget caps (so the
    // budget-bound probe finds the same uncapped capacity). Buffered need is
    // 2.5 kWh; the mean is 2.0 kWh, so the producer's `k·SE` margin is 0.5 kWh.
    // The 2 kW step over 1 h delivers 2.0 kWh — exactly the mean — leaving a
    // 0.5 kWh shortfall that sits at the margin boundary. The mean would fit;
    // only the conservative buffer pads us short. Soften to at_risk/
    // estimate_uncertain rather than declaring physical cannot_meet.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2.5,
        energyExpectedKWh: 2.0,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: [
        { id: 'one', usefulPowerKw: 2, admissionPowerKw: 2 },
      ],
      buckets: [
        bucket(0, 'neutral'),
      ],
    });

    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('estimate_uncertain');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(0.5);
  });

  it('still reports cannot_meet when the shortfall exceeds the variance margin', () => {
    // Same single-step device, but the shortfall (1 kWh) is larger than the
    // producer's `k·SE` margin (0.5 kWh) — the mean wouldn't fit either, so
    // this is a genuine cannot_meet; the variance buffer doesn't excuse it.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 3,
        energyExpectedKWh: 2.5,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: [
        { id: 'one', usefulPowerKw: 2, admissionPowerKw: 2 },
      ],
      buckets: [
        bucket(0, 'neutral'),
      ],
    });

    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
  });

  it('does not invoke estimate_uncertain when energyExpectedKWh is absent (backward-compat: margin collapses to zero)', () => {
    // Legacy callers that don't pass `energyExpectedKWh` (or pass it equal to
    // `energyNeededKWh`) must produce the pre-Step-3 verdict. With no margin,
    // any unplanned > epsilon is `cannot_meet`.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2.5,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: [
        { id: 'one', usefulPowerKw: 2, admissionPowerKw: 2 },
      ],
      buckets: [
        bucket(0, 'neutral'),
      ],
    });

    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
  });

  // ---------- Slice 2: reserved-headroom committed-floor promotion ----------
  // When the objective is fully reserved (both `exemptFromBudget` and
  // `limitLowerPriorityDevices` set to 'always'), the planner promotes the
  // committed floor from `activeSteps[0]` to the highest step the per-bucket
  // `reservedHeadroomKw` forecast supports (v1: per-horizon minimum across
  // buckets). The commitment is still physical — `hard-cap-is-physical` holds.

  it('promotes the committed floor to the top step when reserved headroom fits and the task is fully reserved', () => {
    // Need 18 kWh across 8h. Min step = 1 kW → 8 kWh → cannot_meet. Top step
    // = 3 kW → 24 kWh → fits. reservedHeadroomKw = 4 (≥ top step). With
    // `fullyReserved`, the floor is promoted to the top step and the plan is
    // on_track. (Without promotion, this is exactly the false `cannot_meet`
    // that motivates Slice 2.)
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 18,
        deadlineAtMs: NOW_MS + (8 * HOUR_MS),
        fullyReserved: true,
        lowerRankedReserveKw: 0,
      }),
      steps: defaultSteps,
      buckets: Array.from({ length: 8 }, (_, i) => bucket(i, 'neutral', { reservedHeadroomKw: 4 })),
    });

    expect(plan.status).toBe('on_track');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(18);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(0);
  });

  it('promotes the floor only as high as the minimum per-bucket headroom allows', () => {
    // headroom = 2.5 → fits medium step (2 kW) but not max (3 kW). Floor goes
    // to medium. Need 16 kWh in 8h → 8h × 2 kW = 16 kWh → fits.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 16,
        deadlineAtMs: NOW_MS + (8 * HOUR_MS),
        fullyReserved: true,
        lowerRankedReserveKw: 0,
      }),
      steps: defaultSteps,
      buckets: Array.from({ length: 8 }, (_, i) => bucket(i, 'neutral', { reservedHeadroomKw: 2.5 })),
    });

    expect(plan.status).toBe('on_track');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(16);
  });

  it('still books a tight hour for its headroom energy when the floor rung exceeds the rate', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 4,
        deadlineAtMs: NOW_MS + (4 * HOUR_MS),
        fullyReserved: true,
        lowerRankedReserveKw: 0,
      }),
      steps: defaultSteps,
      buckets: Array.from({ length: 4 }, (_, i) => bucket(i, 'neutral', { reservedHeadroomKw: 0.5 })),
    });

    // 0.5 kW × 1 h = 0.5 kWh per hour, four hours = 2 kWh of the 4 kWh needed. The
    // floor rung draws twice the average headroom, which bounds how LONG it may run
    // in the hour, not whether the hour is usable.
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plan.plannedBuckets[0]?.plannedUsefulEnergyKWh).toBeCloseTo(0.5);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(2);
    // Still short, and climbing cannot help — every rung is bounded by the same
    // 0.5 kWh of room — so the verdict stays a genuine physical miss.
    expect(plan.status).toBe('cannot_meet');
  });

  it('promotes generous-headroom buckets to higher steps while tight-headroom buckets stay at min step', () => {
    // 7 generous buckets (headroom 4) + 1 tight (headroom 0.5). Per-bucket
    // promotion: generous buckets commit at the highest active step that fits
    // 4 kW = `max` (3 kW) and place 3 kWh each; the tight bucket has no rung under
    // 0.5 kW so it stays at the floor, and holds the 0.5 kWh its headroom is worth.
    // Prices are equal, so the fill runs earliest-first and reaches it.
    // (Pre-per-bucket behaviour: a single tight bucket held the whole horizon to
    // min step and the task degraded to at_risk; per-bucket promotion eliminates
    // that pessimism.)
    const headrooms = [4, 4, 0.5, 4, 4, 4, 4, 4];
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 18,
        deadlineAtMs: NOW_MS + (8 * HOUR_MS),
        fullyReserved: true,
        lowerRankedReserveKw: 0,
      }),
      steps: defaultSteps,
      buckets: headrooms.map((h, i) => bucket(i, 'neutral', { reservedHeadroomKw: h })),
    });

    expect(plan.status).toBe('on_track');
    // The tight hour contributes its headroom energy rather than nothing.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBeCloseTo(0.5);
    // Generous bucket (h0) gets the full max-step capacity = 3 kWh.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(3);
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(18);
  });

  it('promotes per bucket independently — buckets without a forecast stay at min step, others promote', () => {
    // Two buckets carry headroom = 4; one is missing the forecast field.
    // Per-bucket promotion: forecasted buckets land at `max` (3 kW useful,
    // capped to headroom 4 kW = 3 kWh/h); the bucket without a forecast
    // falls back to `activeSteps[0]` = low (1 kWh/h). 3 + 1 + 3 = 7 kWh
    // floor capacity against 8 kWh need → 1 kWh shortfall. Climb probe
    // (uniform max=3) gets 3 × 3 = 9 kWh, fits → at_risk/feasible_above_floor.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 8,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
        fullyReserved: true,
        lowerRankedReserveKw: 0,
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral', { reservedHeadroomKw: 4 }),
        bucket(1, 'neutral'), // no reservedHeadroomKw — stays at min step
        bucket(2, 'neutral', { reservedHeadroomKw: 4 }),
      ],
    });

    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('feasible_above_floor');
    // Forecasted bucket promoted to max-step capacity.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(3);
    // Bucket without forecast holds at min step.
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
  });

  // No power limit enabled is not "no forecast": there is no ceiling to verify a
  // rung against, and live control admits the top rung, so a fully reserved task
  // commits it instead of degrading to its lowest rung.
  describe('with no power limit enabled', () => {
    const evSteps: DeferredObjectiveStep[] = [
      { id: 'off', usefulPowerKw: 0, admissionPowerKw: 0 },
      { id: '6a', usefulPowerKw: 1.4, admissionPowerKw: 1.4 },
      { id: '16a', usefulPowerKw: 3.7, admissionPowerKw: 3.7 },
      { id: '3p-10a', usefulPowerKw: 7.4, admissionPowerKw: 7.4 },
      { id: '3p-16a', usefulPowerKw: 11, admissionPowerKw: 11 },
    ];
    const rescuePlan = (powerLimit: Parameters<typeof planDeferredObjectiveHorizon>[0]['powerLimit']) => (
      planDeferredObjectiveHorizon({
        powerLimit,
        aheadOfHourMilestone: false,
        commitment: { kind: 'uncommitted' },
        nowMs: NOW_MS,
        objective: objective({ energyNeededKWh: 30, deadlineAtMs: NOW_MS + (6 * HOUR_MS), fullyReserved: true, lowerRankedReserveKw: 0 }),
        steps: evSteps,
        // No bucket carries a reserved-headroom forecast.
        buckets: Array.from({ length: 6 }, (_, i) => bucket(i, 'neutral')),
      })
    );

    it('commits a fully reserved task at its top rung', () => {
      const plan = rescuePlan({ kind: 'unlimited' });
      expect(plan.status).toBe('on_track');
      expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(30);
      expect(Math.max(...plan.plannedBuckets.map((b) => b.plannedAdmissionPowerKw ?? 0))).toBe(11);
    });

    it('still holds the floor at the lowest rung when a limit exists but the forecast is missing', () => {
      const plan = rescuePlan(CAPACITY_ONLY_HORIZON_LIMIT);
      expect(plan.status).not.toBe('on_track');
      expect(plan.statusDetail).toBe('feasible_above_floor');
    });
  });

  // The grid import limit is instantaneous: in a home with nothing exporting, a
  // rung above its target is never let run, so the plan must not book one. A PV
  // home's export can make room for it, so its plan keeps the rung and live
  // admission decides. Capacity alone is an hourly average and keeps its existing
  // "rate test only against concurrent contention" rule.
  describe('under a grid import limit', () => {
    const gridLimit1500W = powerLimits({ enabled: false, limitKw: 10, marginKw: 0 }, 1.5);
    const twoKwSteps: DeferredObjectiveStep[] = [
      { id: 'off', usefulPowerKw: 0, admissionPowerKw: 0 },
      { id: 'on', usefulPowerKw: 2, admissionPowerKw: 2 },
    ];
    const plan1KWh = (powerLimit: Parameters<typeof planDeferredObjectiveHorizon>[0]['powerLimit']) => (
      planDeferredObjectiveHorizon({
        powerLimit,
        aheadOfHourMilestone: false,
        commitment: { kind: 'uncommitted' },
        nowMs: NOW_MS,
        objective: objective({ energyNeededKWh: 1, deadlineAtMs: NOW_MS + (4 * HOUR_MS) }),
        steps: twoKwSteps,
        // 1.5 kW grid limit: target 1.425 kW, the whole room in every hour.
        buckets: Array.from({ length: 4 }, (_, i) => bucket(i, 'neutral', { reservedHeadroomKw: 1.425 })),
      })
    );

    it('books no rung above the grid import target in a home with no solar production', () => {
      const plan = plan1KWh(resolveDeferredObjectivePowerLimit(gridLimit1500W, false));
      expect(plan.status).toBe('cannot_meet');
      expect(plan.statusDetail).toBe('no_bucket_capacity');
      expect(plan.plannedUsefulEnergyKWh).toBe(0);
    });

    it('keeps the 2 kW rung in a PV home, where export can lift headroom past the target', () => {
      // 1.5 kW limit at -1 kW net export leaves 2.425 kW of live room: the rung runs.
      const plan = plan1KWh(resolveDeferredObjectivePowerLimit(gridLimit1500W, true));
      expect(plan.status).toBe('on_track');
      expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(1);
      expect(Math.max(...plan.plannedBuckets.map((b) => b.plannedAdmissionPowerKw ?? 0))).toBe(2);
    });

    it('keeps the capacity-only allocation, which caps energy and not the rung', () => {
      const plan = plan1KWh(CAPACITY_ONLY_HORIZON_LIMIT);
      expect(plan.status).toBe('on_track');
      expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(1);
    });

    it('keeps the rungs that fit under the target', () => {
      const plan = planDeferredObjectiveHorizon({
        powerLimit: { kind: 'limited', admissionCeilingKw: 2.5 },
        aheadOfHourMilestone: false,
        commitment: { kind: 'uncommitted' },
        nowMs: NOW_MS,
        objective: objective({ energyNeededKWh: 2, fullyReserved: true, lowerRankedReserveKw: 0 }),
        steps: defaultSteps,
        buckets: Array.from({ length: 4 }, (_, i) => bucket(i, 'neutral', { reservedHeadroomKw: 4 })),
      });
      // `max` (3 kW) is above the 2.5 kW target; the promoted rung is `medium`.
      expect(Math.max(...plan.plannedBuckets.map((b) => b.plannedAdmissionPowerKw ?? 0))).toBe(2);
    });
  });

  it('does not promote the floor when the objective is not fully reserved (even with ample headroom)', () => {
    // Same scenario as the smoking-gun test (need 18 in 8h, headroom 4), but
    // `fullyReserved: false` — the partial-rescue / no-rescue case. Floor must
    // stay at min step; we have no physical guarantee for the higher step.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 18,
        deadlineAtMs: NOW_MS + (8 * HOUR_MS),
        fullyReserved: false,
        lowerRankedReserveKw: 0,
      }),
      steps: defaultSteps,
      buckets: Array.from({ length: 8 }, (_, i) => bucket(i, 'neutral', { reservedHeadroomKw: 4 })),
    });

    // The climbed-band probe (Slice 1) still picks up that climbing fits
    // — that's the existing behavior — so this is `at_risk`/feasible_above_floor.
    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('feasible_above_floor');
    // Floor itself stayed at min step.
    expect(plan.plannedBuckets[0]?.plannedUsefulEnergyKWh).toBeCloseTo(1);
  });

  it('current-bucket expectedStepId reflects planned kWh, not the promoted floor-step ceiling', () => {
    // Per-bucket promotion can put a generous bucket at `max` step capacity
    // (e.g. 3 kWh available in 1 h), but the planner may only NEED to fill
    // a small slice of that capacity (e.g. 0.3 kWh in the current hour to
    // hit the target on time). The executor's `expectedStepId`
    // must reflect what the executor actually needs to run NOW — the
    // smallest step that fits the planned kWh — not the promoted ceiling.
    // Otherwise the executor would over-climb and trip the hard cap.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 0.3,
        deadlineAtMs: NOW_MS + (2 * HOUR_MS),
        fullyReserved: true,
        lowerRankedReserveKw: 0,
      }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred', { reservedHeadroomKw: 4 }),
        bucket(1, 'preferred', { reservedHeadroomKw: 4 }),
      ],
    });

    // Current bucket has 0.3 kWh of work — low step (1 kW × 1 h = 1 kWh)
    // covers that comfortably, so the executor only needs to run at low.
    // The PER-BUCKET PROMOTION (max @ 3 kW useful) is a CEILING for the
    // commitment, not a floor for the executor's setpoint.
    expect(plan.expectedStepId).toBe('low');
    expect(plan.currentBucket?.expectedStepId).toBe('low');
  });

  it('is a no-op for single-step devices (the only available step is already the floor)', () => {
    // Single-step EV-style device: the promotion path short-circuits — there is
    // no higher step to promote to. Behavior is identical to pre-Slice-2.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 1,
        deadlineAtMs: NOW_MS + HOUR_MS,
        fullyReserved: true,
        lowerRankedReserveKw: 0,
      }),
      steps: [{ id: 'one', usefulPowerKw: 1, admissionPowerKw: 1 }],
      buckets: [bucket(0, 'neutral', { reservedHeadroomKw: 4 })],
    });

    expect(plan.status).toBe('on_track');
    expect(plan.plannedBuckets[0]?.plannedUsefulEnergyKWh).toBeCloseTo(1);
  });

  it('preserves deadline margin before using a preferred bucket inside the reserve window', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
        deadlineMarginMs: HOUR_MS,
      }),
      steps: [
        { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 },
      ],
      buckets: [
        bucket(0, 'neutral'),
        bucket(1, 'neutral'),
        bucket(2, 'preferred'),
      ],
    });

    expect(plan.status).toBe('on_track');
    expect(plan.usesDeadlineReserve).toBe(false);
    expect(plan.expectedStepId).toBe('low');
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(1);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBe(0);
  });

  it('marks the plan at risk when it must use the deadline reserve', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({
        energyNeededKWh: 2.5,
        deadlineAtMs: NOW_MS + (3 * HOUR_MS),
        deadlineMarginMs: HOUR_MS,
      }),
      steps: [
        { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 },
      ],
      buckets: [
        bucket(0, 'neutral'),
        bucket(1, 'neutral'),
        bucket(2, 'preferred'),
      ],
    });

    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('planned_using_deadline_reserve');
    expect(plan.usesDeadlineReserve).toBe(true);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBeCloseTo(0.5);
  });

  it('stays on_track when running in relatively expensive hours — price tier is not a risk signal', () => {
    // Both remaining hours are the dearest available, and the need fits in them.
    // `at_risk` means only "the objective might not be met"; being scheduled into
    // comparatively pricier hours is not a risk, so neither soft nor hard flips.
    const common = {
      nowMs: NOW_MS,
      steps: [
        { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 },
      ],
      buckets: [
        bucket(0, 'avoid'),
        bucket(1, 'avoid'),
      ],
    };

    const softPlan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      ...common,
      objective: objective({
  fullyReserved: false,
  lowerRankedReserveKw: 0,
  deadlineMarginMs: 0, energyNeededKWh: 2, enforcement: 'soft' }),
    });
    const hardPlan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      ...common,
      objective: objective({
  fullyReserved: false,
  lowerRankedReserveKw: 0,
  deadlineMarginMs: 0, energyNeededKWh: 2, enforcement: 'hard' }),
    });

    expect(softPlan.status).toBe('on_track');
    expect(softPlan.statusDetail).toBe('planned_with_margin');
    expect(hardPlan.status).toBe('on_track');
    expect(hardPlan.statusDetail).toBe('planned_with_margin');
  });

  it('uses current dearer capacity when the cheaper future hour cannot hold the whole need', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 1.2, deadlineAtMs: NOW_MS + (2 * HOUR_MS) }),
      steps: [
        { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 },
      ],
      buckets: [
        bucket(0, 'avoid'),
        bucket(1, 'preferred', { maxUsefulEnergyKWh: 0.4 }),
      ],
    });

    // The cheap hour caps at 0.4 kWh, so the remaining 0.8 kWh comes from the
    // dearer current hour. The need still fits before the deadline → on_track.
    expect(plan.status).toBe('on_track');
    expect(plan.expectedStepId).toBe('low');
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h1')).toBeCloseTo(0.4);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(0.8);
  });

  it('scales capped capacity against the original bucket when now clips the current bucket', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS + (HOUR_MS / 2),
      objective: objective({
        energyNeededKWh: 1,
        deadlineAtMs: NOW_MS + HOUR_MS,
      }),
      steps: [
        { id: 'max', usefulPowerKw: 10, admissionPowerKw: 10 },
      ],
      buckets: [
        bucket(0, 'preferred', { maxUsefulEnergyKWh: 1 }),
      ],
    });

    // The per-bucket budget cap (scaled to 0.5 kWh by the now-clip) is the
    // binding constraint — the 10 kW step would deliver far more uncapped — so
    // this is budget-bound at_risk, not a physical cannot_meet. The capacity
    // scaling under test is unchanged.
    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('limited_by_daily_budget');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(0.5);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(0.5);
    expect(plan.currentBucket?.plannedUsefulEnergyKWh).toBeCloseTo(0.5);
    expect(plannedBucket(plan.plannedBuckets, 'h0')?.usefulEnergyCapacityKWh).toBeCloseTo(0.5);
  });

  it('scales split reserve segment capacity against the original bucket when now clips the bucket', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS + (HOUR_MS / 4),
      objective: objective({
        energyNeededKWh: 0.8,
        deadlineAtMs: NOW_MS + HOUR_MS,
        deadlineMarginMs: HOUR_MS / 4,
      }),
      steps: [
        { id: 'max', usefulPowerKw: 10, admissionPowerKw: 10 },
      ],
      buckets: [
        bucket(0, 'preferred', { maxUsefulEnergyKWh: 1 }),
      ],
    });

    // Budget-cap-bound (the 10 kW step is uncapped-feasible), so at_risk, not a
    // physical cannot_meet. The reserve-segment cap scaling under test is
    // unchanged, and the floor still dips into the reserve.
    expect(plan.status).toBe('at_risk');
    expect(plan.statusDetail).toBe('limited_by_daily_budget');
    expect(plan.usesDeadlineReserve).toBe(true);
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(0.75);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(0.05);
    expect(plannedBucket(plan.plannedBuckets, 'h0:primary')?.usefulEnergyCapacityKWh).toBeCloseTo(0.5);
    expect(plannedBucket(plan.plannedBuckets, 'h0:reserve')?.usefulEnergyCapacityKWh).toBeCloseTo(0.25);
  });

  it('reports cannot_meet when all windows at the highest step still miss the target', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 3 }),
      steps: [
        { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 },
      ],
      buckets: [
        bucket(0, 'preferred'),
        bucket(1, 'preferred'),
      ],
    });

    expect(plan.status).toBe('cannot_meet');
    expect(plan.statusDetail).toBe('target_cannot_be_met');
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(2);
    expect(plan.unplannedUsefulEnergyKWh).toBeCloseTo(1);
  });

  it('does not request charging when the objective is already satisfied', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 0 }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
      ],
    });

    expect(plan.status).toBe('satisfied');
    expect(plan.expectedStepId).toBeNull();
    expect(plan.plannedBuckets).toEqual([]);
  });

  it('does not report remaining useful energy for sub-epsilon satisfied objectives', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 0.0005 }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'preferred'),
      ],
    });

    expect(plan.status).toBe('satisfied');
    expect(plan.energyNeededKWh).toBeCloseTo(0.0005);
    expect(plan.unplannedUsefulEnergyKWh).toBe(0);
  });

  // Mid-execution price deferral: the planner combines the producer-resolved
  // `aheadOfHourMilestone` trajectory gate with a relative raw-price test. The
  // current hour stays booked by the commitment floor; eligibility means the
  // admission path idles the device this cycle so a cheaper later hour carries
  // the load. (Trajectory math itself is covered in trajectoryMilestone.test.ts.)
  const deferralBuckets = (prices: number[]): DeferredObjectiveHorizonBucket[] => (
    prices.map((price, hourOffset) => bucket(hourOffset, 'neutral', { price }))
  );

  it('price-defers the hour when ahead of milestone and a later booked hour is >5% cheaper', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 2 }), // deadline NOW + 4h
      steps: defaultSteps,
      buckets: deferralBuckets([100, 90, 90, 90]),
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: true,
    });

    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeCloseTo(1);
    expect(plan.currentHourFacts.cheaperHourAhead).toBe(true);
    expect(plan.currentHourClaim).toBe('released');
  });

  it('keeps the hour claimed when ahead with a cheaper hour but the task cannot meet its target', () => {
    // 20 kWh in 4 h exceeds even the max step (3 kW × 4 h), so the plan is
    // `cannot_meet`. Coasting this hour cannot move the load into the cheaper
    // hours, which are already booked; it only widens the miss.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 20 }),
      steps: defaultSteps,
      buckets: deferralBuckets([100, 50, 50, 50]),
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: true,
    });

    expect(plan.status).toBe('cannot_meet');
    expect(plan.currentHourFacts).toMatchObject({ aheadOfHourMilestone: true, cheaperHourAhead: true });
    expect(plan.currentHourClaim).toBe('claimed');
  });

  it('keeps an ahead EV price-released when its booked hour has only a sub-Wh remainder', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS + HOUR_MS - 1000,
      objective: objective({ energyNeededKWh: 2 }),
      steps: defaultSteps,
      buckets: [bucket(0, 'avoid'), bucket(1, 'preferred'), bucket(2, 'preferred')],
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: true,
    });

    expect(plan.currentBucket?.plannedUsefulEnergyKWh).toBeGreaterThan(0);
    expect(plan.currentBucket?.plannedUsefulEnergyKWh).toBeLessThan(0.001);
    expect(plan.currentHourFacts.cheaperHourAhead).toBe(true);
    expect(plan.currentHourFacts.coldStartFeasible).toBe(false);
    expect(plan.currentHourClaim).toBe('released');
  });

  it('keeps the hour when not ahead of the milestone', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 2 }),
      steps: defaultSteps,
      buckets: deferralBuckets([100, 50, 50, 50]),
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: false,
    });

    expect(plan.currentHourFacts.aheadOfHourMilestone).toBe(false);
    expect(plan.currentHourClaim).toBe('claimed');
  });

  it('keeps the hour when no later hour beats the 5% margin', () => {
    // Later hours are cheaper, but only by <5% (current 100, threshold 95;
    // later hours 96/98) — keep the safer earlier slot.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 2 }),
      steps: defaultSteps,
      buckets: deferralBuckets([100, 96, 98, 97]),
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: true,
    });

    expect(plan.currentHourFacts.cheaperHourAhead).toBe(false);
    expect(plan.currentHourClaim).toBe('claimed');
  });

  it('does not defer into the deadline-reserve hour even when it is cheaper', () => {
    // deadlineMarginMs = 1h ⇒ h3 (NOW+3h..NOW+4h) is the reserve segment. The
    // only sub-threshold hour is that reserve hour, so eligibility is false.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 2, deadlineMarginMs: HOUR_MS }),
      steps: defaultSteps,
      buckets: deferralBuckets([100, 100, 100, 50]),
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: true,
    });

    expect(plan.currentHourFacts.cheaperHourAhead).toBe(false);
    expect(plan.currentHourClaim).toBe('claimed');
  });

  it('keeps the hour when the current hour price is free or negative', () => {
    // current ≤ 0 ⇒ heat now while it is free; never defer away from it.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 2 }),
      steps: defaultSteps,
      buckets: deferralBuckets([0, -5, -5, -5]),
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: true,
    });

    expect(plan.currentHourFacts.cheaperHourAhead).toBe(false);
    expect(plan.currentHourClaim).toBe('claimed');
  });

  it('price-defers the hour when a later hour has a negative price', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 2 }),
      steps: defaultSteps,
      buckets: deferralBuckets([100, -2, 100, 100]),
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: true,
    });

    expect(plan.currentHourFacts.cheaperHourAhead).toBe(true);
    expect(plan.currentHourClaim).toBe('released');
  });

  it('keeps the hour when the only cheaper later hour carries no booked load', () => {
    // h1 is cheaper but capped to zero by its daily-budget/headroom forecast, so
    // the allocation books nothing into it — it won't carry the deferred load, and
    // releasing toward it would just push the load into the pricier committed
    // hours. No other hour beats the margin.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 2 }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral', { price: 100 }),
        bucket(1, 'neutral', { price: 50, maxUsefulEnergyKWh: 0 }),
        bucket(2, 'neutral', { price: 100 }),
        bucket(3, 'neutral', { price: 100 }),
      ],
      commitment: { kind: 'committed', hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1 }] },
      aheadOfHourMilestone: true,
    });

    expect(plan.currentHourFacts.cheaperHourAhead).toBe(false);
    expect(plan.currentHourClaim).toBe('claimed');
  });

  it('releases an unbooked current hour as idle, not as a price deferral', () => {
    // No commitment + the current hour is less preferred, so the allocator books
    // the preferred future hour and leaves the current hour at 0 kWh — it is
    // already idle, so there is nothing to defer.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      commitment: { kind: 'uncommitted' },
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 1 }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'avoid', { price: 100 }),
        bucket(1, 'preferred', { price: 50 }),
        bucket(2, 'preferred', { price: 50 }),
      ],
      aheadOfHourMilestone: true,
    });

    expect(plan.currentBucket?.plannedUsefulEnergyKWh ?? 0).toBe(0);
    expect(plan.currentHourClaim).toBe('released');
  });

  // Cold-start release: the floor step (low = 1 kW) can't fit the need, so the
  // cheapest-first allocator spills the residual onto the expensive current hour
  // — but the device can climb (max = 3 kW) and the meaningfully-cheaper future
  // hours cover the FULL need at that step, so the current hour is released.
  // defaultSteps = off/low(1)/medium(2)/max(3); PRICE_BY_TIER avoid=100, preferred=10.
  it('cold-start releases: expensive current hour, need fits the cheaper future at the climbed step', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({ kind: 'temperature', energyNeededKWh: 5 }), // > floor capacity (4h × 1 kW), ≤ climb in 3 cheap hours (3 × 3)
      steps: defaultSteps,
      buckets: [bucket(0, 'avoid'), bucket(1, 'preferred'), bucket(2, 'preferred'), bucket(3, 'preferred')],
      commitment: { kind: 'uncommitted' },
    });

    // The floor allocation DID spill onto the expensive current hour (the false premise)…
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBeGreaterThan(0);
    // …but the cold-start release fires so admission idles it.
    expect(plan.currentHourFacts.coldStartFeasible).toBe(true);
    expect(plan.currentHourClaim).toBe('released');
  });

  it('is not cold-start feasible when no future hour is meaningfully cheaper than now', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({ kind: 'temperature', energyNeededKWh: 5 }),
      steps: defaultSteps,
      // Current hour is the cheapest; later hours are dearer → nothing to defer toward.
      buckets: [bucket(0, 'preferred'), bucket(1, 'avoid'), bucket(2, 'avoid'), bucket(3, 'avoid')],
      commitment: { kind: 'uncommitted' },
    });

    expect(plan.currentHourFacts.coldStartFeasible).toBe(false);
  });

  it('is not cold-start feasible when the cheaper future cannot cover the need even at the climbed step', () => {
    // Only one cheaper future hour (h1) at max 3 kW = 3 kWh < 5 kWh need → the
    // expensive current hour is genuinely needed, so do not release it.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({ kind: 'temperature', energyNeededKWh: 5, deadlineAtMs: NOW_MS + (2 * HOUR_MS) }),
      steps: defaultSteps,
      buckets: [bucket(0, 'avoid'), bucket(1, 'preferred')],
      commitment: { kind: 'uncommitted' },
    });

    expect(plan.currentHourFacts.coldStartFeasible).toBe(false);
  });

  it('is not cold-start feasible for a single-step device (no climb capacity)', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({ kind: 'temperature', energyNeededKWh: 5 }),
      steps: [{ id: 'off', usefulPowerKw: 0, admissionPowerKw: 0 }, { id: 'low', usefulPowerKw: 1, admissionPowerKw: 1 }],
      buckets: [bucket(0, 'avoid'), bucket(1, 'preferred'), bucket(2, 'preferred'), bucket(3, 'preferred')],
      commitment: { kind: 'uncommitted' },
    });

    expect(plan.currentHourFacts.coldStartFeasible).toBe(false);
  });

  it('is not cold-start feasible when the current hour is free or negative', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      aheadOfHourMilestone: false,
      nowMs: NOW_MS,
      objective: objective({ kind: 'temperature', energyNeededKWh: 5 }),
      steps: defaultSteps,
      buckets: [bucket(0, 'avoid', { price: 0 }), bucket(1, 'preferred'), bucket(2, 'preferred'), bucket(3, 'preferred')],
      commitment: { kind: 'uncommitted' },
    });

    expect(plan.currentHourFacts.coldStartFeasible).toBe(false);
  });
});

// Booking is decided by price, not by forecast room (`bookBuckets`).
describe('booking hours by price', () => {
  const bookedIds = (plan: ReturnType<typeof planDeferredObjectiveHorizon>): string[] => (
    plan.plannedBuckets.filter((bucket) => bucket.booked).map((bucket) => bucket.sourceBucketId)
  );

  it('books a cheaper hour the forecast left no room for at 0 kWh, and claims it', () => {
    // h0 is the cheapest but has no room, so the 2 kWh go to h1 and h2. h0 is
    // cheaper than the dearest of those, so it is booked with nothing promised.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 2 }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral', { price: 30, maxUsefulEnergyKWh: 0 }),
        bucket(1, 'neutral', { price: 50 }),
        bucket(2, 'neutral', { price: 60 }),
        bucket(3, 'neutral', { price: 90 }),
      ],
      commitment: { kind: 'uncommitted' },
      aheadOfHourMilestone: false,
    });

    expect(bookedIds(plan)).toEqual(['h0', 'h1', 'h2']);
    expect(plan.currentBucket).toMatchObject({ plannedUsefulEnergyKWh: 0, booked: true });
    expect(plan.currentHourClaim).toBe('claimed');
  });

  it('does not book a same-price hour the plan does not need', () => {
    // A flat curve would otherwise claim every hour of the horizon.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 1 }),
      steps: defaultSteps,
      buckets: [bucket(0, 'neutral', { price: 50, maxUsefulEnergyKWh: 0 }), bucket(1), bucket(2), bucket(3)],
      commitment: { kind: 'uncommitted' },
      aheadOfHourMilestone: false,
    });

    expect(bookedIds(plan)).toEqual(['h1']);
    expect(plan.currentHourClaim).toBe('released');
  });

  it('books every hour, the empty ones at 0 kWh, when the task cannot finish', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 20 }),
      steps: defaultSteps,
      buckets: [
        bucket(0, 'neutral', { price: 90, maxUsefulEnergyKWh: 0 }),
        bucket(1, 'neutral', { price: 30 }),
        bucket(2, 'neutral', { price: 30 }),
        bucket(3, 'neutral', { price: 30 }),
      ],
      commitment: { kind: 'uncommitted' },
      aheadOfHourMilestone: false,
    });

    expect(plan.status).toBe('cannot_meet');
    expect(bookedIds(plan)).toEqual(['h0', 'h1', 'h2', 'h3']);
    expect(plan.currentHourClaim).toBe('claimed');
  });

  it('keeps the deadline reserve a fallback rather than booking it at 0 kWh', () => {
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 1, deadlineMarginMs: HOUR_MS }),
      steps: defaultSteps,
      buckets: [bucket(0, 'neutral', { price: 60 }), bucket(1, 'neutral', { price: 70 }),
        bucket(2, 'neutral', { price: 80 }), bucket(3, 'neutral', { price: 10, maxUsefulEnergyKWh: 0 })],
      commitment: { kind: 'uncommitted' },
      aheadOfHourMilestone: false,
    });

    expect(plan.plannedBuckets.filter((bucket) => bucket.reserve).every((bucket) => !bucket.booked)).toBe(true);
  });

  it('fills a committed energy floor before an earlier hour booked at 0 kWh', () => {
    // h0 was saved booked at 0 kWh, h2 with energy. The 0 kWh booking is not an
    // energy floor, so the committed phase does not fill it first just because it
    // is earlier; h2 is cheaper and carries the need.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 1 }),
      steps: defaultSteps,
      buckets: [bucket(0, 'neutral', { price: 50 }), bucket(1, 'neutral', { price: 90 }),
        bucket(2, 'neutral', { price: 40 }), bucket(3, 'neutral', { price: 90 })],
      commitment: {
        kind: 'committed',
        hours: [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 0 }, { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 }],
      },
      aheadOfHourMilestone: false,
    });

    expect(plannedBySourceBucket(plan.plannedBuckets, 'h0')).toBe(0);
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h2')).toBeCloseTo(1);
  });
});

describe('booking hours for a task that finishes by climbing', () => {
  it('releases an expensive hour a feasible_above_floor task does not need', () => {
    // The floor step (1 kW) cannot fit 5 kWh in the two cheap hours, but the top step
    // (3 kW) can, so the task finishes by climbing: `step_power`, not "needs every
    // hour". The expensive current hour stays unbooked and released.
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: NOW_MS,
      objective: objective({ energyNeededKWh: 5, deadlineAtMs: NOW_MS + 3 * HOUR_MS }),
      steps: defaultSteps,
      buckets: [bucket(0, 'neutral', { price: 200, maxUsefulEnergyKWh: 0 }), bucket(1, 'neutral', { price: 20 }),
        bucket(2, 'neutral', { price: 20 })],
      commitment: { kind: 'uncommitted' },
      aheadOfHourMilestone: false,
    });

    expect(plan.statusDetail).toBe('feasible_above_floor');
    expect(plan.currentBucket?.booked).toBe(false);
    expect(plan.currentHourClaim).toBe('released');
  });
});


describe('EV departure allocation', () => {
  const low = { id: '6a', usefulPowerKw: 1.38, admissionPowerKw: 1.38 };
  const high = { id: '16a', usefulPowerKw: 3.68, admissionPowerKw: 3.68 };
  const input: DeferredObjectiveHorizonInput = {
    nowMs: NOW_MS,
    objective: objective({ deadlineAtMs: NOW_MS + 20 * HOUR_MS, deadlineMarginMs: HOUR_MS, energyNeededKWh: 25 }),
    steps: [low, high],
    buckets: Array.from({ length: 20 }, (_, hour) => bucket(hour, hour < 18 ? 'preferred' : 'avoid', {
      reservedHeadroomKw: 10,
    })),
    powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
    commitment: { kind: 'uncommitted' },
    aheadOfHourMilestone: false,
  };
  const request: DepartureTailInput = {
    prior: undefined,
    step: low,
    remainingUnits: 50,
    currentValue: 40,
    candidates: [
      { targetBeforePercent: 88, energy: { ...ZERO_ENERGY_RESOLUTION, energyNeededKWh: 1, energyExpectedKWh: 1, reasonCode: null } },
    ],
  };

  it('books the terminal SoC range separately at minimum current without consuming the ordinary reserve verdict', () => {
    const plan = planDepartureTail(input, request);
    expect(plan.departureTail).toEqual({
      kind: 'scheduled', startsAtMs: NOW_MS + 19 * HOUR_MS, targetBeforePercent: 88,
    });
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(25);
    expect(plan.usesDeadlineReserve).toBe(false);
    expect(plan.status).toBe('on_track');
    const final = plan.plannedBuckets.find((entry) => entry.startMs === NOW_MS + 19 * HOUR_MS);
    expect(final).toMatchObject({ plannedUsefulEnergyKWh: 1, plannedAdmissionPowerKw: low.admissionPowerKw });
    expect(plannedBySourceBucket(plan.plannedBuckets, 'h18')).toBe(0);
  });

  it('keeps a physically possible committed tail when the forecast no longer fits', () => {
    const { departureTail: prior } = planDepartureTail(input, request);
    const nowMs = NOW_MS + 19 * HOUR_MS;
    const revisedInput = {
      ...input,
      nowMs,
      objective: { ...input.objective, energyNeededKWh: 1, energyExpectedKWh: 1 },
      buckets: [bucket(19, 'avoid', { reservedHeadroomKw: 0.4 })],
    };
    const plan = planDepartureTail(revisedInput, { ...request, prior, currentValue: 88, remainingUnits: 2 });
    expect(plan.departureTail).toEqual(prior);
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(0.4);
    expect(plan.status).not.toBe('on_track');

    const tooLate = planDepartureTail({ ...revisedInput, nowMs: nowMs + 45 * 60_000 }, {
      ...request, prior, currentValue: 88, remainingUnits: 2,
    });
    expect(tooLate.departureTail).toEqual({ ...prior, kind: 'lost' });
  });

  it('leaves the tail undecided while published prices end before ready-by', () => {
    const plan = planDepartureTail({ ...input, buckets: input.buckets.slice(0, 18) }, request);
    expect(plan.departureTail).toBeUndefined();
    expect(planDepartureTail(input, { ...request, prior: plan.departureTail }).departureTail)
      .toMatchObject({ kind: 'scheduled' });
  });

  it('falls back to ordinary charging when the terminal headroom is unknown', () => {
    const buckets = input.buckets.map((entry, index) => index === 19
      ? { ...entry, reservedHeadroomKw: undefined } : entry);
    const plan = planDepartureTail({ ...input, buckets }, request);
    expect(plan.departureTail).toEqual({ kind: 'fallback' });
    expect(plan.plannedUsefulEnergyKWh).toBeCloseTo(25);
    expect(planDepartureTail(input, { ...request, prior: plan.departureTail, candidates: [] }).departureTail)
      .toEqual({ kind: 'fallback' });
  });
});
