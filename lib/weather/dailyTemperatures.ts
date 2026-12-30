import type { WeatherHistoryState } from '../../packages/contracts/src/weatherAdvisorTypes';
import type { DailyTemperatures } from '../ports/dailyTemperature';
import { resolveMetDay, resolvePersistenceMeanTempC } from './energySignatureService';

const HOURS_PER_DAY = 24;

/**
 * Today's or a coming day's mean, °C. A day the forecast covers in full is its
 * mean. A forecast fetched during the day covers only the hours left, so
 * today's samples stand for the hours before it. Without a forecast it is the
 * mean of the last week, as for the budget suggestion.
 */
const resolveExpectedMeanC = (state: WeatherHistoryState, dateKey: string): number | undefined => {
  const met = resolveMetDay(state.metForecast, dateKey);
  if (!met) return resolvePersistenceMeanTempC(state);
  const sampled = state.accumulators?.[dateKey];
  if (met.fullDayCoverage || !sampled) return met.meanTempC;
  const forecastShare = Math.min(1, met.hourCount / HOURS_PER_DAY);
  return met.meanTempC * forecastShare + (sampled.sumC / sampled.count) * (1 - forecastShare);
};

/** The daily means a forecast of household draw reads from the collected history. */
export const resolveDailyTemperatures = (state: WeatherHistoryState): DailyTemperatures => {
  const observed = new Map(state.records.flatMap((record) => (
    record.quality.partialTemp ? [] : [[record.dateKey, record.tempMeanC] as const]
  )));
  return {
    observedMeanC: (dateKey) => observed.get(dateKey),
    expectedMeanC: (dateKey) => resolveExpectedMeanC(state, dateKey),
  };
};
