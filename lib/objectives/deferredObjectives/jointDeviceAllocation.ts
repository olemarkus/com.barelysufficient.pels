/* eslint-disable functional/immutable-data -- Private assembly of one device's physical allocation. */
import { comparePrice, resolvePriceAnchor } from './priceBand';
import { optimizeGoalWindows, type EnergyConstraint, type GoalWindow } from './goalWindowOptimization';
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
  creditedKWh: number;
  shortfallKWh: number;
  usesDeadlineReserve: boolean;
};

export type JointDeviceAllocation =
  | { kind: 'allocated'; bookings: JointDeviceBooking[]; goals: JointGoalResult[] }
  | { kind: 'unsupported'; reason: 'overlapping_slices' | 'mixed_goal_kinds' | 'thermal_authority' | 'thermal_states' }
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

type AcceptedWitness = { witness: GoalBookingWitness; goal: JointDeviceGoal };

function chooseWitness(
  slice: JointDeviceSlice,
  span: TimeSpan,
  goals: readonly JointDeviceGoal[],
  target: JointTarget,
): AcceptedWitness | undefined {
  let selected: AcceptedWitness | undefined;
  let largest = slice.ordinary.maxUsefulKWh;
  for (const goal of goals) {
    if (!covers(goal, span)) continue;
    for (const witness of slice.witnesses) {
      if (witness.goalId !== goal.goalId || witness.revision !== goal.revision
        || !grantsPermission(goal.permissions, witness.permissions)) continue;
      const available = witnessCapacity(slice, witness, hasLowerHeatTarget(goal, target));
      if (available <= largest) continue;
      largest = available;
      selected = { witness, goal };
    }
  }
  return selected;
}

type HeatEnvelope = { kind: 'heating'; targetC: number; ceilingKWh: number };
type JointTarget = { kind: 'energy' } | HeatEnvelope;

const hasLowerHeatTarget = (goal: JointDeviceGoal | undefined, target: JointTarget): boolean => (
  goal?.kind === 'heating' && target.kind === 'heating' && goal.targetC < target.targetC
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
  capacityKWh: number;
  committedKWh: number;
  target: JointTarget;
  authority: AcceptedWitness | undefined;
};

type ThermalWitnessSlot = { end: number; targetC: number; ceilingKWh: number };
type SlicePlan = { slice: AvailableSlice; start: number; end: number; thermalWitness?: ThermalWitnessSlot };

