import type { UserdataDatabase } from '../../lib/store/userdataDatabase';
import {
  createPlanHistoryStore,
  type PlanHistoryStore,
} from '../../lib/objectives/deferredObjectives/planHistoryStore';

/**
 * The smart-task plan history's repository on the app's userdata database.
 * Built where the recorder is wired, not in one file that opens the database
 * and lists every domain's repository: a domain's wiring owns its repository,
 * and a wiring file naming every domain would be the cross-peer composition
 * the layer's rules forbid.
 */
export const createPlanHistoryStoreForApp = (database: UserdataDatabase): PlanHistoryStore => (
  createPlanHistoryStore(database)
);
