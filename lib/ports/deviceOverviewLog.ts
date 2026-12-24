import type {
  SettingsUiDeviceLogEntry,
  SettingsUiDeviceLogPayload,
} from '../../packages/contracts/src/settingsUi/devices';
import type { SettingsUiPlanDeviceSnapshot } from '../../packages/contracts/src/settingsUi/plan';

/**
 * The device log the planner writes overview transitions to and the settings
 * UI reads back. `DeviceOverviewLogRecorder` in `lib/diagnostics/` implements
 * it; a history failure cannot interrupt a decision or a device command.
 */
export type DeviceOverviewLog = {
  /** `signature` is the log's signature of the state `entry` records. */
  record(device: SettingsUiPlanDeviceSnapshot, entry: SettingsUiDeviceLogEntry, signature: string): void;
  /** Called after each overview capture, including captures with no new transition. */
  flush(): void;
  getUiPayload(): SettingsUiDeviceLogPayload;
};
