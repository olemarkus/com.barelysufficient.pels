import type { AppContext } from '../../lib/app/appContext';
import type { ObjectiveGoalWriteSource } from '../../lib/objectives/deferredObjectives/objectiveStore';

/** Each production boot binds its goal store once. Older host contexts still use the legacy adapter. */
export const readRuntimeUserObjectives = (
  ctx: Pick<AppContext, 'homey' | 'readUserObjectiveStore'>,
): ObjectiveGoalWriteSource => ctx.readUserObjectiveStore?.() ?? ctx.homey.settings;
