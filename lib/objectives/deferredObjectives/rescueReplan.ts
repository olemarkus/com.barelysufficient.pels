import { planDepartureTail } from './departureTail';
export { resolveDepartureTailInput, withDepartureTailExecution } from './departureTail';
import type { DeferredObjectiveHorizonInput } from './types';
import { DEADLINE_RESERVE_MS } from './deadline';
import { planDeferredObjectiveHorizon } from './horizonPlanner';
import {
  buildDeferredObjectivePolicyHorizon,
  resolveDeferredObjectivePowerLimit,
  resolveKnownPriceCoverageEnd,
  type DeferredObjectivePolicyHorizonInputs,
  type DeferredObjectivePolicyHorizonResult,
} from './policyHorizon';
import { NO_LOWER_RANKED_POWER } from './lowerRankedPower';
import type { ScheduledDeferredObjective } from './priorityAllocation';
import type { DeferredObjectiveEnergyResolution } from './profileEnergyResolution';
import type { TaskAllocationPreference } from './resolveCommittedHours';
import type { DeferredObjectiveHorizonPlan, DeferredObjectiveStep } from './types';
import { smoothEvChargingPlan } from './evChargingSessionSmoothing';
import { withPartialPriceSchedule } from './partialPriceSchedule';
import { resolveGoalDepartureMode } from './goalDepartureMode';
import { getActiveObjectiveSteps, normalizeObjectiveSteps } from './stepSelection';

// Reserve a flat 1-hour safety buffer before the deadline. The horizon planner
// allocates into the primary window (now → deadline − reserve) first and only dips
// into the reserve hour when every earlier hour is fully booked; crossing into the
// reserve flips the diagnostic to `at_risk` so users get actionable warning time.

type ResolvedHorizonBuckets = Extract<DeferredObjectivePolicyHorizonResult, { reasonCode: null }>['buckets'];

export function horizonRankReserves(task: ScheduledDeferredObjective, limitLowerPriority: boolean) {
  // `fullyReserved` resolved here, at the rescue boundary that already owns
  // rescue-permission interpretation. Each bucket then plans the highest step its
  // forecast room admits (`resolveStepForBucket`), where the room is the planning
  // ceiling less the house-load forecast and higher-priority reserves. Two
  // conditions:
  //  1. every higher-ranked device has either its governing task's timed
  //     booking or its own reserve in that forecast (`DevicePowerReserves`). A
  //     higher-ranked device can never be displaced, so its draw must be in the
  //     forecast. A device with neither a known maximum step nor history for
  //     every hour cannot provide that bound, so its lower task stays at the
  //     minimum-step floor until the producer can resolve it.
  //  2. the same reserve of the lower-ranked devices is known in that hour, or the task may limit them
  //     ("May limit lower-priority devices" 'always'). Without the permission the
  //     task does not step up into their room, so a promoted step leaves it to them.
  // The daily budget bounds each bucket's energy, not the step, so "May go over
  // daily budget" plays no part here.
  return {
    fullyReserved: task.higherRankedLoadAccountedFor,
    lowerRankedReserve: limitLowerPriority ? NO_LOWER_RANKED_POWER : task.lowerRankedPower,
  };
}

