import type { AppContext } from '../../lib/app/appContext';
import {
  bindLegacyUserObjectiveRepository, UNAVAILABLE_USER_OBJECTIVES, type UserObjectiveRepository,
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
): RuntimeUserObjectives {
  const preparation = createModePreparationLifecycleStore(db);
  const authority = resolveUserGoalAuthority(db, ctx.homey.settings, preparation, ctx.getNow().getTime());
  if (authority.kind === 'unavailable') return { kind: 'unavailable', store: UNAVAILABLE_USER_OBJECTIVES };
  const publish = () => {
    ctx.deferredObjectiveActivePlanRecorder?.liveReports?.request();
    emitDeferredObjectiveRosterUpdatedForApp(ctx.homey, ctx.error.bind(ctx));
  };
  if (authority.kind === 'legacy') {
    return { kind: 'legacy', store: bindLegacyUserObjectiveRepository(ctx.homey.settings, publish) };
  }
  const { goals } = authority;
  publish();
  return { kind: 'canonical', store: {
    readGoal: (deviceId) => goals.readGoal(deviceId),
    readRoster: () => goals.readRoster(),
    writeGoal: (deviceId, expected, entry) => {
      if (goals.compareWrite(deviceId, expected, entry) !== 'applied') return false;
      publish();
      return true;
    },
    removeGoal: (deviceId, expected) => {
      if (expected.state === 'unavailable' || goals.compareRemove(deviceId, expected) !== 'applied') return false;
      publish();
      return true;
    },
  } };
}
