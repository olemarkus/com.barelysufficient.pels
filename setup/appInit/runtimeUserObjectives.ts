import type { AppContext } from '../../lib/app/appContext';
import {
  UNAVAILABLE_USER_OBJECTIVES, type ObjectiveGoalWriteSource,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { UserdataDatabase } from '../../lib/store/userdataDatabase';
import { createModePreparationLifecycleStore }
  from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import {
  resolveUserGoalAuthority, type UserGoalAuthority,
} from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import { emitDeferredObjectiveRosterUpdatedForApp } from '../settingsUiAppRuntime';

type RuntimeUserObjectives = { kind: UserGoalAuthority['kind']; store: ObjectiveGoalWriteSource };

export const unavailableUserObjectives: RuntimeUserObjectives = {
  kind: 'unavailable', store: UNAVAILABLE_USER_OBJECTIVES,
};

export function bindRuntimeUserObjectives(
  ctx: Pick<AppContext, 'homey' | 'getNow' | 'error'>, db: UserdataDatabase,
): RuntimeUserObjectives {
  const preparation = createModePreparationLifecycleStore(db);
  const authority = resolveUserGoalAuthority(db, ctx.homey.settings, preparation, ctx.getNow().getTime());
  if (authority.kind === 'unavailable') return unavailableUserObjectives;
  if (authority.kind === 'legacy') return { kind: 'legacy', store: ctx.homey.settings };
  const { goals } = authority;
  const publish = () => emitDeferredObjectiveRosterUpdatedForApp(ctx.homey, ctx.error.bind(ctx));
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
      if (goals.compareRemove(deviceId, expected) !== 'applied') return false;
      publish();
      return true;
    },
  } };
}

/** Each production boot binds its goal store once. Older host contexts still use the legacy adapter. */
export const readRuntimeUserObjectives = (
  ctx: Pick<AppContext, 'homey' | 'readUserObjectiveStore'>,
): ObjectiveGoalWriteSource => ctx.readUserObjectiveStore?.() ?? ctx.homey.settings;
