import { finalizeHorizonPlan } from './currentHourClaim';
import type { DeferredObjectiveDepartureTail } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  resolveDeparturePreheatStep, resolveDeparturePreheatSupport,
} from '../../../packages/shared-domain/src/departurePreheat';
import type { ObjectiveDeviceInput } from '../types';
import type { DeferredObjectiveEnergyResolution } from './profileEnergyResolution';
import type { DeferredObjectiveProgressResolution } from './diagnosticProgress';
import { resolveProgressEnergy } from './diagnosticFields';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { ObjectiveProfiles } from '../profileLadder';
import { planDeferredObjectiveHorizon } from './horizonPlanner';
import type { DeferredObjectiveHorizonInput, DeferredObjectiveHorizonPlan, DeferredObjectiveStep } from './types';

type KnownEnergy = Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }>;
type KnownProgress = Extract<DeferredObjectiveProgressResolution, { reasonCode: null }>;
type TailNeed = { targetBeforePercent: number; energy: KnownEnergy };
export type DepartureTailInput = {
  prior: DeferredObjectiveDepartureTail | undefined;
  step: DeferredObjectiveStep | null;
  candidates: TailNeed[];
  remainingUnits: number;
  currentValue: number;
  incompatible?: true;
};

const MAX_TAIL_PERCENT = 10;
const MIN_TAIL_PERCENT = 1;
const EPSILON = 0.001;

/** Resolve energy for the actual terminal SoC range, not a fraction of a banded total. */
export function resolveDepartureTailInput(
  objective: DeferredObjectiveSettingsEntry,
  device: ObjectiveDeviceInput,
  progress: KnownProgress,
  profiles: ObjectiveProfiles,
  steps: DeferredObjectiveStep[],
  prior: DeferredObjectiveDepartureTail | undefined,
): DepartureTailInput | undefined {
  if (objective.kind !== 'ev_soc' || objective.departureMode !== 'preheat') return undefined;
  const step = resolveLiveTailStep(device, steps);
  const incompatible = isProvenTailIncompatible(device);
  const progressFields = { remainingUnits: progress.remainingUnits, currentValue: progress.currentValue };
  const compatibility = incompatible ? { incompatible: true as const } : {};
  if (!step || progress.remainingUnits <= 0 || prior?.kind === 'fallback' || prior?.kind === 'lost') {
    return { prior, step, candidates: [], ...progressFields, ...compatibility };
  }
  const reachableTarget = progress.currentValue + progress.remainingUnits;
  const ceilings = prior?.kind === 'scheduled'
    ? [prior.targetBeforePercent]
    : Array.from({ length: Math.min(MAX_TAIL_PERCENT, Math.floor(progress.remainingUnits)) },
      (_, index) => reachableTarget - index - MIN_TAIL_PERCENT).reverse();
  const candidates = ceilings.flatMap((targetBeforePercent) => {
    const currentValue = Math.max(progress.currentValue, targetBeforePercent);
    if (currentValue >= reachableTarget) return [];
    const energy = resolveProgressEnergy(profiles, device, objective, reachableTarget - currentValue,
      { ...progress, currentValue, remainingUnits: reachableTarget - currentValue });
    return energy.reasonCode === null ? [{ targetBeforePercent, energy }] : [];
  });
  return { prior, step, candidates, ...progressFields, ...compatibility };
}

function remainingEarlyEnergy(
  input: DeferredObjectiveHorizonInput, tail: KnownEnergy,
): DeferredObjectiveHorizonInput['objective'] {
  const expected = input.objective.energyExpectedKWh;
  return {
    ...input.objective,
    energyNeededKWh: Math.max(0, input.objective.energyNeededKWh - tail.energyNeededKWh),
    ...(expected === undefined ? {} : {
      energyExpectedKWh: Math.max(0, expected - tail.energyExpectedKWh),
    }),
  };
}

/** Contiguous positive-energy terminal bookings must reach ready-by. */
function resolveTailStart(plan: DeferredObjectiveHorizonPlan): number | null {
  let edge = plan.horizonEndMs;
  for (let index = plan.plannedBuckets.length - 1; index >= 0; index -= 1) {
    const bucket = plan.plannedBuckets[index];
    if (!bucket || bucket.plannedUsefulEnergyKWh <= 0 || bucket.endMs !== edge) break;
    edge = bucket.startMs;
  }
  return edge === plan.horizonEndMs ? null : edge;
}

