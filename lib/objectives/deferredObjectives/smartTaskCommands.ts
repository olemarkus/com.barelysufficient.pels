import type {
  DeferredObjectiveRescueMode,
  DeferredObjectiveRescuePermissions,
  DeferredObjectiveRoster,
  DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  ObjectiveWriteOutcome, SmartTaskPermissionWriteOutcome,
} from './objectiveWrite';

/** The task store and device-scoped write shared by Flow and scheduled commands. */
export type SmartTaskCommandPort = {
  getDeferredObjectiveSettings(): DeferredObjectiveRoster;
  updateUserObjectivePermission(
    deviceId: string, key: keyof DeferredObjectiveRescuePermissions, mode: DeferredObjectiveRescueMode | undefined,
  ): SmartTaskPermissionWriteOutcome;
  upsertDeferredObjectiveForDevice(
    deviceId: string,
    deviceName: string | null,
    entry: DeferredObjectiveSettingsEntry,
  ): ObjectiveWriteOutcome;
};
