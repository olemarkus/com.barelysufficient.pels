import type { AppContext } from '../../lib/app/appContext';
import { createDeviceDataHolders, DeviceData, type DeviceDataOwners } from '../../lib/deviceData';

/** The stored device data owner over the app's own holders of it (`lib/deviceData/deviceDataHolders.ts`). */
export const createDeviceDataForApp = (
  app: DeviceDataOwners & Pick<AppContext, 'homey' | 'timers' | 'getUserdataDatabase' | 'refreshTargetDevicesSnapshot'>,
  ...owners: Parameters<typeof createDeviceDataHolders> extends [unknown, ...infer Rest] ? Rest : never
): DeviceData => new DeviceData(
  app.homey.settings, app.timers, () => app.getUserdataDatabase(), createDeviceDataHolders(app, ...owners),
  () => app.refreshTargetDevicesSnapshot({ fast: true, emitFlowBackedRefresh: false, recordHomeyEnergySample: false }),
);
