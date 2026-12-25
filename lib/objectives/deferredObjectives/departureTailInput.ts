import type { DeferredObjectiveDepartureTail } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveEnergyResolution } from './profileEnergyResolution';
import type { DeferredObjectiveStep } from './types';

// The departure tail a scheduled task carries into planning. `departureTail.ts`
// resolves and plans it; the task shapes in `priorityAllocation.ts` name it here
// without importing the planner.

export type TailNeed = {
  targetBeforePercent: number;
  energy: Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }>;
};

export type DepartureTailInput = {
  prior: DeferredObjectiveDepartureTail | undefined;
  step: DeferredObjectiveStep | null;
  candidates: TailNeed[];
  remainingUnits: number;
  currentValue: number;
  incompatible?: true;
};
