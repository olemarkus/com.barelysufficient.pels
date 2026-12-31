import type { SettingsUiSmartTaskCancelResponse } from '../../../packages/contracts/src/smartTaskEdit';
import type { DeviceDataHolder } from '../../ports/deviceDataHolder';
import type { UserObjectiveReader } from './objectiveStore';

/** What ends a Smart task: the same reader and cancel the owner's own Cancel goes through. */
type SmartTaskCancelHost = {
  readUserObjectiveStore(): Pick<UserObjectiveReader, 'readRoster'>;
  cancelDeferredObjective(deviceId: string): SettingsUiSmartTaskCancelResponse;
};

/** The devices' Smart tasks as clearable per-device data: clearing one cancels it. */
export const createSmartTaskDataHolder = (host: SmartTaskCancelHost): DeviceDataHolder => {
  const readTaskDeviceIds = (): string[] | null => {
    const roster = host.readUserObjectiveStore().readRoster();
    return roster.status === 'resolved' ? Object.keys(roster.settings.objectivesByDeviceId) : null;
  };
  return {
    name: 'smart_tasks',
    deviceIds: readTaskDeviceIds,
    clear: (ids) => {
      const taskDeviceIds = readTaskDeviceIds();
      if (taskDeviceIds === null) return false;
      return taskDeviceIds.filter((deviceId) => ids.has(deviceId))
        .map((deviceId) => host.cancelDeferredObjective(deviceId))
        .every((outcome) => outcome.ok || outcome.reason === 'task_not_found');
    },
  };
};
