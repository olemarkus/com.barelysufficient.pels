/* eslint-disable functional/immutable-data -- Private assembly of one device's physical allocation. */
import { comparePrice, resolvePriceAnchor } from './priceBand';
import type { EnergyConstraint, GoalWindow } from './goalWindowOptimization';
import {
  solveWitnessedGoalWindows, windowProgress, type WitnessOptimality, type WitnessSlice, type WitnessTranche,
} from './jointWitnessOptimization';
import type { DeferredObjectiveStep } from './types';
import type { TaskEvaluation } from './taskEvaluation';

type Permissions = TaskEvaluation['permissions'];

type GoalRevision = { goalId: string; revision: number };

export type JointDeviceGoal = GoalRevision & {
  priority: number;
  startsAtMs: number;
  deadlineAtMs: number;
  reserveStartsAtMs: number;
  /** Remaining charge, or buffered useful energy from the same frozen heating curve. */
  remainingKWh: number;
  permissions: Permissions;
} & ({ kind: 'energy' } | { kind: 'heating'; targetC: number });

type AdmissibleDraw = { step: DeferredObjectiveStep; maxUsefulKWh: number };

/** A booking made for this one goal alone with its own grants and residual room. */
export type GoalBookingWitness = GoalRevision & AdmissibleDraw & { permissions: Permissions };

/** The producer supplies disjoint slices aligned with capability, price and witness boundaries. */
export type JointDeviceSlice = {
  sourceBucketId: string;
  physicalSpanStartMs: number;
  startMs: number;
  endMs: number;
  price: number | null;
  ordinary: AdmissibleDraw;
  /** Physical room on the ordinary rung, before applying the ordinary budget share. */
  sameRungPhysicalKWh?: number;
  committedKWh: number;
  witnesses: readonly GoalBookingWitness[];
};

type TimeSpan = { startMs: number; endMs: number };
type JointBookingAuthority =
  | { kind: 'ordinary' }
  | { kind: 'goal'; goal: GoalRevision; permissions: Permissions };

export type JointDeviceBooking = TimeSpan & {
  sourceBucketId: string;
  physicalSpanStartMs: number;
  usefulKWh: number;
  step: DeferredObjectiveStep;
  target: { kind: 'energy' } | { kind: 'heating'; targetC: number };
  authority: JointBookingAuthority;
};

type JointGoalResult = GoalRevision & {
  actionIndices: number[];
  creditedKWh: number;
  shortfallKWh: number;
  usesDeadlineReserve: boolean;
};

export type JointDeviceAllocation =
  | { kind: 'allocated'; optimality: WitnessOptimality; bookings: JointDeviceBooking[]; goals: JointGoalResult[] }
  | { kind: 'unsupported'; reason: 'overlapping_slices' | 'mixed_goal_kinds' | 'thermal_states' | 'witness_states' }
  | { kind: 'unavailable' };

const HOUR_MS = 3_600_000;
const FLOAT_EPSILON = 1e-10;
// Conditional thermal choices are confined to the few times the target falls.
const MAX_FALLING_TARGET_RUNS = 6;

const compareId = (left: string, right: string): number => left < right ? -1 : Number(left > right);
const compareGoal = (left: JointDeviceGoal, right: JointDeviceGoal): number => (
  left.priority - right.priority
  || left.deadlineAtMs - right.deadlineAtMs
  || compareId(left.goalId, right.goalId)
);

const covers = (goal: JointDeviceGoal, span: TimeSpan): boolean => (
  goal.remainingKWh > FLOAT_EPSILON && span.startMs >= goal.startsAtMs && span.endMs <= goal.deadlineAtMs
);

const grantsPermission = (grants: Permissions, uses: Permissions): boolean => (
  (uses.budgetExempt || uses.limitLowerPriority || uses.pauseLowerPriority)
  && (!uses.budgetExempt || grants.budgetExempt)
  && (!uses.limitLowerPriority || grants.limitLowerPriority)
  && (!uses.pauseLowerPriority || grants.pauseLowerPriority)
);

type AcceptedWitness = {
  witness: GoalBookingWitness;
  goal: JointDeviceGoal;
  capacityKWh: number;
  lowerTarget: boolean;
  wholeRung: boolean;
};

