import type {
  DeferredObjectiveRescueMode,
  DeferredObjectiveRescuePermissions,
  DeferredObjectiveRoster,
  DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  DeparturePreferencePolicy, ObjectiveWriteOutcome, RescuePolicy, SmartTaskPermissionWriteOutcome,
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
    rescue?: RescuePolicy,
    departure?: DeparturePreferencePolicy,
  ): ObjectiveWriteOutcome;
};

/**
 * A deadline command replaces the goal and merges any explicit grants into its standing permissions.
 * Scheduled tasks use the schedule's departure preference for each occurrence.
 */
export const setSmartTaskDeadline = (
  port: Pick<SmartTaskCommandPort, 'upsertDeferredObjectiveForDevice'>,
  deviceId: string,
  deviceName: string | null,
  entry: DeferredObjectiveSettingsEntry,
  departure: DeparturePreferencePolicy = 'preserve',
): ObjectiveWriteOutcome => port.upsertDeferredObjectiveForDevice(deviceId, deviceName, entry, 'merge', departure);
