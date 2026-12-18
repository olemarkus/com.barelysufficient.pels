import type {
  DeferredObjectiveActivePlanRevisionV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveHorizonPlan } from './types';

type FloorVerdict = Pick<DeferredObjectiveHorizonPlan, 'floorShortfallCause' | 'budgetContributedToShortfall'>;
type RevisionVerdict = Pick<DeferredObjectiveActivePlanRevisionV1, keyof FloorVerdict>;

/** The recorder, metadata comparison and budget copy share the same compact
 * representation. A sole budget constraint already carries the proof. */
export function revisionShortfall(verdict: FloorVerdict): RevisionVerdict {
  const { floorShortfallCause, budgetContributedToShortfall } = verdict;
  return {
    ...(floorShortfallCause !== 'none' ? { floorShortfallCause } : {}),
    ...(budgetContributedToShortfall && floorShortfallCause !== 'budget'
      ? { budgetContributedToShortfall: true } : {}),
  };
}
