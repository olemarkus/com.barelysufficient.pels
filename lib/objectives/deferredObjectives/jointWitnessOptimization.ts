/* eslint-disable functional/immutable-data -- The search owns its queue and branch constraints. */
import { optimizeGoalWindows, type EnergyConstraint, type GoalWindow } from './goalWindowOptimization';

export type TrancheSpan = { start: number; end: number };

export type WitnessTranche = TrancheSpan & {
  goalCeiling: EnergyConstraint;
  sliceCapacityKWh: number;
  wholeRung: boolean;
};

export type WitnessSlice = TrancheSpan & {
  ordinary: TrancheSpan;
  witnesses: readonly WitnessTranche[];
  capacityKWh: number;
};

const FLOAT_EPSILON = 1e-10;
const MAX_PROGRAMS = 64;
// A full binary search uses at most two programs per leaf, including its relaxation.
const MAX_EXACT_LEAVES = MAX_PROGRAMS / 2;
const MAX_WITNESSES_PER_SLICE = 16;
const MAX_STAGED_PROGRAMS = 16;
// About four whole programs on a 24-hour quarter-hour graph.
const WIDE_THERMAL_TRANCHES = 384;
const WIDE_TRANCHES = 96;
const WIDE_ORDINARY_LEAVES = 3;
const MIN_CAPPED_WITNESS_ENVELOPES = 8;
const CAPPED_WITNESS_ORDINARY_PROGRAMS = 4;
// Counts the relaxation and up to two extra attempts after numerical failures.
const MAX_WIDE_ORDINARY_PROGRAMS = 6;

export type WitnessOptimality = 'exact' | 'bounded';
type AllocationPrefix = { prefix: readonly number[]; optimality: WitnessOptimality };
type ScoredPrefix = { prefix: readonly number[]; score: readonly number[] };

type GoalWindowProgram = {
  capacities: readonly number[];
  windows: readonly GoalWindow[];
  costs: readonly (readonly number[])[];
};

type SolveProgram = (constraints: readonly EnergyConstraint[]) => ScoredPrefix | undefined;

export function windowProgress(prefix: readonly number[], from: number, to: number): number {
  return Math.max(0, prefix[to]! - prefix[from]!);
}

function objectiveScore(
  prefix: readonly number[], windows: readonly GoalWindow[], costs: readonly (readonly number[])[],
): number[] {
  return [
    ...windows.map((goal) => -Math.min(goal.needKWh, windowProgress(prefix, goal.start, goal.end))),
    ...windows.map((goal) => -Math.min(goal.needKWh, windowProgress(prefix, goal.start, goal.reserveStart))),
    ...costs.map((weights) => weights.reduce((sum, weight, i) => sum + weight * (prefix[i + 1]! - prefix[i]!), 0)),
  ];
}

function isBetter(left: readonly number[], right: readonly number[]): boolean {
  for (const [i, value] of left.entries()) {
    const diff = value - right[i]!;
    if (Math.abs(diff) > FLOAT_EPSILON) return diff < 0;
  }
  return false;
}

const energyWithin = (prefix: readonly number[], span: TrancheSpan): number => (
  windowProgress(prefix, span.start, span.end)
);

function witnessConflict(prefix: readonly number[], slice: WitnessSlice): boolean {
  const used = slice.witnesses.filter((witness) => energyWithin(prefix, witness) > FLOAT_EPSILON);
  const witness = used[0];
  if (!witness) return false;
  const { from, to, limit } = witness.goalCeiling;
  return used.length > 1 || energyWithin(prefix, slice) > witness.sliceCapacityKWh + FLOAT_EPSILON
    || (witness.wholeRung && energyWithin(prefix, slice.ordinary) > FLOAT_EPSILON)
    || windowProgress(prefix, from, to) > limit + FLOAT_EPSILON;
}

const withLimit = ({ start, end }: TrancheSpan, limit: number): EnergyConstraint => ({ from: start, to: end, limit });
const disable = (span: TrancheSpan): EnergyConstraint => withLimit(span, 0);

function sliceChoice(slice: WitnessSlice, selected: WitnessTranche | undefined): EnergyConstraint[] {
  return [
    ...slice.witnesses.filter((witness) => witness !== selected).map(disable),
    ...(selected ? [selected.goalCeiling, withLimit(slice, selected.sliceCapacityKWh)] : []),
    ...(selected?.wholeRung ? [disable(slice.ordinary)] : []),
  ];
}

const ordinaryOnly = (slices: readonly WitnessSlice[]): EnergyConstraint[] => (
  slices.flatMap((slice) => sliceChoice(slice, undefined))
);

