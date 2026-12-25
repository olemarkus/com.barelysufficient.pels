import type { AppContext } from '../../lib/app/appContext';
import type { DailyBudgetUiPayload } from '../../packages/contracts/src/dailyBudgetTypes';

/**
 * Main's daily budget read, shared by its planner scope (`homeScope.ts`) and its
 * meter-silence monitor (`createHomePowerPipeline.ts`), so both answer "does a
 * limit rely on the meter?" from the same source; the capacity limits beside it
 * are Main's capacity owner (`AppContext.capacity`).
 * `null` while the budget service is not constructed or has no snapshot yet.
 */
export const readMainDailyBudgetSnapshot = (
  ctx: Pick<AppContext, 'dailyBudgetService'>,
): DailyBudgetUiPayload | null => ctx.dailyBudgetService?.getSnapshot() ?? null;
