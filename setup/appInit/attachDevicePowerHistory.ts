import type { DevicePowerFigures } from '../../lib/device/devicePowerFigures';
import { DevicePowerHistoryImporter, type PowerHistorySettings } from '../../lib/device/devicePowerHistoryImporter';
import { createHomeyWebApiGet } from '../homeyWebApi';

export const attachDevicePowerHistory = (
  settings: PowerHistorySettings,
  powerFigures: DevicePowerFigures,
  refreshDeviceSnapshot: () => Promise<void>,
): (() => void) => (
  new DevicePowerHistoryImporter(
    settings, powerFigures, createHomeyWebApiGet(), refreshDeviceSnapshot,
  ).attach()
);