function solveProgramFor({ capacities, windows, costs }: GoalWindowProgram): SolveProgram {
  return (constraints) => {
    const prefix = optimizeGoalWindows(capacities, windows, constraints, costs);
    return prefix && { prefix, score: objectiveScore(prefix, windows, costs) };
  };
}

function canSearchExactly(
  envelopes: number, slices: readonly WitnessSlice[], maxLeaves = MAX_EXACT_LEAVES,
): boolean {
  if (slices.length === 0) return true;
  let leaves = envelopes;
  for (const { witnesses } of slices) {
    leaves *= witnesses.length + 1;
    if (leaves > maxLeaves) return false;
  }
  return true;
}

type SearchBranch = { constraints: EnergyConstraint[]; upperBound?: readonly number[] };

function sliceBranches(
  constraints: readonly EnergyConstraint[], conflict: WitnessSlice, upperBound: readonly number[],
): SearchBranch[] {
  return [undefined, ...conflict.witnesses].map((witness) => ({
    constraints: constraints.concat(sliceChoice(conflict, witness)),
    upperBound,
  }));
}

function canImprove(upperBound: readonly number[] | undefined, best: ScoredPrefix | undefined): boolean {
  return !best || !upperBound || isBetter(upperBound, best.score);
}

function searchExactly(
  solve: SolveProgram, envelopes: readonly EnergyConstraint[][], bounded: readonly WitnessSlice[],
): AllocationPrefix | 'witness_states' | undefined {
  const pending: SearchBranch[] = envelopes.map((constraints) => ({ constraints }));
  if (bounded.length > 0 && envelopes[0]) {
    pending.push({ constraints: envelopes[0].concat(ordinaryOnly(bounded)) });
  }
  let best: ScoredPrefix | undefined;
  let programs = 0;
  for (let branch = pending.pop(); branch; branch = pending.pop()) {
    if (!canImprove(branch.upperBound, best)) continue;
    if (programs >= MAX_PROGRAMS) return 'witness_states';
    programs += 1;
    const candidate = solve(branch.constraints);
    if (!candidate || !canImprove(candidate.score, best)) continue;
    const conflict = bounded.find((slice) => witnessConflict(candidate.prefix, slice));
    if (!conflict) {
      best = candidate;
      continue;
    }
    for (const child of sliceBranches(branch.constraints, conflict, candidate.score)) pending.push(child);
  }
  return best && { prefix: best.prefix, optimality: 'exact' };
}

type SliceStage = { usefulKWh: number; witness?: WitnessTranche };

function stageSlice(
  slice: WitnessSlice, ordinaryKWh: number, wantedKWh: number, stagedPrefix: readonly number[],
): SliceStage {
  let best: SliceStage = { usefulKWh: Math.min(wantedKWh, ordinaryKWh) };
  let bestPrivilegedKWh = 0;
  if (best.usefulKWh === wantedKWh) return best;
  for (const witness of slice.witnesses) {
    const { from, limit } = witness.goalCeiling;
    const roomKWh = Math.max(0, limit - windowProgress(stagedPrefix, from, slice.start));
    // A lower thermal target runs first. Only the independent ordinary
    // remainder can then take the slice past that sponsor's target.
    const ordinaryAfter = !witness.wholeRung && witness.end <= slice.ordinary.start ? ordinaryKWh : 0;
    const usable = Math.min(wantedKWh, witness.sliceCapacityKWh, roomKWh + ordinaryAfter);
    const privilegedKWh = witness.wholeRung ? usable : Math.max(0, usable - ordinaryKWh);
    const improvement = usable - best.usefulKWh;
    const usesLessAuthority = Math.abs(improvement) <= FLOAT_EPSILON && privilegedKWh < bestPrivilegedKWh;
    if (improvement > FLOAT_EPSILON || usesLessAuthority) {
      best = { usefulKWh: usable, witness };
      bestPrivilegedKWh = privilegedKWh;
    }
  }
  return best;
}

/** Choose one complete leaf per slice. The selected program, not this scan, books the work. */
function stageWitnessChoices(
  capacities: readonly number[], slices: readonly WitnessSlice[], relaxedPrefix?: readonly number[],
): EnergyConstraint[] {
  const stagedPrefix = Array<number>(capacities.length + 1).fill(0);
  const constraints: EnergyConstraint[] = [];
  let previousEnd = 0;
  for (const slice of slices) {
    // The physical timeline inserts zero-capacity gaps between supplied slices.
    for (let boundary = previousEnd + 1; boundary <= slice.start; boundary += 1) {
      stagedPrefix[boundary] = stagedPrefix[previousEnd]!;
    }
    const ordinaryKWh = capacities.slice(slice.ordinary.start, slice.ordinary.end)
      .reduce((sum, capacity) => sum + capacity, 0);
    const wantedKWh = relaxedPrefix ? energyWithin(relaxedPrefix, slice) : slice.capacityKWh;
    const staged = stageSlice(slice, ordinaryKWh, wantedKWh, stagedPrefix);
    stagedPrefix[slice.end] = stagedPrefix[slice.start]! + staged.usefulKWh;
    previousEnd = slice.end;
    for (const constraint of sliceChoice(slice, staged.witness)) constraints.push(constraint);
  }
  return constraints;
}