type WitnessRoom = {
  source: JointDeviceSlice;
  span: TimeSpan;
  target: JointTarget;
  ordinaryKWh: number;
};

function compareWitnesses(left: GoalBookingWitness, right: GoalBookingWitness): number {
  return right.maxUsefulKWh - left.maxUsefulKWh || compareId(left.step.id, right.step.id)
    || left.step.usefulPowerKw - right.step.usefulPowerKw || left.step.admissionPowerKw - right.step.admissionPowerKw
    || Number(left.permissions.budgetExempt) - Number(right.permissions.budgetExempt)
    || Number(left.permissions.limitLowerPriority) - Number(right.permissions.limitLowerPriority)
    || Number(left.permissions.pauseLowerPriority) - Number(right.permissions.pauseLowerPriority);
}

function collectWitnesses(room: WitnessRoom, goals: readonly JointDeviceGoal[]): AcceptedWitness[] {
  const { source, span, ordinaryKWh, target } = room;
  const fraction = (span.endMs - span.startMs) / (source.endMs - source.startMs);
  const hours = (span.endMs - span.startMs) / HOUR_MS;
  const physicalKWh = Math.min(
    (source.sameRungPhysicalKWh ?? 0) * fraction, source.ordinary.step.usefulPowerKw * hours,
  );
  const options = source.witnesses.slice().sort(compareWitnesses);
  return goals.flatMap((goal) => {
    if (!covers(goal, span)) return [];
    const lowerTarget = hasLowerHeatTarget(goal, target);
    return options.flatMap((witness) => {
      if (witness.goalId !== goal.goalId || witness.revision !== goal.revision
        || !grantsPermission(goal.permissions, witness.permissions)) return [];
      const wholeRung = !sameRung(source.ordinary.step, witness.step);
      const witnessKWh = Math.min(witness.maxUsefulKWh * fraction, witness.step.usefulPowerKw * hours);
      // A lower-target exemption can run before the ordinary target on the same
      // rung. In other cases the standalone proof is the entire alternate room.
      const canAdd = lowerTarget && !wholeRung && witness.permissions.budgetExempt;
      const capacityKWh = canAdd ? Math.max(witnessKWh, Math.min(physicalKWh, ordinaryKWh + witnessKWh)) : witnessKWh;
      return capacityKWh > ordinaryKWh + FLOAT_EPSILON
        ? [{ witness, goal, lowerTarget, wholeRung, capacityKWh }] : [];
    });
  });
}

type HeatEnvelope = { kind: 'heating'; targetC: number; ceilingKWh: number };
type JointTarget = { kind: 'energy' } | HeatEnvelope;

const hasLowerHeatTarget = (goal: JointDeviceGoal, target: JointTarget): boolean => (
  goal.kind === 'heating' && target.kind === 'heating' && goal.targetC < target.targetC
);

function resolveHeatEnvelope(goals: readonly JointDeviceGoal[], span: TimeSpan): JointTarget {
  let result: JointTarget = { kind: 'energy' };
  for (const goal of goals) {
    if (goal.kind !== 'heating' || !covers(goal, span)) continue;
    if (result.kind === 'energy' || goal.targetC > result.targetC) {
      result = { kind: 'heating', targetC: goal.targetC, ceilingKWh: goal.remainingKWh };
    }
  }
  return result;
}

type AvailableSlice = TimeSpan & {
  source: JointDeviceSlice;
  ordinaryKWh: number;
  committedKWh: number;
  target: JointTarget;
  authorities: readonly AcceptedWitness[];
};

type BookingTranche = WitnessTranche & { authority: AcceptedWitness };
type SlicePlan = WitnessSlice & { slice: AvailableSlice; witnesses: readonly BookingTranche[] };

function projectSlice(
  source: JointDeviceSlice, span: TimeSpan, goals: readonly JointDeviceGoal[],
): AvailableSlice | undefined {
  if (!goals.some((goal) => covers(goal, span))) return undefined;
  const fraction = (span.endMs - span.startMs) / (source.endMs - source.startMs);
  const durationHours = (span.endMs - span.startMs) / HOUR_MS;
  const ordinaryKWh = Math.min(
    source.ordinary.maxUsefulKWh * fraction, source.ordinary.step.usefulPowerKw * durationHours,
  );
  const target = resolveHeatEnvelope(goals, span);
  return {
    ...span, source, ordinaryKWh, committedKWh: source.committedKWh * fraction, target,
    authorities: collectWitnesses({ source, span, ordinaryKWh, target }, goals),
  };
}