function withTail(
  plan: DeferredObjectiveHorizonPlan, tail: DeferredObjectiveDepartureTail,
): DeferredObjectiveHorizonPlan {
  return { ...plan, departureTail: tail };
}

const committedTailPlan = (
  early: DeferredObjectiveHorizonPlan | null,
  late: DeferredObjectiveHorizonPlan,
  input: DeferredObjectiveHorizonInput,
  tail: DeferredObjectiveDepartureTail,
): DeferredObjectiveHorizonPlan => {
  if (!early) return withTail({
    ...late,
    planningEndMs: Math.max(input.nowMs, input.objective.deadlineAtMs - input.objective.deadlineMarginMs),
    deadlineMarginMs: input.objective.deadlineMarginMs,
  }, tail);
  const status = early.status === 'at_risk' && late.status === 'on_track' ? early : late;
  return finalizeHorizonPlan({
    ...early,
    horizonEndMs: input.objective.deadlineAtMs,
    planningEndMs: Math.max(input.nowMs, input.objective.deadlineAtMs - input.objective.deadlineMarginMs),
    deadlineMarginMs: input.objective.deadlineMarginMs,
    energyNeededKWh: input.objective.energyNeededKWh,
    status: status.status,
    statusDetail: status.statusDetail,
    floorShortfallCause: status.floorShortfallCause,
    budgetContributedToShortfall: early.budgetContributedToShortfall || late.budgetContributedToShortfall,
    plannedBuckets: [...early.plannedBuckets, ...late.plannedBuckets.map((bucket) => ({ ...bucket, current: false }))],
    plannedUsefulEnergyKWh: early.plannedUsefulEnergyKWh + late.plannedUsefulEnergyKWh,
    unplannedUsefulEnergyKWh: early.unplannedUsefulEnergyKWh + late.unplannedUsefulEnergyKWh,
    departureTail: tail,
  });
};

type ScheduledTail = Extract<DeferredObjectiveDepartureTail, { startsAtMs: number }>;

function resolveLiveTailStep(
  device: ObjectiveDeviceInput, steps: DeferredObjectiveStep[],
): DeferredObjectiveStep | null {
  const executable = device.permittedChargingEnvelopes === undefined ? resolveDeparturePreheatStep(device) : null;
  return steps.find((candidate) => candidate.id === executable?.id) ?? null;
}

function resolveCommittedTailStep(
  device: ObjectiveDeviceInput, steps: DeferredObjectiveStep[],
): DeferredObjectiveStep | null {
  if (device.permittedChargingEnvelopes !== undefined) return null;
  const support = resolveDeparturePreheatSupport(device);
  // The committed tail previously established the write route. A temporary
  // route gap does not allow a higher rung of the still-observed current ladder.
  if (support.kind !== 'supported' && support.kind !== 'unavailable_route') return null;
  return steps.find((step) => step.id === support.step.id) ?? null;
}

function isProvenTailIncompatible(device: ObjectiveDeviceInput): boolean {
  return resolveDeparturePreheatSupport(device).kind === 'incompatible';
}

export function shouldPreserveFrozenDeparture(
  tail: DeferredObjectiveDepartureTail | undefined, device: ObjectiveDeviceInput, steps: DeferredObjectiveStep[],
): boolean {
  return tail?.kind === 'scheduled' && !isProvenTailIncompatible(device)
    && resolveLiveTailStep(device, steps) === null;
}

function fallbackTailPlan(
  input: DeferredObjectiveHorizonInput, prior: DeferredObjectiveDepartureTail | undefined,
): DeferredObjectiveHorizonPlan {
  const tail = prior?.kind === 'scheduled' ? { ...prior, kind: 'lost' as const }
    : prior ?? { kind: 'fallback' as const };
  return withTail(planDeferredObjectiveHorizon(input), tail);
}

function terminalAllocationInput(
  input: DeferredObjectiveHorizonInput, step: DeferredObjectiveStep, earliest: number,
): DeferredObjectiveHorizonInput {
  return {
    ...input,
    nowMs: Math.max(input.nowMs, earliest),
    commitment: { kind: 'uncommitted' },
    objective: { ...input.objective, deadlineMarginMs: 0, allocationOrder: 'latest' },
    steps: [step],
  };
}

