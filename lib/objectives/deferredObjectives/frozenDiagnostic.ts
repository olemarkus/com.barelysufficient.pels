import { isInDeadlineReserve } from './deadline';
import { reportAppliedPermissions } from './completionDiagnostic';
import { buildAllocatedTaskEvaluation } from './taskEvaluationProducer';
import type {
  DeferredObjectiveActivePlanFloorShortfallCause,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveEnergyResolution } from './profileEnergyResolution';
import { isObjectiveProgressSatisfied, type DeferredObjectiveProgressResolution } from './diagnosticProgress';
import { resolveActiveCommittedPlan } from './resolveCommittedHours';
import type { FrozenDrawWindow, FrozenReadInputs } from './frozenHorizonPlan';
import {
  buildDeferredObjectivePolicyHorizon,
  type DeferredObjectivePolicyHorizonInputs,
  type DeferredObjectivePolicyHorizonResult,
} from './policyHorizon';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeferredObjectiveHorizonPlan, DeferredObjectiveStep } from './types';
import { shouldPreserveFrozenDeparture } from './departureTail';
import type { OrderedDeferredObjective } from './priorityAllocation';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { ObjectiveDeviceInput, ObjectiveProgressDirectionRead } from '../../objectives/types';
import {
  buildKnownEnergyFields,
  mergeProgressFields,
} from './diagnosticFields';



// Persisted-cause classification for the frozen read. `isOptionalFloorShortfallCause`
// (`activePlanSettings.ts`) deliberately admits ANY string, so a cause written by a
// newer build survives rehydration on an older one. That was harmless while the field
// only fed UI recourse copy; it now feeds a control decision through
// `resolveCurrentHourClaim`.
//
// This changes no behaviour today — an unrecognised string already misses that
// resolver's known-cause set and degrades to `'released'`. It makes the degradation
// INTENTIONAL rather than incidental: the adapter that reads persisted settings owns
// the complete classification (root `AGENTS.md`, "Validation belongs at the
// boundary"), so a later change to how the resolver handles an unmatched cause cannot
// silently turn an unknown string into a claim on the hour. Non-string garbage cannot
// reach here — the validator rejects it — so `'none'` covers both absence and any
// forward-compat string.
const KNOWN_FLOOR_SHORTFALL_CAUSES: ReadonlySet<string> = new Set([
  'budget', 'step_power', 'estimate', 'time_capacity', 'higher_priority_load', 'none',
]);
const toKnownFloorShortfallCause = (
  value: DeferredObjectiveActivePlanFloorShortfallCause | undefined,
): DeferredObjectiveActivePlanFloorShortfallCause => (
  typeof value === 'string' && KNOWN_FLOOR_SHORTFALL_CAUSES.has(value) ? value : 'none'
);

// Resolve the frozen-read inputs for the per-cycle (mid-hour) path, or null when
// the allocator must run instead. A frozen read requires a coherent active plan
// (`commitment` + `latest`) whose commitment still covers the active hour; legacy
// or corrupt shapes without `latest` are left to the fresh path. See
// execution-adaptation.md ("Interaction with the per-cycle frozen read"). The
// caller decides whether to use this vs re-plan — re-planning runs the allocator only at
// the `:58` settle AND when the price horizon is available, so a committed device
// is never dropped to inactive on a transient horizon gap.
const resolveFrozenReadInputs = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progressDirection: ObjectiveProgressDirectionRead,
  nowMs: number,
  activePlans: DeferredObjectiveActivePlansV2,
  keepElapsedSchedule: boolean,
): FrozenReadInputs | null => {
  const activePlan = resolveActiveCommittedPlan(
    deviceId,
    objective,
    progressDirection,
    activePlans,
  );
  if (activePlan === undefined) return null;
  const { latest } = activePlan;
  // Keep the existing all-elapsed recovery on the hourly clock. Ending the last
  // quarter is a control transition, not permission for an extra allocation.
  const currentHourStartMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
  // An idle task still governs the intervals it intentionally did not book.
  if (!keepElapsedSchedule && latest.partialPriceSchedule?.fallbackStartsAtMs === undefined
    && !activePlan.commitmentHours.some((hour) => hour.endsAtMs > currentHourStartMs)) {
    return null;
  }
  return {
    planStatus: latest.planStatus,
    floorShortfallCause: toKnownFloorShortfallCause(latest.floorShortfallCause),
    budgetContributedToShortfall: latest.budgetContributedToShortfall === true,
    // Settled revision's hours (freshest floored plan). The active-plan accessor
    // already rejected legacy/corrupt shapes without a latest revision, so the
    // frozen path never falls back to the commitment floor for control data.
    hours: latest.hours,
    ...(activePlan.departureTail ? { departureTail: activePlan.departureTail } : {}),
    drawWindows: resolveDrawWindows(latest, objective.deadlineAtMs),
    ...(latest.partialPriceSchedule === undefined ? {} : { partialPriceSchedule: latest.partialPriceSchedule }),
  };
};

