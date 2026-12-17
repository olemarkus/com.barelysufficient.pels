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

function choicesForSlice(slice: WitnessSlice): EnergyConstraint[][] {
  return [
    slice.witnesses.map(disable),
    ...slice.witnesses.map((selected) => [
      selected.goalCeiling,
      withLimit(slice, selected.sliceCapacityKWh),
      ...slice.witnesses.filter((witness) => witness !== selected).map(disable),
      ...(selected.wholeRung ? [disable(slice.ordinary)] : []),
    ]),
  ];
}

function initialPrograms(thermalEnvelopes: readonly EnergyConstraint[][], slices: readonly WitnessSlice[]) {
  const sharedCaps = slices.map((slice) => withLimit(slice, slice.capacityKWh));
  const pending = thermalEnvelopes.map((envelope) => envelope.concat(sharedCaps));
  if (slices.length > 0 && pending[0]) {
    // Include a wholly ordinary candidate even when the first relaxation mixes proofs.
    pending.push(pending[0].concat(slices.flatMap(({ witnesses }) => witnesses.map(disable))));
  }
  return pending;
}

/**
 * Relax competing proofs into one physical horizon, then branch only on slices
 * whose chosen work still lacks one complete witness. Every branch narrows the
 * same program, so its score is an upper bound on later feasible choices.
 */
export function solveWitnessedGoalWindows(
  capacities: readonly number[],
  windows: readonly GoalWindow[],
  thermalEnvelopes: readonly EnergyConstraint[][],
  costs: readonly (readonly number[])[],
  slices: readonly WitnessSlice[],
): readonly number[] | 'witness_states' | undefined {
  const bounded = slices.filter(({ witnesses }) => witnesses.length > 0);
  const pending = initialPrograms(thermalEnvelopes, bounded);
  let best: { prefix: readonly number[]; score: number[] } | undefined;
  let programs = 0;
  for (let constraints = pending.pop(); constraints; constraints = pending.pop()) {
    if (programs >= MAX_PROGRAMS) return 'witness_states';
    programs += 1;
    const prefix = optimizeGoalWindows(capacities, windows, constraints, costs);
    if (!prefix) continue;
    const score = objectiveScore(prefix, windows, costs);
    if (best && !isBetter(score, best.score)) continue;
    const conflict = bounded.find((slice) => witnessConflict(prefix, slice));
    if (conflict) {
      // A child only fixes this conflict. Its optimum must be checked again
      // because changing this slice can expose another incompatible proof.
      for (const choice of choicesForSlice(conflict)) pending.push(constraints.concat(choice));
    } else {
      best = { prefix, score };
    }
  }
  return best?.prefix;
}
