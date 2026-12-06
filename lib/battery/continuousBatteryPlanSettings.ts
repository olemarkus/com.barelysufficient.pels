import type {
  ContinuousBatteryPlanConfig, ContinuousBatteryPlanConfigs,
} from '../../packages/contracts/src/continuousBatteryPlan';
import {
  CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, parseContinuousBatteryPlanConfigs,
} from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import type { SettingsPort } from '../ports/homeyRuntime';
import { readSettingsKeyList } from '../utils/settingsKeyList';

/** Only this settings boundary distinguishes never written from an unavailable read. */
export function readContinuousBatteryPlanConfigs(settings: SettingsPort): ContinuousBatteryPlanConfigs | null {
  const keys = readSettingsKeyList(settings);
  if (keys.status !== 'resolved') return null;
  if (!keys.keys.includes(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY)) return {};
  try {
    return parseContinuousBatteryPlanConfigs(settings.get(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY));
  } catch { return null; }
}

/** Only the current home's selected battery authority may start or renew a command. */
export function mayControlScheduledBattery(settings: SettingsPort, mode: 'price_only' | 'metered' | undefined,
  id: string, meteredEnabled: (deviceId: string) => boolean): boolean {
  if (mode === 'price_only') return readContinuousBatteryPlanConfigs(settings)?.[id]?.priceOnly !== undefined;
  return mode === 'metered' && meteredEnabled(id);
}

export function batteryScheduleAuthority(config: ContinuousBatteryPlanConfig): string {
  return JSON.stringify([config.priceUnit, config.usableCapacityKWh, config.minimumReservePercent,
    config.roundTripEfficiency, config.wearCostPerKWh, config.priceOnly]);
}