function allocateTerminal(
  input: DeferredObjectiveHorizonInput, neededKWh: number,
): DeferredObjectiveHorizonPlan {
  return planDeferredObjectiveHorizon({
    ...input,
    objective: { ...input.objective, energyNeededKWh: neededKWh, energyExpectedKWh: neededKWh },
  });
}

function allocatePrimary(
  input: DeferredObjectiveHorizonInput, candidate: TailNeed, tail: ScheduledTail,
): DeferredObjectiveHorizonPlan {
  const reserveStart = input.objective.deadlineAtMs - input.objective.deadlineMarginMs;
  return planDeferredObjectiveHorizon({
    ...input,
    objective: {
      ...remainingEarlyEnergy(input, candidate.energy),
      deadlineAtMs: tail.startsAtMs,
      deadlineMarginMs: Math.max(0, tail.startsAtMs - reserveStart),
    },
  });
}

function credibleTerminalStart(late: DeferredObjectiveHorizonPlan, tailNeed: number): number | null {
  if (late.status !== 'on_track' || late.plannedUsefulEnergyKWh + EPSILON < tailNeed) return null;
  const actualStart = resolveTailStart(late);
  if (actualStart === null) return null;
  return late.plannedBuckets.some((bucket) => bucket.startMs < actualStart && bucket.plannedUsefulEnergyKWh > 0)
    ? null : actualStart;
}

function tryNewTail(
  primaryInput: DeferredObjectiveHorizonInput,
  terminalInput: DeferredObjectiveHorizonInput,
  candidate: TailNeed,
): DeferredObjectiveHorizonPlan | null {
  const late = allocateTerminal(terminalInput, candidate.energy.energyNeededKWh);
  const startsAtMs = credibleTerminalStart(late, candidate.energy.energyNeededKWh);
  if (startsAtMs === null) return null;
  const tail: ScheduledTail = { kind: 'scheduled', startsAtMs, targetBeforePercent: candidate.targetBeforePercent };
  const early = allocatePrimary(primaryInput, candidate, tail);
  if (early.status !== 'on_track' && early.status !== 'satisfied') return null;
  return committedTailPlan(early, {
    ...late, plannedBuckets: late.plannedBuckets.filter((bucket) => bucket.startMs >= startsAtMs),
  }, primaryInput, tail);
}

const pricedUntilMs = (input: DeferredObjectiveHorizonInput): number => Math.max(input.nowMs, ...input.buckets
  .filter((bucket) => bucket.price !== null).map((bucket) => bucket.endMs));

function planNewTail(
  input: DeferredObjectiveHorizonInput, step: DeferredObjectiveStep, candidates: TailNeed[],
): DeferredObjectiveHorizonPlan {
  const reserveStart = input.objective.deadlineAtMs - input.objective.deadlineMarginMs;
  if (reserveStart <= input.nowMs) return fallbackTailPlan(input, undefined);
  // Prices not yet published for the final window leave the tail undecided,
  // so a later evaluation with that coverage can still reserve it.
  if (pricedUntilMs(input) < input.objective.deadlineAtMs) return planDeferredObjectiveHorizon(input);
  // Credibility requires a forecast under a physical ceiling, and a terminal
  // run needs residual rate for the whole current setting.
  const primaryBuckets = input.powerLimit.kind === 'limited'
    ? input.buckets.filter((bucket) => bucket.room.kind === 'forecast') : input.buckets;
  const tailBuckets = input.powerLimit.kind === 'limited'
    ? primaryBuckets.filter((bucket) => bucket.room.kind === 'forecast' && bucket.room.kw >= step.admissionPowerKw)
    : primaryBuckets;
  const primaryInput = { ...input, buckets: primaryBuckets };
  const terminalInput = terminalAllocationInput({ ...input, buckets: tailBuckets }, step, reserveStart);
  for (const candidate of candidates) {
    const plan = tryNewTail(primaryInput, terminalInput, candidate);
    if (plan) return plan;
  }
  return fallbackTailPlan(input, undefined);
}

