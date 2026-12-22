import type { DeviceTransport } from '../../lib/device/deviceTransport';

/**
 * The charger and car reads the settings-UI device list asks the device manager
 * for every listed device, answering "no car, nothing waiting, no session high".
 * Spread into a `DeviceTransport` double so a new per-device read is added once.
 */
export const noChargerCarReads: Pick<DeviceTransport,
  'getAssociatedCar' | 'getCarConfirmation' | 'getCarIdentificationState' | 'readStateOfChargeSessionHigh'
> = {
  getAssociatedCar: () => undefined,
  getCarConfirmation: () => undefined,
  getCarIdentificationState: () => 'not_waiting',
  readStateOfChargeSessionHigh: () => undefined,
};
