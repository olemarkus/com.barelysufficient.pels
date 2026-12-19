import { bindCanonicalUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/userGoalStore';
import type { AppContext } from '../../lib/app/appContext';
import {
  UNAVAILABLE_USER_OBJECTIVES, type UserObjectiveRepository,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { UserdataDatabase } from '../../lib/store/userdataDatabase';
import { createModePreparationLifecycleStore }
  from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { resolveUserGoalAuthority } from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import { UserGoalAuthorityOwner } from '../../lib/objectives/deferredObjectives/userGoalAuthorityOwner';
import { emitDeferredObjectiveRosterUpdatedForApp } from '../settingsUiAppRuntime';

export { UNAVAILABLE_USER_OBJECTIVES };

export type UserObjectiveSourceHost = { readUserObjectiveStore: () => UserObjectiveRepository };
export type SmartTaskAppContext = AppContext & UserObjectiveSourceHost;

/** Build the user goal owner over the open database; its constructor makes the boot import attempt. */
export function createUserGoalAuthorityOwner(
  ctx: Pick<AppContext, 'homey' | 'getNow' | 'error' | 'deferredObjectiveActivePlanRecorder'>, db: UserdataDatabase,
): UserGoalAuthorityOwner {
  const preparation = createModePreparationLifecycleStore(db);
  const publish = () => {
    ctx.deferredObjectiveActivePlanRecorder?.liveReports?.request();
    emitDeferredObjectiveRosterUpdatedForApp(ctx.homey, ctx.error.bind(ctx));
  };
  return new UserGoalAuthorityOwner({
    resolve: (nowMs) => resolveUserGoalAuthority(db, ctx.homey.settings, preparation, nowMs),
    bindCanonical: (goals) => bindCanonicalUserObjectiveRepository(goals, publish),
    publish,
  }, ctx.getNow().getTime());
}