function timeline(source: readonly JointDeviceSlice[], goals: readonly JointDeviceGoal[]): number[] {
  return [...new Set([
    ...source.flatMap(({ startMs, endMs }) => [startMs, endMs]),
    ...goals.flatMap(({ startsAtMs, deadlineAtMs, reserveStartsAtMs }) => (
      [startsAtMs, deadlineAtMs, Math.min(deadlineAtMs, Math.max(startsAtMs, reserveStartsAtMs))]
    )),
  ])].sort((a, b) => a - b);
}

type PhysicalTimeline = {
  slices: SlicePlan[];
  capacities: number[];
  previouslyBooked: boolean[];
  privileged: boolean[];
  priceKeys: { price: number | null }[];
  boundaries: ReadonlyMap<number, number>;
};

function pushTranche(
  result: PhysicalTimeline, cap: number, committed: boolean, privileged: boolean, price: { price: number | null },
): void {
  result.capacities.push(cap);
  result.previouslyBooked.push(committed);
  result.privileged.push(privileged);
  result.priceKeys.push(price);
}

function pushCostedCapacity(
  result: PhysicalTimeline, cap: number, held: number, privileged: boolean, price: { price: number | null },
): void {
  const committed = Math.min(cap, held);
  if (committed > FLOAT_EPSILON) pushTranche(result, committed, true, privileged, price);
  if (cap - committed > FLOAT_EPSILON || committed <= FLOAT_EPSILON) {
    pushTranche(result, cap - committed, false, privileged, price);
  }
}

function appendWitnessTranche(
  result: PhysicalTimeline, slice: AvailableSlice, authority: AcceptedWitness,
): BookingTranche {
  const { capacityKWh, wholeRung, goal } = authority;
  const start = result.capacities.length;
  // Same-rung proofs only add room over ordinary capacity. An alternative rung
  // occupies the whole action and cannot be combined with any ordinary draw.
  const ordinaryKWh = wholeRung ? 0 : slice.ordinaryKWh;
  const heldKWh = Math.max(0, slice.committedKWh - ordinaryKWh);
  pushCostedCapacity(result, capacityKWh - ordinaryKWh, heldKWh, true, slice.source);
  const end = result.capacities.length;
  return {
    authority, start, end, wholeRung, sliceCapacityKWh: capacityKWh,
    goalCeiling: {
      from: goal.kind === 'heating' ? 0 : result.boundaries.get(goal.startsAtMs)!,
      to: end, limit: goal.remainingKWh,
    },
  };
}

function appendPhysicalSlice(result: PhysicalTimeline, slice: AvailableSlice): void {
  const start = result.capacities.length;
  const { authorities, ordinaryKWh, committedKWh, source } = slice;
  const earlier = authorities.filter(({ lowerTarget }) => lowerTarget)
    .map((authority) => appendWitnessTranche(result, slice, authority));
  const ordinaryStart = result.capacities.length;
  pushCostedCapacity(result, ordinaryKWh, committedKWh, false, source);
  const ordinary = { start: ordinaryStart, end: result.capacities.length };
  const later = authorities.filter(({ lowerTarget }) => !lowerTarget)
    .map((authority) => appendWitnessTranche(result, slice, authority));
  let capacityKWh = ordinaryKWh;
  for (const authority of authorities) capacityKWh = Math.max(capacityKWh, authority.capacityKWh);
  result.slices.push({
    slice, start, end: result.capacities.length, ordinary, capacityKWh, witnesses: earlier.concat(later),
  });
}

function buildPhysicalTimeline(
  source: readonly JointDeviceSlice[], goals: readonly JointDeviceGoal[],
): PhysicalTimeline {
  const ticks = timeline(source, goals);
  const boundaries = new Map<number, number>();
  const result: PhysicalTimeline = {
    slices: [], capacities: [], previouslyBooked: [], privileged: [], priceKeys: [], boundaries,
  };
  let cursor = 0;
  for (const [index, startMs] of ticks.entries()) {
    boundaries.set(startMs, result.capacities.length);
    const endMs = ticks[index + 1];
    if (endMs === undefined) break;
    while (source[cursor] !== undefined && source[cursor]!.endMs <= startMs) cursor += 1;
    const sourceSlice = source[cursor];
    const slice = sourceSlice && sourceSlice.startMs <= startMs && sourceSlice.endMs >= endMs
      ? projectSlice(sourceSlice, { startMs, endMs }, goals) : undefined;
    if (slice) appendPhysicalSlice(result, slice);
    // Uncovered times remain goal boundaries, with no energy room.
    else pushTranche(result, 0, false, false, { price: null });
  }
  return result;
}