type RelaxedEnvelope = { constraints: readonly EnergyConstraint[]; relaxed: ScoredPrefix | undefined };

function compareRelaxedEnvelopes(left: RelaxedEnvelope, right: RelaxedEnvelope): number {
  // Unknown bounds are promising too. Equal bounds keep the original envelope order.
  const a = left.relaxed;
  const b = right.relaxed;
  if (!a) return b ? -1 : 0;
  if (!b) return 1;
  return isBetter(a.score, b.score) ? -1 : Number(isBetter(b.score, a.score));
}

function searchStaged(
  solve: SolveProgram, capacities: readonly number[], envelopes: readonly EnergyConstraint[][],
  slices: readonly WitnessSlice[], bounded: readonly WitnessSlice[],
): AllocationPrefix | 'witness_states' | undefined {
  // An envelope needs at least its relaxation to establish a bound.
  if (envelopes.length > MAX_STAGED_PROGRAMS) return 'witness_states';
  let remaining = MAX_STAGED_PROGRAMS;
  const run: SolveProgram = (constraints) => {
    if (remaining === 0) return undefined;
    remaining -= 1;
    return solve(constraints);
  };
  let best: ScoredPrefix | undefined;
  const accept = (candidate: ScoredPrefix | undefined): boolean => {
    if (!candidate || bounded.some((slice) => witnessConflict(candidate.prefix, slice))) return false;
    if (canImprove(candidate.score, best)) best = candidate;
    return true;
  };
  const unresolved = envelopes.flatMap((constraints): RelaxedEnvelope[] => {
    const relaxed = run(constraints);
    return accept(relaxed) ? [] : [{ constraints, relaxed }];
  }).sort(compareRelaxedEnvelopes);
  const canStillImprove = ({ relaxed }: RelaxedEnvelope): boolean => canImprove(relaxed?.score, best);

  // Compare all relevant ordinary alternatives before spending budget on complete witness leaves.
  const ordinary = ordinaryOnly(bounded);
  for (const envelope of unresolved) {
    if (!canStillImprove(envelope)) continue;
    if (remaining === 0) return 'witness_states';
    accept(run(envelope.constraints.concat(ordinary)));
  }
  const tryWholeLeaves = (envelope: RelaxedEnvelope): void => {
    if (!canStillImprove(envelope)) return;
    const { constraints, relaxed } = envelope;
    if (relaxed) accept(run(constraints.concat(stageWitnessChoices(capacities, slices, relaxed.prefix))));
    if (remaining > 0 && canStillImprove(envelope)) {
      accept(run(constraints.concat(stageWitnessChoices(capacities, slices))));
    }
  };
  for (const envelope of unresolved) {
    if (remaining === 0) break;
    tryWholeLeaves(envelope);
  }
  return best && { prefix: best.prefix, optimality: unresolved.some(canStillImprove) ? 'bounded' : 'exact' };
}

function commonConstraints(envelopes: readonly EnergyConstraint[][]): EnergyConstraint[] {
  const [first, ...others] = envelopes;
  const key = ({ from, to, limit }: EnergyConstraint): string => `${from}:${to}:${limit}`;
  const keys = others.map((envelope) => new Set(envelope.map(key)));
  return first!.filter((constraint) => keys.every((set) => set.has(key(constraint))));
}

function envelopeExcess(prefix: readonly number[], envelope: readonly EnergyConstraint[]): number {
  let excess = 0;
  for (const { from, to, limit } of envelope) {
    const over = prefix[to]! - prefix[from]! - limit;
    if (over > FLOAT_EPSILON) excess += over;
  }
  return excess;
}

function rankEnvelopes(envelopes: readonly EnergyConstraint[][], relaxed: ScoredPrefix | undefined) {
  return envelopes.map((constraints, index) => ({
    constraints, index, excess: relaxed ? envelopeExcess(relaxed.prefix, constraints) : 0,
  })).sort((a, b) => a.excess - b.excess || b.index - a.index);
}

function boundedOptimality(best: ScoredPrefix, relaxed: ScoredPrefix | undefined): WitnessOptimality {
  return relaxed !== undefined && !isBetter(relaxed.score, best.score) ? 'exact' : 'bounded';
}

