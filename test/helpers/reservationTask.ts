import type { DeferredObjectiveActivePlanRevisionV1 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { DevicePlanAuthority } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { partialDouble } from './partialDouble';

/** Reservation unit fixtures start after the coordinator has accepted a revision. */
export function reservationTask(
  deviceId: string, objective: DeferredObjectiveSettingsEntry, device: ObjectiveDeviceInput | undefined,
  latest?: DeferredObjectiveActivePlanRevisionV1 | null,
) {
  return {
    deviceId, objective, device,
    commitment: latest ? { kind: 'accepted' as const, latest, authority: partialDouble<DevicePlanAuthority>({}) }
      : { kind: 'absent' as const },
  };
}
