import type { DailyBudgetDayPayload, DailyBudgetUiPayload } from '../../lib/dailyBudget/dailyBudgetTypes';

const HOUR_MS = 60 * 60 * 1000;

// A daily-budget snapshot with the budget off that still publishes the learned
// house-load forecast, as a home with a complete hourly profile does.
export const buildHouseLoadForecastSnapshot = (
  dayStartMs: number, houseLoadKWhPerHour: number,
): DailyBudgetUiPayload => {
  const dayStartUtc = new Date(dayStartMs).toISOString();
  const dateKey = dayStartUtc.slice(0, 10);
  const hours = Array.from({ length: 24 }, (_, index) => index);
  const zeros = hours.map(() => 0);
  const day: DailyBudgetDayPayload = {
    dateKey,
    timeZone: 'UTC',
    nowUtc: dayStartUtc,
    dayStartUtc,
    currentBucketIndex: 0,
    budget: { enabled: false, dailyBudgetKWh: 0, priceShapingEnabled: false },
    state: {
      usedNowKWh: 0,
      allowedNowKWh: 0,
      remainingKWh: 0,
      deviationKWh: 0,
      exceeded: false,
      frozen: false,
      confidence: 1,
      priceShapingActive: false,
    },
    buckets: {
      startUtc: hours.map((index) => new Date(dayStartMs + index * HOUR_MS).toISOString()),
      startLocalLabels: hours.map((index) => String(index).padStart(2, '0')),
      plannedWeight: hours.map(() => 1),
      plannedKWh: zeros.slice(),
      plannedUncontrolledKWh: zeros.slice(),
      plannedControlledKWh: zeros.slice(),
      plannedGrossUncontrolledKWh: hours.map(() => houseLoadKWhPerHour),
      actualKWh: zeros.slice(),
      actualControlledKWh: zeros.slice(),
      actualUncontrolledKWh: zeros.slice(),
      allowedCumKWh: zeros.slice(),
      price: hours.map(() => 30),
    },
  };
  return { todayKey: dateKey, days: { [dateKey]: day } };
};
