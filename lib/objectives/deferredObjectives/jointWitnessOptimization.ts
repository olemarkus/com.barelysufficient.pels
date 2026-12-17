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
const STAGED_PROGRAMS_PER_ENVELOPE = 4;
const MAX_STAGED_PROGRAMS = 16;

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

function canSearchExactly(envelopes: number, slices: readonly WitnessSlice[]): boolean {
  if (slices.length === 0) return true;
  let leaves = envelopes;
  for (const { witnesses } of slices) {
    leaves *= witnesses.length + 1;
    if (leaves > MAX_EXACT_LEAVES) return false;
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

function searchStaged(
  solve: SolveProgram, capacities: readonly number[], envelopes: readonly EnergyConstraint[][],
  slices: readonly WitnessSlice[], bounded: readonly WitnessSlice[],
): AllocationPrefix | 'witness_states' | undefined {
  if (envelopes.length * STAGED_PROGRAMS_PER_ENVELOPE > MAX_STAGED_PROGRAMS) return 'witness_states';
  const ordinary = ordinaryOnly(bounded);
  let best: ScoredPrefix | undefined;
  let upperBound: ScoredPrefix | undefined;
  let completeBound = true;
  const consider = (candidate: ScoredPrefix | undefined): void => {
    if (!candidate || (best && !isBetter(candidate.score, best.score))) return;
    if (!bounded.some((slice) => witnessConflict(candidate.prefix, slice))) best = candidate;
  };

  for (const envelope of envelopes) {
    const relaxed = solve(envelope);
    if (!relaxed) completeBound = false;
    else if (!upperBound || isBetter(relaxed.score, upperBound.score)) upperBound = relaxed;
    if (relaxed && !bounded.some((slice) => witnessConflict(relaxed.prefix, slice))) {
      consider(relaxed);
      continue;
    }

    consider(solve(envelope.concat(ordinary)));
    if (relaxed) consider(solve(envelope.concat(stageWitnessChoices(capacities, slices, relaxed.prefix))));
    consider(solve(envelope.concat(stageWitnessChoices(capacities, slices))));
  }
  if (!best) return undefined;
  return {
    prefix: best.prefix,
    optimality: completeBound && upperBound && !isBetter(upperBound.score, best.score) ? 'exact' : 'bounded',
  };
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
  return canSearchExactly(envelopes.length, bounded)
    ? searchExactly(solve, envelopes, bounded)
    : searchStaged(solve, capacities, envelopes, slices, bounded);
}
