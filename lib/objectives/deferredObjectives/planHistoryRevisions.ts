import type {
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  DeferredObjectivePlanHistoryRevisionLogEntry,
  DeferredObjectivePlanHistoryRevisionSnapshot,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { bookingStartMs, hoursWithPlannedEnergy } from '../../../packages/shared-domain/src/deferredPlanBookedHours';
import { plannedDurationHours } from './plannedDuration';

// Keep recent revisions. The original commitment has its own snapshot.
export const MAX_REVISIONS_PER_ENTRY = 64;

// Returns whichever snapshot has the richer schedule (more hours with energy; a 0 kWh
// booking promises nothing). Ties keep the existing snapshot so we don't churn
// identity on byte-equivalent schedules. `null` always loses to a real snapshot.
export const pickRicherSnapshot = (
  current: DeferredObjectivePlanHistoryRevisionSnapshot | null,
  candidate: DeferredObjectivePlanHistoryRevisionSnapshot | null,
): DeferredObjectivePlanHistoryRevisionSnapshot | null => {
  if (!candidate) return current;
  if (!current) return candidate;
  return hoursWithPlannedEnergy(candidate.hours).length > hoursWithPlannedEnergy(current.hours).length
    ? candidate
    : current;
};

export const captureRevisionSnapshot = (
  revision: DeferredObjectiveActivePlanRevisionV1,
  plan: DeferredObjectiveActivePlanV1 | undefined,
): DeferredObjectivePlanHistoryRevisionSnapshot => {
  const { floorShortfallCause, energyNeededKWh } = revision;
  const energyExpectedKWh = revision.energyExpectedKWh ?? energyNeededKWh;
  const planningSpeedKw = plan?.initialPlanningSpeedKw;
  return {
    hours: revision.hours.map((hour) => ({ ...hour })),
    energyNeededKWh: revision.energyNeededKWh,
    planStatus: revision.planStatus,
    revisedAtMs: revision.revisedAtMs,
    progressDirection: revision.progressDirection ?? 'increasing',
    ...(energyExpectedKWh > 0 ? { energyExpectedKWh } : {}),
    ...(floorShortfallCause && floorShortfallCause !== 'none' ? { floorShortfallCause } : {}),
    ...captureRate(plan?.kwhPerUnitProvenance),
    ...(planningSpeedKw !== undefined ? { planningSpeedKw } : {}),
  };
};

function captureRate(provenance: DeferredObjectiveActivePlanV1['kwhPerUnitProvenance']) {
  if (!provenance) return {};
  const { acceptedSamples, kWhPerUnit } = provenance;
  const rateConfidence = provenance.displayConfidence ?? provenance.confidence;
  return {
    ...(kWhPerUnit !== null && kWhPerUnit > 0 ? { kwhPerUnitMean: kWhPerUnit } : {}),
    ...(rateConfidence != null ? { rateConfidence } : {}),
    ...(acceptedSamples > 0 ? { acceptedSamples } : {}),
  };
}

// The first revision belongs to the original snapshot. Time identifies later
// revisions even when a plan reset restarts its revision counter.
export const appendRevisionLogIfNew = (
  existing: readonly DeferredObjectivePlanHistoryRevisionLogEntry[],
  previousFinalPlan: DeferredObjectivePlanHistoryRevisionSnapshot | null,
  nextRevision: DeferredObjectiveActivePlanRevisionV1,
): DeferredObjectivePlanHistoryRevisionLogEntry[] => {
  if (nextRevision.revision <= 1) return existing.slice();
  if (previousFinalPlan?.revisedAtMs === nextRevision.revisedAtMs) return existing.slice();
  if (existing.some((entry) => entry.atMs === nextRevision.revisedAtMs)) return existing.slice();
  const previousHours = previousFinalPlan?.hours ?? [];
  const { hoursAdded, hoursRemoved } = diffHourSchedules(previousHours, nextRevision.hours);
  return [...existing.slice(1 - MAX_REVISIONS_PER_ENTRY), {
    atMs: nextRevision.revisedAtMs,
    reasonId: nextRevision.reason,
    hoursAdded,
    hoursRemoved,
  }];
};

// Symmetric-difference duration, in hours. Changing the source grid without
// changing coverage is quiet; adding one quarter records 0.25 hours.
const diffHourSchedules = (
  previous: readonly DeferredObjectivePlanInterval[],
  next: readonly DeferredObjectivePlanInterval[],
): { hoursAdded: number; hoursRemoved: number } => {
  const overlaps = hoursWithPlannedEnergy(previous).flatMap((left) => (
    hoursWithPlannedEnergy(next).flatMap((right) => {
      const startsAtMs = Math.max(bookingStartMs(left), bookingStartMs(right));
      const endsAtMs = Math.min(left.endsAtMs, right.endsAtMs);
      return endsAtMs > startsAtMs ? [{ startsAtMs, endsAtMs, plannedKWh: 1 }] : [];
    })
  ));
  const sharedHours = plannedDurationHours(overlaps);
  return {
    hoursAdded: Math.max(0, plannedDurationHours(next) - sharedHours),
    hoursRemoved: Math.max(0, plannedDurationHours(previous) - sharedHours),
  };
};