/** Strictly positive so a zero or negative tariff never justifies unnecessary work. */
export function jointPriceCosts(prices: readonly { price: number | null }[]): number[] {
  const anchor = resolvePriceAnchor(prices);
  const ordered = prices.map((price, index) => ({ ...price, index })).sort((a, b) => comparePrice(a, b, anchor));
  const result = Array<number>(prices.length);
  let cost = 1;
  for (const [index, item] of ordered.entries()) {
    if (index > 0 && comparePrice(item, ordered[index - 1]!, anchor)) cost += 1;
    result[item.index] = cost;
  }
  return result;
}

const goalWindows = (goals: readonly JointDeviceGoal[], boundaries: ReadonlyMap<number, number>): GoalWindow[] => (
  goals.map((goal) => ({
    start: goal.kind === 'heating' ? 0 : boundaries.get(goal.startsAtMs)!,
    end: boundaries.get(goal.deadlineAtMs)!,
    reserveStart: boundaries.get(Math.min(goal.deadlineAtMs, Math.max(goal.startsAtMs, goal.reserveStartsAtMs)))!,
    needKWh: goal.remainingKWh,
  }))
);

type ThermalRun = { start: number; end: number; ceilingKWh: number };

function thermalRuns(slices: readonly SlicePlan[]): ThermalRun[] {
  const runs: ThermalRun[] = [];
  for (const { slice, start, end } of slices) {
    if (slice.target.kind !== 'heating') continue;
    const { ceilingKWh } = slice.target;
    const previous = runs.at(-1);
    if (previous?.ceilingKWh === ceilingKWh && previous.end === start) {
      previous.end = end;
    } else {
      runs.push({ start, end, ceilingKWh });
    }
  }
  return runs;
}

/** After a drop, already-carried heat may exceed the new target. It permits no new work. */
function thermalEnvelopes(runs: readonly ThermalRun[]): EnergyConstraint[][] | undefined {
  let alternatives: EnergyConstraint[][] = [[]];
  let maxEarlierCeiling = 0;
  let fallingRuns = 0;
  for (const { start, end, ceilingKWh } of runs) {
    const cap = { from: 0, to: end, limit: ceilingKWh };
    if (ceilingKWh >= maxEarlierCeiling) {
      for (const alternative of alternatives) alternative.push(cap);
    } else {
      fallingRuns += 1;
      if (fallingRuns > MAX_FALLING_TARGET_RUNS) return undefined;
      alternatives = alternatives.flatMap((alternative) => [
        alternative.concat(cap),
        alternative.concat({ from: start, to: end, limit: 0 }),
      ]);
    }
    maxEarlierCeiling = Math.max(maxEarlierCeiling, ceilingKWh);
  }
  return alternatives;
}

function planningCosts(physical: PhysicalTimeline): number[][] {
  const { priceKeys, previouslyBooked, capacities } = physical;
  const hasCommittedWork = previouslyBooked.some((held, i) => held && capacities[i]! > FLOAT_EPSILON);
  return [
    ...(hasCommittedWork ? [previouslyBooked.map((held) => held ? 0 : 1)] : []),
    jointPriceCosts(priceKeys),
    previouslyBooked.map(() => 1),
    ...(physical.privileged.some(Boolean) ? [physical.privileged.map(Number)] : []),
    previouslyBooked.map((_held, i) => i + 1),
  ];
}

const sameRung = (a: DeferredObjectiveStep, b: DeferredObjectiveStep): boolean => (
  a.id === b.id && a.usefulPowerKw === b.usefulPowerKw && a.admissionPowerKw === b.admissionPowerKw
);

