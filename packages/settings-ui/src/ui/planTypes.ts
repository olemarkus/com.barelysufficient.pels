import type {
  SettingsUiMeasuredPlanMetaSnapshot,
  SettingsUiPlanDeviceSnapshot,
  SettingsUiPlanMetaSnapshot,
  SettingsUiPlanSnapshot,
} from '../../../contracts/src/settingsUi/plan.ts';

export type PlanMetaSnapshot = Exclude<SettingsUiPlanMetaSnapshot, { operatingMode: 'price_only' }>;
/** The meta of a measured cycle: the only one the Overview hero draws figures from. */
export type MeasuredPlanMetaSnapshot = SettingsUiMeasuredPlanMetaSnapshot;

export type PlanDeviceSnapshot = SettingsUiPlanDeviceSnapshot;

export type PlanSnapshot = Omit<SettingsUiPlanSnapshot, 'devices'> & {
  devices?: PlanDeviceSnapshot[];
};

