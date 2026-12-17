import { isInDeadlineReserve } from './deadline';
import type { AssessedTaskProgress } from './taskCompletion';
import { buildAllocatedTaskEvaluation } from './taskEvaluationProducer';
import type {
  DeferredObjectiveActivePlanFloorShortfallCause,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveEnergyResolution } from './profileEnergyResolution';
import { isObjectiveProgressSatisfied, type DeferredObjectiveProgressResolution } from './diagnosticProgress';
import type { FrozenReadInputs } from './frozenHorizonPlan';
import {
  buildDeferredObjectivePolicyHorizon,
  type DeferredObjectivePolicyHorizonInputs,
  type DeferredObjectivePolicyHorizonResult,
} from './policyHorizon';
import type { DeferredObjectiveHorizonPlan, DeferredObjectiveStep } from './types';
import { shouldPreserveFrozenDeparture } from './departureTail';
import type { ContextualDeferredObjective, OrderedDeferredObjective } from './priorityAllocation';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { ObjectiveDeviceInput } from '../../objectives/types';
import {
  buildKnownEnergyFields,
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

export function resolveDeadlineBoundFrozenReadInputs(
  task: ContextualDeferredObjective, nowMs: number, keepElapsedSchedule = false,
): FrozenReadInputs | null {
  const { objective, commitment } = task;
  if (objective.deadlineAtMs <= nowMs || commitment.kind !== 'accepted') return null;
  const { latest, authority } = commitment;
  const currentHourStartMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
  if (!keepElapsedSchedule && !isInDeadlineReserve(nowMs, objective.deadlineAtMs)
    && latest.partialPriceSchedule?.fallbackStartsAtMs === undefined
    && !latest.hours.some((hour) => hour.endsAtMs > currentHourStartMs)) return null;
  return {
    planStatus: latest.planStatus,
    floorShortfallCause: toKnownFloorShortfallCause(latest.floorShortfallCause),
    budgetContributedToShortfall: latest.budgetContributedToShortfall === true,
    hours: latest.hours,
    drawWindows: authority.actions,
    departureTail: commitment.departureTail,
    partialPriceSchedule: latest.partialPriceSchedule,
  };
}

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
// persisted commitment, skipping the allocator. Mirrors `buildFreshDiagnostic`,
// the shape `buildDiagnosticWithPolicyHorizon` returns on the fresh path.
export const buildFrozenDiagnostic = (
  task: OrderedDeferredObjective,
  base: DeferredObjectiveDiagnostic,
  progress: Extract<AssessedTaskProgress, { reasonCode: null }>,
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
    ...base,
    currentValue: progress.currentValue,
    evaluation,
    trajectory: { kind: 'resolved', status: horizonPlan.status },
    reasonCode: horizonPlan.statusDetail,
    ...buildKnownEnergyFields({ objective, profileEnergy }),
    horizonBucketCount: frozenRead.hours.length,
    ...(liveStepsUnavailable ? { liveStepsUnavailable: true as const } : {}),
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