// The settled revision's exact segments, or, for a revision saved before they
// were recorded, one window per booked hour from its covered start to the hour's
// end, clipped to the deadline (the same shape the recorder synthesizes for such
// an hour, `buildReservationSegmentsFromHorizonPlan`).
const resolveDrawWindows = (
  latest: DeferredObjectiveActivePlanRevisionV1,
  deadlineAtMs: number,
): FrozenDrawWindow[] => latest.reservationSegments?.map(({ startMs, endMs, plannedKWh }) => ({
  startMs, endMs, plannedKWh,
})) ?? latest.hours.flatMap((hour) => {
  const startMs = hour.coversFromMs ?? hour.startsAtMs;
  const endMs = Math.min(hour.endsAtMs, deadlineAtMs);
  return hour.plannedKWh > 0 && endMs > startMs ? [{ startMs, endMs, plannedKWh: hour.plannedKWh }] : [];
});

export const resolveDeadlineBoundFrozenReadInputs = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progressDirection: ObjectiveProgressDirectionRead,
  nowMs: number,
  activePlans: DeferredObjectiveActivePlansV2,
  keepElapsedSchedule = false,
): FrozenReadInputs | null => (
  objective.deadlineAtMs > nowMs
    ? resolveFrozenReadInputs(
      deviceId, objective, progressDirection, nowMs, activePlans,
      keepElapsedSchedule || isInDeadlineReserve(nowMs, objective.deadlineAtMs),
    )
    : null
);

// Stand-in for the frozen mid-hour path, where the allocator is skipped so the
// policy horizon is unused. (Also reused when the price horizon is temporarily
// unavailable but a commitment exists — we serve frozen rather than going inactive.)
export const EMPTY_POLICY_HORIZON: Extract<DeferredObjectivePolicyHorizonResult, { reasonCode: null }> = {
  buckets: [],
  horizonBucketCount: 0,
  reasonCode: null,
};

export const buildDeadlineAwarePolicyHorizon = (
  params: DeferredObjectivePolicyHorizonInputs,
): DeferredObjectivePolicyHorizonResult => (
  params.deadlineAtMs <= params.nowMs ? EMPTY_POLICY_HORIZON : buildDeferredObjectivePolicyHorizon(params)
);

// Satisfied tasks retain their empty allocation horizon; other fresh allocations
// have already passed availability, progress, energy and executable-step gates.
export const buildTaskAllocationPolicyHorizon = (
  progress: DeferredObjectiveProgressResolution,
  inputs: DeferredObjectivePolicyHorizonInputs,
): Extract<DeferredObjectivePolicyHorizonResult, { reasonCode: null }> => {
  const horizon = isObjectiveProgressSatisfied(progress)
    ? EMPTY_POLICY_HORIZON : buildDeadlineAwarePolicyHorizon(inputs);
  return horizon.reasonCode === null ? horizon : EMPTY_POLICY_HORIZON;
};

// Assemble the diagnostic from the plan `buildFrozenHorizonPlan` replayed off the
// persisted commitment + live measured value (folded into
// `aheadOfHourMilestone`), skipping the allocator. Mirrors `buildFreshDiagnostic`,
// the shape `buildDiagnosticWithPolicyHorizon` returns on the fresh path.
export const buildFrozenDiagnostic = (
  task: OrderedDeferredObjective,
  base: DeferredObjectiveDiagnostic,
  progress: Extract<DeferredObjectiveProgressResolution, { reasonCode: null }>,
  profileEnergy: Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }>,
  frozenRead: FrozenReadInputs,
  horizonPlan: DeferredObjectiveHorizonPlan,
  // Log-visibility marker (see `diagnosticTypes.ts`): this frozen serve bridges a
  // live step-ladder gap, so the plan was replayed with no steps and
  // `expectedStepId` resolves null.
  liveStepsUnavailable: boolean,
): DeferredObjectiveDiagnostic => {
  const { deviceId, objective } = task;
  const evaluation = buildAllocatedTaskEvaluation(deviceId, objective, progress, horizonPlan);
  return {
    ...mergeProgressFields(base, progress.currentValue),
    evaluation,
    completion: evaluation.completion,
    trajectory: { kind: 'resolved', status: horizonPlan.status },
    reasonCode: horizonPlan.statusDetail,
    ...buildKnownEnergyFields({ objective, profileEnergy }),
    horizonBucketCount: frozenRead.hours.length,
    expectedStepId: horizonPlan.expectedStepId,
    ...(liveStepsUnavailable ? { liveStepsUnavailable: true as const } : {}),
    ...reportAppliedPermissions(evaluation),
    horizonPlan,
  };
};


/** Preserve a settled allocation when a fresh ladder or adapter is unavailable. */
export function resolveServedFrozenRead(
  liveStepsUnavailable: boolean,
  frozenFallback: FrozenReadInputs | null,
  replan: boolean,
  device: ObjectiveDeviceInput,
  steps: DeferredObjectiveStep[],
): FrozenReadInputs | null {
  const departureUnavailable = shouldPreserveFrozenDeparture(frozenFallback?.departureTail, device, steps);
  return !replan || liveStepsUnavailable || departureUnavailable ? frozenFallback : null;
}
