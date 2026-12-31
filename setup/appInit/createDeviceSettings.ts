import { DeviceControlSettings } from '../../lib/device/deviceControlSettings';
import { createDeferredDeviceJournal } from '../../lib/diagnostics/deviceEventStore';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { UserdataDatabase } from '../../lib/store/userdataDatabase';
import type { TimerRegistry } from '../../lib/utils/timerRegistry';

export const createDeviceSettings = (
  settings: Pick<SettingsPort, 'get' | 'getKeys' | 'set'>,
  getDatabase: () => UserdataDatabase,
  timers: TimerRegistry,
  isMissing: (deviceId: string) => boolean,
): DeviceControlSettings => (
  new DeviceControlSettings(settings, createDeferredDeviceJournal(getDatabase), timers, isMissing)
);