function book(
  slice: AvailableSlice, draw: AdmissibleDraw, authority: JointBookingAuthority,
  usefulKWh: number, startMs: number, target = slice.target,
): JointDeviceBooking {
  const { source } = slice;
  return {
    sourceBucketId: source.sourceBucketId, physicalSpanStartMs: source.physicalSpanStartMs,
    startMs, endMs: Math.min(slice.endMs, startMs + usefulKWh / draw.step.usefulPowerKw * HOUR_MS),
    usefulKWh, step: draw.step,
    target: target.kind === 'heating' ? { kind: 'heating', targetC: target.targetC } : { kind: 'energy' },
    authority,
  };
}

function bookingsForSlice({ slice, ordinary, witnesses }: SlicePlan, prefix: readonly number[]): JointDeviceBooking[] {
  const portions = [
    { ...ordinary, authority: undefined },
    ...witnesses,
  ].sort((a, b) => a.start - b.start);
  const bookings: JointDeviceBooking[] = [];
  for (const { start, end, authority } of portions) {
    const usefulKWh = windowProgress(prefix, start, end);
    if (usefulKWh <= FLOAT_EPSILON) continue;
    const startMs = bookings.at(-1)?.endMs ?? slice.startMs;
    if (!authority) {
      bookings.push(book(slice, slice.source.ordinary, { kind: 'ordinary' }, usefulKWh, startMs));
      continue;
    }
    const { witness, goal, lowerTarget } = authority;
    const target = lowerTarget && goal.kind === 'heating'
      ? { kind: 'heating' as const, targetC: goal.targetC, ceilingKWh: goal.remainingKWh } : slice.target;
    bookings.push(book(slice, witness, {
      kind: 'goal', goal: { goalId: goal.goalId, revision: goal.revision }, permissions: witness.permissions,
    }, usefulKWh, startMs, target));
  }
  return bookings;
}

function reportGoalProgress(
  goal: JointDeviceGoal, window: GoalWindow, prefix: readonly number[], bookings: readonly { start: number }[],
): JointGoalResult {
  const creditedKWh = windowProgress(prefix, window.start, window.end);
  const primaryKWh = windowProgress(prefix, window.start, window.reserveStart);
  return {
    goalId: goal.goalId, revision: goal.revision, creditedKWh,
    actionIndices: bookings.flatMap(({ start }, i) => start >= window.start && start < window.end ? [i] : []),
    shortfallKWh: Math.max(0, window.needKWh - creditedKWh),
    usesDeadlineReserve: Math.min(creditedKWh, window.needKWh) - primaryKWh > FLOAT_EPSILON,
  };
}

/** A single physical plan. Each goal credits its own window independently. */
export function allocateJointDeviceGoals(
  goals: readonly JointDeviceGoal[],
  slices: readonly JointDeviceSlice[],
): JointDeviceAllocation {
  if (new Set(goals.map(({ kind }) => kind)).size > 1) return { kind: 'unsupported', reason: 'mixed_goal_kinds' };
  const rankedGoals = goals.slice().sort(compareGoal);
  const orderedSlices = slices.slice().sort((a, b) => a.startMs - b.startMs);
  if (orderedSlices.some(({ startMs }, i) => i > 0 && orderedSlices[i - 1]!.endMs > startMs)) {
    return { kind: 'unsupported', reason: 'overlapping_slices' };
  }
  const physical = buildPhysicalTimeline(orderedSlices, rankedGoals);
  const envelopes = thermalEnvelopes(thermalRuns(physical.slices));
  if (!envelopes) return { kind: 'unsupported', reason: 'thermal_states' };
  const windows = goalWindows(rankedGoals, physical.boundaries);
  const solved = solveWitnessedGoalWindows(
    physical.capacities, windows, envelopes, planningCosts(physical), physical.slices,
  );
  if (solved === 'witness_states') return { kind: 'unsupported', reason: solved };
  if (!solved) return { kind: 'unavailable' };
  const { prefix, optimality } = solved;
  // Goal windows align to slice boundaries, including carry for thermal progress.
  const bookings = physical.slices.flatMap((slice) => (
    bookingsForSlice(slice, prefix).map((booking) => ({ booking, start: slice.start }))
  ));
  return {
    kind: 'allocated', optimality,
    bookings: bookings.map(({ booking }) => booking),
    goals: rankedGoals.map((goal, i) => reportGoalProgress(goal, windows[i]!, prefix, bookings)),
  };
}
