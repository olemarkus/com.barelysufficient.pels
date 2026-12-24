import type { InsightsConfiguration, InsightsGroup } from '../../lib/app/insightsConfiguration';

export const readingGroups = {
  modeDevices: ['mode_indicator', 'pels_simulation_mode', 'pels_devices_on', 'pels_devices_off'],
  power: ['pels_hourly_usage', 'pels_controlled_power', 'pels_uncontrolled_power'],
  limits: ['pels_headroom', 'pels_hourly_limit_kw', 'pels_limit_reason', 'pels_shortfall', 'pels_peak_demand_target'],
  dailyBudget: ['pels_daily_budget_remaining_kwh', 'pels_daily_budget_exceeded'],
  prices: ['pels_price_level', 'pels_price_now'],
  monthlyCapacity: ['pels_monthly_average', 'pels_tier_lower', 'pels_tier_upper',
    'pels_daily_peak_1', 'pels_daily_peak_2', 'pels_daily_peak_3'],
  monthPeak: ['pels_month_peak', 'pels_following_month_peak'],
  peakHours: ['pels_peak_hours'],
  solar: ['pels_export_price_now', 'pels_solar_surplus'],
} satisfies Record<InsightsGroup, string[]>;

export const groupTitles: Record<InsightsGroup, string> = {
  modeDevices: 'Mode and devices',
  power: 'Power',
  limits: 'Limits',
  dailyBudget: 'Daily budget',
  prices: 'Prices',
  monthlyCapacity: 'Monthly capacity',
  monthPeak: 'Month peak',
  peakHours: 'Peak hours',
  solar: 'Solar',
};

export const groupIds = Object.keys(readingGroups) as InsightsGroup[];
export const recommendedGroups = (configuration: InsightsConfiguration) => (
  groupIds.filter((id) => configuration.groups[id].state === 'selected')
);

export const selectedReadings = (selection: readonly InsightsGroup[]): string[] => (
  groupIds.filter((id) => selection.includes(id)).flatMap((id) => readingGroups[id])
);

export const SELECTION = 'insights_selection';
export const SUGGESTIONS = 'insights_seen_groups';

export function readSelection(input: unknown, offered: readonly InsightsGroup[]): InsightsGroup[] {
  if (!Array.isArray(input) || !input.includes('modeDevices')
    || input.some((id: unknown) => !offered.some((key) => key === id))) {
    throw new Error('Review your readings and try again.');
  }
  return offered.filter((id) => input.includes(id));
}

/** The device may predate new readings within an existing group. Only the
 * installed readings in groups the owner explicitly unchecks can go away. */
export function removedReadings(current: readonly string[], selected: readonly InsightsGroup[]): string[] {
  const remove = selectedReadings(groupIds.filter((id) => !selected.includes(id)));
  return current.filter((id) => remove.includes(id));
}
