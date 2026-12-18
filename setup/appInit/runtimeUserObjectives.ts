import { bindCanonicalUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/userGoalStore';
import type { AppContext } from '../../lib/app/appContext';
import {
  bindLegacyUserObjectiveRepository, UNAVAILABLE_USER_OBJECTIVES, type UserObjectiveRepository, type LegacyPreparation,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { UserdataDatabase } from '../../lib/store/userdataDatabase';
import { createModePreparationLifecycleStore }
  from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import {
  resolveUserGoalAuthority, type UserGoalAuthority,
} from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import { emitDeferredObjectiveRosterUpdatedForApp } from '../settingsUiAppRuntime';

export { UNAVAILABLE_USER_OBJECTIVES };

export type UserObjectiveSourceHost = { readUserObjectiveStore: () => UserObjectiveRepository };
export type SmartTaskAppContext = AppContext & UserObjectiveSourceHost;

type RuntimeUserObjectives = { kind: UserGoalAuthority['kind']; store: UserObjectiveRepository };

export function bindRuntimeUserObjectives(
  ctx: Pick<AppContext, 'homey' | 'getNow' | 'error' | 'deferredObjectiveActivePlanRecorder'>, db: UserdataDatabase,
  readPreparation: () => LegacyPreparation | undefined,
): RuntimeUserObjectives {
  const preparation = createModePreparationLifecycleStore(db);
  const authority = resolveUserGoalAuthority(db, ctx.homey.settings, preparation, ctx.getNow().getTime());
  if (authority.kind === 'unavailable') return { kind: 'unavailable', store: UNAVAILABLE_USER_OBJECTIVES };
  const publish = () => {
    ctx.deferredObjectiveActivePlanRecorder?.liveReports?.request();
    emitDeferredObjectiveRosterUpdatedForApp(ctx.homey, ctx.error.bind(ctx));
  };
  if (authority.kind === 'legacy') {
    return { kind: 'legacy', store: bindLegacyUserObjectiveRepository(ctx.homey.settings, publish, readPreparation) };
  }
  const { goals } = authority;
  publish();
  return { kind: 'canonical', store: bindCanonicalUserObjectiveRepository(goals, publish) };
}
