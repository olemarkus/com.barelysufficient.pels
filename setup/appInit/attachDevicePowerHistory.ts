import type { FlowBackedDeviceState } from '../../lib/device/flowBackedDeviceState';
import { DevicePowerHistoryImporter, type PowerHistorySettings } from '../../lib/device/devicePowerHistoryImporter';
import { createHomeyWebApiGet } from '../homeyWebApi';

export const attachDevicePowerHistory = (
  settings: PowerHistorySettings,
  flowBacked: FlowBackedDeviceState,
  refreshDeviceSnapshot: () => Promise<void>,
): (() => void) => (
  new DevicePowerHistoryImporter(
    settings, flowBacked, createHomeyWebApiGet(), refreshDeviceSnapshot,
  ).attach()
);
