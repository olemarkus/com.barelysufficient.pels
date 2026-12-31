import { scheduleActionDeviceId } from '../../packages/shared-domain/src/settings/schedules';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { SettingsPort } from '../ports/homeyRuntime';
import { SCHEDULE_TASK_ENABLED_PREFIX, type ScheduleService } from './scheduleService';

/**
 * The schedules that run a device's Smart task, and that device's schedule
 * pause, as clearable per-device data. A schedule runs one device's task, so
 * it goes with the device. Unreadable until the service has started.
 */
export const createScheduleDataHolder = (
  getService: () => Pick<ScheduleService, 'definitions' | 'write'> | undefined,
  settings: Pick<SettingsPort, 'getKeys' | 'unset'>,
): DeviceDataHolder => {
  const taskSchedules = (service: Pick<ScheduleService, 'definitions'>) => service.definitions()
    .flatMap(({ id, action }) => {
      const deviceId = scheduleActionDeviceId(action);
      return deviceId === null ? [] : [{ id, deviceId }];
    });
  const pausedDeviceIds = (): string[] => settings.getKeys()
    .filter((key) => key.startsWith(SCHEDULE_TASK_ENABLED_PREFIX))
    .map((key) => key.slice(SCHEDULE_TASK_ENABLED_PREFIX.length));
  return {
    name: 'schedules',
    deviceIds: () => {
      const service = getService();
      return service === undefined
        ? null : [...taskSchedules(service).map(({ deviceId }) => deviceId), ...pausedDeviceIds()];
    },
    clear: (ids) => {
      const service = getService();
      if (service === undefined) return false;
      for (const { id } of taskSchedules(service).filter(({ deviceId }) => ids.has(deviceId))) {
        service.write({ type: 'delete', id });
      }
      for (const deviceId of pausedDeviceIds().filter((id) => ids.has(id))) {
        settings.unset(`${SCHEDULE_TASK_ENABLED_PREFIX}${deviceId}`);
      }
      return true;
    },
  };
};