/** Try the common bound first, then compare complete thermal envelopes within the work limit. */
function searchWideOrdinary(
  solve: SolveProgram, envelopes: readonly EnergyConstraint[][], maxPrograms = MAX_WIDE_ORDINARY_PROGRAMS,
): (ScoredPrefix & { optimality: WitnessOptimality }) | undefined {
  const relaxed = solve(commonConstraints(envelopes));
  const ordered = rankEnvelopes(envelopes, relaxed);
  if (relaxed && ordered[0]?.excess === 0) return { ...relaxed, optimality: 'exact' };

  let best: { plan: ScoredPrefix; index: number } | undefined;
  let successes = 0;
  for (const { constraints, index } of ordered.slice(0, maxPrograms - 1)) {
    const plan = solve(constraints);
    if (!plan) continue;
    successes += 1;
    if (!best || isBetter(plan.score, best.plan.score)
      || (index > best.index && !isBetter(best.plan.score, plan.score))) best = { plan, index };
    if (successes === WIDE_ORDINARY_LEAVES) break;
  }
  return best && { ...best.plan, optimality: boundedOptimality(best.plan, relaxed) };
}

/** Global relaxation, capped ordinary baseline, and one independently verified whole witness leaf. */
function searchCappedWitnesses(
  solve: SolveProgram, capacities: readonly number[], envelopes: readonly EnergyConstraint[][],
  slices: readonly WitnessSlice[], bounded: readonly WitnessSlice[],
): AllocationPrefix | undefined {
  const verified = (candidate: ScoredPrefix): boolean => (
    !bounded.some((slice) => witnessConflict(candidate.prefix, slice))
    && envelopes.some((envelope) => envelopeExcess(candidate.prefix, envelope) === 0)
  );
  const relaxed = solve(commonConstraints(envelopes));
  if (relaxed && verified(relaxed)) return { prefix: relaxed.prefix, optimality: 'exact' };

  const ordinary = ordinaryOnly(bounded);
  const baseline = searchWideOrdinary(
    (constraints) => solve(constraints.concat(ordinary)), envelopes, CAPPED_WITNESS_ORDINARY_PROGRAMS,
  );
  const thermal = rankEnvelopes(envelopes, relaxed)[0]!.constraints;
  const leaf = solve(thermal.concat(stageWitnessChoices(capacities, slices, relaxed?.prefix)));
  const ordinaryPlan = baseline && verified(baseline) ? baseline : undefined;
  const best = leaf && verified(leaf) && canImprove(leaf.score, ordinaryPlan) ? leaf : ordinaryPlan;
  return best && { prefix: best.prefix, optimality: boundedOptimality(best, relaxed) };
}

/**
 * Small domains search every feasible alternative. Wide horizons compare
 * a fixed set of verified whole programs and report when their optimum
 * cannot be proved against the optimistic bound.
 */
export function solveWitnessedGoalWindows(
  capacities: readonly number[],
  windows: readonly GoalWindow[],
  thermalEnvelopes: readonly EnergyConstraint[][],
  costs: readonly (readonly number[])[],
  slices: readonly WitnessSlice[],
): AllocationPrefix | 'witness_states' | undefined {
  const bounded = slices.filter(({ witnesses }) => witnesses.length > 0);
  if (bounded.some(({ witnesses }) => witnesses.length > MAX_WITNESSES_PER_SLICE)) return 'witness_states';
  const sharedCaps = bounded.map((slice) => withLimit(slice, slice.capacityKWh));
  const envelopes = thermalEnvelopes.map((envelope) => envelope.concat(sharedCaps));
  const solve = solveProgramFor({ capacities, windows, costs });
  const count = envelopes.length;
  const wide = capacities.length >= WIDE_TRANCHES;
  if (bounded.length === 0 && count > WIDE_ORDINARY_LEAVES + 1
    && (wide || count * capacities.length > WIDE_THERMAL_TRANCHES)) {
    const result = searchWideOrdinary(solve, envelopes);
    return result && { prefix: result.prefix, optimality: result.optimality };
  }
  const exact = canSearchExactly(count, bounded);
  // An exact forest needs at most twice its leaves, including the ordinary seed.
  // A single-envelope staged search already uses at most four programs.
  const needsWideCap = wide && (exact ? !canSearchExactly(count, bounded, MAX_WIDE_ORDINARY_PROGRAMS / 2) : count > 1);
  if (bounded.length > 0 && (count >= MIN_CAPPED_WITNESS_ENVELOPES || needsWideCap) && count <= MAX_STAGED_PROGRAMS) {
    return searchCappedWitnesses(solve, capacities, envelopes, slices, bounded);
  }
  return exact
    ? searchExactly(solve, envelopes, bounded)
    : searchStaged(solve, capacities, envelopes, slices, bounded);
}
