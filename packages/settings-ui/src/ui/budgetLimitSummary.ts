import type { DailyBudgetPowerLimitCeiling } from '../../../contracts/src/dailyBudgetTypes.ts';
import type { PowerLimitCeiling } from '../../../contracts/src/capacitySettings.ts';
import {
  getDateKeyInTimeZone, getDateKeyStartMs, shiftDateKey,
} from '../../../shared-domain/src/utils/dateUtils.ts';
import type { BudgetRedesignDayView } from './budgetRedesignChartData.ts';
import { MAX_DAILY_BUDGET_KWH } from '../../../shared-domain/src/settings/dailyBudgetSettings.ts';
import { formatRecommendedMaxHint } from './dailyBudgetWarningStrings.ts';
import { TARIFF_SAFE_PACE_COPY } from './capacityTariffCopy.ts';
import { composeSafePaceSummaryCopy } from './monthPeakHoldCopy.ts';
import { formatKWh } from './dailyBudgetFormat.ts';

const DAY_OFFSETS: Record<BudgetRedesignDayView, number> = { today: 0, tomorrow: 1, yesterday: -1 };

/** Count actual hours between local midnights, even before a budget plan exists. */
export const resolveBudgetDayHours = (view: BudgetRedesignDayView, nowMs: number, timeZone: string): number | null => {
  try {
    const today = getDateKeyInTimeZone(new Date(nowMs), timeZone);
    const dateKey = shiftDateKey(today, DAY_OFFSETS[view]);
    const start = getDateKeyStartMs(dateKey, timeZone);
    const end = getDateKeyStartMs(shiftDateKey(dateKey, 1), timeZone);
    const hours = (end - start) / 3_600_000;
    return Number.isFinite(hours) && hours > 0 ? hours : null;
  } catch {
    return null;
  }
};

const scheduledHint = (ceiling: DailyBudgetPowerLimitCeiling | null): string | null => {
  const max = ceiling?.maxFittingDailyBudgetKWh ?? 0;
  return max > 0 && max < MAX_DAILY_BUDGET_KWH
    ? ` Recommended up to ${formatKWh(max, 1)} based on the power limits for this day.`
    : null;
};

export const recommendedDailyMaxHint = (
  planningCeiling: PowerLimitCeiling | null,
  scheduledCeiling: DailyBudgetPowerLimitCeiling | null | undefined,
  dayHours: number | null,
): string | null => {
  if (scheduledCeiling !== undefined) return scheduledHint(scheduledCeiling);
  if (!planningCeiling || planningCeiling.kw <= 0 || dayHours === null) return null;
  const max = planningCeiling.kw * dayHours;
  return max < MAX_DAILY_BUDGET_KWH
    ? formatRecommendedMaxHint(planningCeiling.limit, formatKWh(max, 1), dayHours) : null;
};

export const budgetTargetCopy = (tariffActive: boolean) => {
  const copy = tariffActive ? TARIFF_SAFE_PACE_COPY : composeSafePaceSummaryCopy(null);
  return {
    label: tariffActive ? 'Peak demand target now' : 'Peak demand target',
    thresholdLabel: copy.label,
    thresholdNote: copy.note,
  };
};
