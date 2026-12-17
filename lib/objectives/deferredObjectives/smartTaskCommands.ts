import { applyTaskPermissionChanges } from './taskPermissions';
import type {
  DeferredObjectiveRescueMode,
  DeferredObjectiveRescuePermissions,
  DeferredObjectiveRoster,
  DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeparturePreferencePolicy, ObjectiveWriteOutcome, RescuePolicy } from './objectiveWrite';
import { isUserObjective, type ObjectiveForDeviceRead } from './objectiveStore';

/** The task store and device-scoped write shared by Flow and scheduled commands. */
export type SmartTaskCommandPort = {
  getDeferredObjectiveSettings(): DeferredObjectiveRoster;
  readObjective(deviceId: string): ObjectiveForDeviceRead;
  upsertDeferredObjectiveForDevice(
    deviceId: string,
    deviceName: string | null,
    entry: DeferredObjectiveSettingsEntry,
    rescue?: RescuePolicy,
    departure?: DeparturePreferencePolicy,
  ): ObjectiveWriteOutcome;
};

export type SmartTaskPermissionWriteOutcome = ObjectiveWriteOutcome
  | { persisted: false; reason: 'no_task' };

/**
 * A deadline command replaces the goal and merges any explicit grants into its standing permissions.
 * Scheduled tasks use the schedule's departure preference for each occurrence.
 */
export const setSmartTaskDeadline = (
  port: SmartTaskCommandPort,
  deviceId: string,
  deviceName: string | null,
  entry: DeferredObjectiveSettingsEntry,
  departure: DeparturePreferencePolicy = 'preserve',
): ObjectiveWriteOutcome => port.upsertDeferredObjectiveForDevice(deviceId, deviceName, entry, 'merge', departure);

/** Set or clear one standing permission, without writing when its mode is unchanged. */
export const setSmartTaskRescuePermission = (
  port: SmartTaskCommandPort,
  deviceId: string,
  key: keyof DeferredObjectiveRescuePermissions,
  mode: DeferredObjectiveRescueMode | undefined,
): SmartTaskPermissionWriteOutcome => {
  const stored = port.readObjective(deviceId);
  if (stored.state === 'unavailable') return { persisted: false, reason: 'untrusted_absence' };
  const entry = stored.state === 'present' ? stored.entry : undefined;
  if (!isUserObjective(entry)) return { persisted: false, reason: 'no_task' };
  if (entry.rescue?.[key] === mode) return { persisted: true };
  const rescue = applyTaskPermissionChanges(entry.rescue, { [key]: mode ?? 'revoke' });
  return port.upsertDeferredObjectiveForDevice(deviceId, null, { ...entry, rescue }, 'replace');
};