function witnessCapacity(source: JointDeviceSlice, witness: GoalBookingWitness, isLowerTarget: boolean): number {
  const hours = (source.endMs - source.startMs) / HOUR_MS;
  const { ordinary } = source;
  const witnessCap = Math.min(witness.maxUsefulKWh, witness.step.usefulPowerKw * hours);
  const standaloneCap = Math.max(ordinary.maxUsefulKWh, witnessCap);
  if (!isLowerTarget || !witness.permissions.budgetExempt || source.sameRungPhysicalKWh === undefined
    || !sameRung(ordinary.step, witness.step)) {
    return standaloneCap;
  }
  const physicalKWh = Math.min(source.sameRungPhysicalKWh, ordinary.step.usefulPowerKw * hours);
  return Math.max(standaloneCap, Math.min(physicalKWh, ordinary.maxUsefulKWh + witnessCap));
}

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
  const authority = chooseWitness(source, span, goals, target);
  const capacityKWh = authority === undefined ? ordinaryKWh
    : witnessCapacity(source, authority.witness, hasLowerHeatTarget(authority.goal, target)) * fraction;
  return {
    ...span, source, authority, ordinaryKWh, capacityKWh,
    committedKWh: Math.min(capacityKWh, source.committedKWh * fraction),
    target,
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

function appendPhysicalSlice(result: PhysicalTimeline, slice: AvailableSlice): void {
  const start = result.capacities.length;
  const { authority, target } = slice;
  const grantGoal = authority?.goal;
  if (target.kind !== 'heating' || grantGoal?.kind !== 'heating' || grantGoal.targetC >= target.targetC
    || slice.capacityKWh <= FLOAT_EPSILON || !authority) {
    pushCostedCapacity(result, slice.capacityKWh, slice.committedKWh, false, slice.source);
    result.slices.push({ slice, start, end: result.capacities.length });
    return;
  }
  const ordinaryCommitment = Math.min(slice.committedKWh, slice.ordinaryKWh);
  const witnessKWh = authority.witness.maxUsefulKWh
    * (slice.endMs - slice.startMs) / (slice.source.endMs - slice.source.startMs);
  pushCostedCapacity(result, witnessKWh, slice.committedKWh - ordinaryCommitment, true, slice.source);
  const thermalWitness = {
    end: result.capacities.length, targetC: grantGoal.targetC, ceilingKWh: grantGoal.remainingKWh,
  };
  pushCostedCapacity(result, slice.ordinaryKWh, ordinaryCommitment, false, slice.source);
  result.slices.push({ slice, start, end: result.capacities.length, thermalWitness });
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

const differences = (prefix: readonly number[]): number[] => (
  prefix.slice(1).map((value, i) => Math.max(0, value - prefix[i]!))
);

const windowProgress = (prefix: readonly number[], from: number, to: number): number => (
  Math.max(0, prefix[to]! - prefix[from]!)
);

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

const objectiveScore = (
  prefix: readonly number[], windows: readonly GoalWindow[], costs: readonly (readonly number[])[],
): number[] => {
  const amounts = differences(prefix);
  return [
    ...windows.map((goal) => -Math.min(goal.needKWh, windowProgress(prefix, goal.start, goal.end))),
    ...windows.map((goal) => -Math.min(goal.needKWh, windowProgress(prefix, goal.start, goal.reserveStart))),
    ...costs.map((weights) => weights.reduce((sum, weight, i) => sum + weight * amounts[i]!, 0)),
  ];
};

function isBetter(left: readonly number[], right: readonly number[]): boolean {
  for (const [i, value] of left.entries()) {
    const diff = value - right[i]!;
    if (Math.abs(diff) > FLOAT_EPSILON) return diff < 0;
  }
  return false;
}

const witnessSatisfied = (prefix: readonly number[], { start, thermalWitness }: SlicePlan): boolean => (
  thermalWitness === undefined || windowProgress(prefix, start, thermalWitness.end) <= FLOAT_EPSILON
    || prefix[thermalWitness.end]! <= thermalWitness.ceilingKWh + FLOAT_EPSILON
);

const disableWitness = (slot: SlicePlan & { thermalWitness: ThermalWitnessSlot }): EnergyConstraint => ({
  from: slot.start, to: slot.thermalWitness.end, limit: 0,
});

type ThermalWitnessSlice = SlicePlan & { thermalWitness: ThermalWitnessSlot };

function thermalAuthorityEnvelopes(
  slots: readonly ThermalWitnessSlice[], relaxed: readonly number[],
): EnergyConstraint[][] {
  // For a fixed witness ceiling there is one threshold crossing. Before the
  // chosen cutoff, the prefix through the last privileged portion must fit that
  // witness. After that cutoff, other goals can keep using ordinary room.
  const groups = new Map<number, ThermalWitnessSlice[]>();
  for (const slot of slots) {
    const ceiling = slot.thermalWitness.ceilingKWh;
    const group = groups.get(ceiling);
    if (group) group.push(slot);
    else groups.set(ceiling, [slot]);
  }
  let variants: EnergyConstraint[][] = [[]];
  for (const group of groups.values()) {
    const choices: EnergyConstraint[][] = [group.map(disableWitness)];
    const candidateCount = group.length * variants.length;
    const cutoffCandidates = candidateCount <= 16 ? group : usefulCutoffs(group, relaxed);
    for (const cutoff of cutoffCandidates) {
      const prefixCap = { from: 0, to: cutoff.thermalWitness.end, limit: cutoff.thermalWitness.ceilingKWh };
      choices.push([prefixCap].concat(group.filter(({ start }) => start > cutoff.start).map(disableWitness)));
    }
    variants = variants.flatMap((variant) => choices.map((choice) => variant.concat(choice)));
    if (variants.length > 64) return [slots.map(disableWitness)];
  }
  return variants;
}

function usefulCutoffs(group: readonly ThermalWitnessSlice[], relaxed: readonly number[]): ThermalWitnessSlice[] {
  const lastSafe = group.filter(({ thermalWitness }) => (
    relaxed[thermalWitness.end]! <= thermalWitness.ceilingKWh + FLOAT_EPSILON
  )).at(-1);
  return [...new Set([group[0]!, group.at(-1)!, lastSafe ?? group[0]!])];
}

function solveTimeline(
  physical: PhysicalTimeline, windows: readonly GoalWindow[], envelopes: readonly EnergyConstraint[][],
): readonly number[] | undefined {
  const costs = planningCosts(physical);
  const witnesses = physical.slices.filter((slice): slice is ThermalWitnessSlice => slice.thermalWitness !== undefined);
  const sharedCaps = witnesses.map(({ start, end, slice }) => ({ from: start, to: end, limit: slice.capacityKWh }));
  let chosen: { prefix: readonly number[]; score: number[] } | undefined;
  for (const envelope of envelopes) {
    const caps = envelope.concat(sharedCaps);
    const relaxed = optimizeGoalWindows(physical.capacities, windows, caps, costs);
    if (!relaxed) continue;
    const variants = witnesses.every((slice) => witnessSatisfied(relaxed, slice))
      ? [relaxed] : thermalAuthorityEnvelopes(witnesses, relaxed).flatMap((restrictions) => {
        const candidate = optimizeGoalWindows(physical.capacities, windows, caps.concat(restrictions), costs);
        return candidate ? [candidate] : [];
      });
    for (const prefix of variants) {
      if (!witnesses.every((slice) => witnessSatisfied(prefix, slice))) continue;
      const score = objectiveScore(prefix, windows, costs);
      if (chosen === undefined || isBetter(score, chosen.score)) chosen = { prefix, score };
    }
  }
  return chosen?.prefix;
}

const sameRung = (a: DeferredObjectiveStep, b: DeferredObjectiveStep): boolean => (
  a.id === b.id && a.usefulPowerKw === b.usefulPowerKw && a.admissionPowerKw === b.admissionPowerKw
);

function book(slice: AvailableSlice, draw: AdmissibleDraw, authority: JointBookingAuthority,
  usefulKWh: number, startMs: number,
): JointDeviceBooking {
  const { target, source } = slice;
  return {
    sourceBucketId: source.sourceBucketId, physicalSpanStartMs: source.physicalSpanStartMs,
    startMs, endMs: Math.min(slice.endMs, startMs + usefulKWh / draw.step.usefulPowerKw * HOUR_MS),
    usefulKWh, step: draw.step,
    target: target.kind === 'heating' ? { kind: 'heating', targetC: target.targetC } : { kind: 'energy' },
    authority,
  };
}

function lowerTargetBookings(
  slice: AvailableSlice, goal: AcceptedWitness, thermalWitness: ThermalWitnessSlot, privilegedKWh: number,
  ordinaryKWh: number,
): JointDeviceBooking[] {
  const bookings: JointDeviceBooking[] = [];
  if (privilegedKWh > FLOAT_EPSILON) {
    const privilegedAction = book({
      ...slice, target: { kind: 'heating', targetC: thermalWitness.targetC, ceilingKWh: thermalWitness.ceilingKWh },
    }, goal.witness, {
      kind: 'goal', goal: { goalId: goal.goal.goalId, revision: goal.goal.revision },
      permissions: goal.witness.permissions,
    }, privilegedKWh, slice.startMs);
    bookings.push(privilegedAction);
  }
  if (ordinaryKWh > FLOAT_EPSILON) {
    bookings.push(book(slice, slice.source.ordinary, { kind: 'ordinary' },
      ordinaryKWh, bookings.at(-1)?.endMs ?? slice.startMs));
  }
  return bookings;
}

function bookingsForSlice(
  { slice, start, end, thermalWitness }: SlicePlan, prefix: readonly number[],
): JointDeviceBooking[] {
  const usefulKWh = windowProgress(prefix, start, end);
  if (usefulKWh <= FLOAT_EPSILON) return [];
  const { authority, source, ordinaryKWh, startMs } = slice;
  if (thermalWitness && authority) {
    return lowerTargetBookings(slice, authority, thermalWitness,
      windowProgress(prefix, start, thermalWitness.end), windowProgress(prefix, thermalWitness.end, end));
  }
  if (usefulKWh <= ordinaryKWh + FLOAT_EPSILON || !authority) {
    return [book(slice, source.ordinary, { kind: 'ordinary' }, usefulKWh, startMs)];
  }
  const { witness, goal } = authority;
  const privileged: JointBookingAuthority = {
    kind: 'goal', goal: { goalId: goal.goalId, revision: goal.revision }, permissions: witness.permissions,
  };
  if (ordinaryKWh <= FLOAT_EPSILON || !sameRung(source.ordinary.step, witness.step)) {
    // When the privileged rung is faster, charging at the ordinary rung first
    // might exceed the interval. Use one whole action justified by one witness.
    return [book(slice, witness, privileged, usefulKWh, startMs)];
  }
  const ordinary = book(slice, source.ordinary, { kind: 'ordinary' }, ordinaryKWh, startMs);
  return [ordinary, book(slice, witness, privileged, usefulKWh - ordinaryKWh, ordinary.endMs)];
}

const safelyBoundedHeat = ({ thermalWitness, slice }: SlicePlan): boolean => (
  thermalWitness === undefined || slice.authority !== undefined
    && sameRung(slice.source.ordinary.step, slice.authority.witness.step)
);

function reportGoalProgress(goal: JointDeviceGoal, window: GoalWindow, prefix: readonly number[]): JointGoalResult {
  const creditedKWh = windowProgress(prefix, window.start, window.end);
  const primaryKWh = windowProgress(prefix, window.start, window.reserveStart);
  return {
    goalId: goal.goalId, revision: goal.revision, creditedKWh,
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
  if (!physical.slices.every(safelyBoundedHeat)) return { kind: 'unsupported', reason: 'thermal_authority' };
  const envelopes = thermalEnvelopes(thermalRuns(physical.slices));
  if (!envelopes) return { kind: 'unsupported', reason: 'thermal_states' };
  const windows = goalWindows(rankedGoals, physical.boundaries);
  const prefix = solveTimeline(physical, windows, envelopes);
  if (!prefix) return { kind: 'unavailable' };
  return {
    kind: 'allocated',
    bookings: physical.slices.flatMap((slice) => bookingsForSlice(slice, prefix)),
    goals: rankedGoals.map((goal, i) => reportGoalProgress(goal, windows[i]!, prefix)),
  };
}