function planExistingTail(
  input: DeferredObjectiveHorizonInput,
  request: DepartureTailInput,
  prior: ScheduledTail,
  step: DeferredObjectiveStep,
  candidate: TailNeed,
): DeferredObjectiveHorizonPlan {
  const terminalInput = terminalAllocationInput(input, step, prior.startsAtMs);
  if (input.nowMs >= prior.startsAtMs) {
    const expected = input.objective.energyExpectedKWh ?? input.objective.energyNeededKWh;
    if (request.currentValue < prior.targetBeforePercent || !canPhysicallyFinishTail(
      expected, request.remainingUnits, step, input.nowMs, input.objective.deadlineAtMs,
    )) {
      return fallbackTailPlan(input, prior);
    }
    const late = allocateTerminal(terminalInput, input.objective.energyNeededKWh);
    return committedTailPlan(null, late, input, prior);
  }
  // A settled window remains the chosen window when learning or forecasts drift.
  // An early physical shortfall may invalidate it, but a later allocation which
  // is merely uncertain carries its risk verdict and the same span and ceiling.
  const late = allocateTerminal(terminalInput, candidate.energy.energyNeededKWh);
  const early = allocatePrimary(input, candidate, prior);
  if (early.status === 'cannot_meet' || early.status === 'invalid') return fallbackTailPlan(input, prior);
  return committedTailPlan(early, late, input, prior);
}

/** Allocate the terminal range separately at 6 A, preserving the primary margin. */
export function planDepartureTail(
  input: DeferredObjectiveHorizonInput,
  request: DepartureTailInput,
): DeferredObjectiveHorizonPlan {
  const { prior, step, candidates } = request;
  if (input.objective.energyNeededKWh <= EPSILON && prior) return withTail(planDeferredObjectiveHorizon(input), prior);
  if (prior?.kind === 'scheduled' && !request.incompatible && (!step || candidates.length === 0)) {
    // A live adapter or energy estimate gap does not invalidate a commitment.
    return withTail(planDeferredObjectiveHorizon(input), prior);
  }
  const candidate = candidates[0];
  if (!step || !candidate || request.incompatible) return fallbackTailPlan(input, prior);
  if (prior?.kind === 'scheduled') return planExistingTail(input, request, prior, step, candidate);
  return planNewTail(input, step, candidates);
}

function canPhysicallyFinishTail(
  expectedKWh: number, remainingUnits: number, step: DeferredObjectiveStep, nowMs: number, deadlineAtMs: number,
): boolean {
  // Allow one SoC point for report granularity. Forecast shortfalls are still
  // reported by allocation, but do not override an accepted current ceiling.
  const credibleNeed = remainingUnits <= 1 ? 0 : expectedKWh * ((remainingUnits - 1) / remainingUnits);
  const hoursLeft = Math.max(0, deadlineAtMs - nowMs) / 3_600_000;
  return credibleNeed <= step.usefulPowerKw * hoursLeft + EPSILON;
}

/** Resolve control independently of the booked energy. This applies even during
 * surplus charging or a released booking and is never a completion verdict. */
export function withDepartureTailExecution(
  plan: DeferredObjectiveHorizonPlan,
  device: ObjectiveDeviceInput,
  progress: KnownProgress,
  energy: KnownEnergy,
  steps: DeferredObjectiveStep[],
): DeferredObjectiveHorizonPlan {
  const tail = plan.departureTail;
  if (tail?.kind !== 'scheduled' || progress.remainingUnits <= 0) return plan;
  const step = resolveCommittedTailStep(device, steps);
  if (isProvenTailIncompatible(device)) return { ...plan, departureTail: { ...tail, kind: 'lost' } };
  if (plan.horizonStartMs < tail.startsAtMs) {
    return progress.currentValue >= tail.targetBeforePercent
      ? finalizeHorizonPlan({ ...plan, departureHold: 'interim' }) : plan;
  }
  // An unavailable live ladder cannot support a fresh current decision;
  // continue serving the existing capacity and rescue posture.
  if (!step) return plan;
  if (progress.currentValue < tail.targetBeforePercent || !canPhysicallyFinishTail(
    energy.energyExpectedKWh, progress.remainingUnits, step, plan.horizonStartMs, plan.horizonEndMs,
  )) {
    return { ...plan, departureTail: { ...tail, kind: 'lost' } };
  }
  return finalizeHorizonPlan({ ...plan, maximumStepId: step.id });
}