// Resolve the horizon plan, applying the "exempt from budget" permission when it is set
// to 'always' (the only mode the action card sets in phase 1): the policy horizon is
// rebuilt with the per-bucket daily-budget cap lifted, so the device plans against the
// higher capacity from the start. This relaxes only the soft daily-budget throttle;
// physical capacity stays enforced downstream (admission / capacity guard). The 'at_risk'
// mode — re-solve only when the baseline would miss, with hysteresis so the rescue can't
// flap as it removes its own trigger — is phase 2.
//
// `profileEnergy` carries the buffered `energyNeededKWh` and its mean-based pair
// `energyExpectedKWh`; the planner uses the gap (`needed − expected = k·SE`) to
// soften a floor shortfall to `at_risk`/`estimate_uncertain` when only the
// variance buffer causes the gap. `null` for legacy/bootstrap profiles collapses
// the margin to zero. `horizonInputs`
// is what `policyHorizon` was built from; the exempt rebuild reuses it with the
// cap lifted, so its buckets source price and carry the same per-bucket
// room forecast as the baseline, which a fully-reserved task on
// the exempt rebuild still needs for Slice 2's floor-step promotion.
export const resolveHorizonPlanWithRescue = (
  task: ScheduledDeferredObjective,
  profileEnergy: Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }>,
  steps: DeferredObjectiveStep[],
  activeCommitment: TaskAllocationPreference | undefined,
  policyHorizon: Extract<DeferredObjectivePolicyHorizonResult, { reasonCode: null }>,
  horizonInputs: DeferredObjectivePolicyHorizonInputs,
): DeferredObjectiveHorizonPlan => {
  const { deviceId, objective, departure, chargingContinuity, continuousHeating } = task;
  const commitment = activeCommitment?.commitmentHours;
  const { rescuePermissions } = task;
  const reserves = horizonRankReserves(task, rescuePermissions.limitLowerPriority);
  const powerLimit = resolveDeferredObjectivePowerLimit(horizonInputs.powerLimits, horizonInputs.hasSolarProduction);
  const coveredUntilMs = resolveKnownPriceCoverageEnd(horizonInputs);
  const isPartial = coveredUntilMs !== null && coveredUntilMs < objective.deadlineAtMs;
  const planForBuckets = (
    buckets: ResolvedHorizonBuckets,
  ): DeferredObjectiveHorizonPlan => {
    const latest = resolveGoalDepartureMode(objective) === 'latest';
    const allocationInput: DeferredObjectiveHorizonInput = {
      nowMs: horizonInputs.nowMs,
      objective: {
        id: `${deviceId}:${objective.kind}`,
        kind: objective.kind,
        enforcement: objective.enforcement,
        energyNeededKWh: profileEnergy.energyNeededKWh,
        energyExpectedKWh: profileEnergy.energyExpectedKWh ?? undefined,
        ...reserves,
        deadlineAtMs: objective.deadlineAtMs,
        deadlineMarginMs: DEADLINE_RESERVE_MS,
        ...(latest ? { allocationOrder: 'latest' as const } : {}),
        continuousHeating,
      },
      steps,
      buckets,
      powerLimit,
      commitment: commitment === undefined
        ? { kind: 'uncommitted' }
        : { kind: 'committed', hours: commitment },
    };
    const plan = departure === undefined ? planDeferredObjectiveHorizon(allocationInput)
      : planDepartureTail(allocationInput, departure);
    const pricedPlan = chargingContinuity.kind === 'off'
      ? plan : smoothEvChargingPlan(plan, steps, horizonInputs.priceHorizon, commitment, chargingContinuity);
    if (!isPartial || pricedPlan.status === 'satisfied' || pricedPlan.status === 'invalid') return pricedPlan;
    const ceilingKw = powerLimit.kind === 'limited' ? powerLimit.admissionCeilingKw : null;
    const slowest = getActiveObjectiveSteps(normalizeObjectiveSteps(steps))
      .find((step) => ceilingKw === null || step.admissionPowerKw <= ceilingKw);
    return withPartialPriceSchedule(
      { ...pricedPlan, pricesAvailableUpToMs: coveredUntilMs },
      slowest?.usefulPowerKw,
      activeCommitment?.latest.partialPriceSchedule,
    );
  };

  if (!rescuePermissions.budgetExempt) {
    return planForBuckets(policyHorizon.buckets);
  }
  const exemptHorizon = buildDeferredObjectivePolicyHorizon({ ...horizonInputs, exemptFromBudget: true });
  if (exemptHorizon.reasonCode) {
    // Exempt rebuild failed — fall back to the budget-capped baseline.
    return planForBuckets(policyHorizon.buckets);
  }
  return planForBuckets(exemptHorizon.buckets);
};
