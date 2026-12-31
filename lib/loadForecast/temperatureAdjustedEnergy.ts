import {
  fitEnergySignature, predictDailyKwh, type EnergySignatureDay,
} from '../../packages/shared-domain/src/energySignature/energySignature';
import type { DailyTemperatures, DailyTemperatureSource } from '../ports/dailyTemperature';
import type {
  DeviceHourlyEnergyRead, DeviceHourlyEnergySource, LearnedHours, MeteredDayEnergy,
} from '../ports/deviceHourlyEnergy';

/** The power owner admits only days metered in every hour, and the weather owner only full days. */
const COMPLETE_DAY = { partialTemp: false, missingKwh: false, unreliablePower: false, backfilled: false };

/** What a device's fit says it uses on a local day, relative to its mean; `undefined` without a temperature. */
type DayScale = (dateKey: string) => number | undefined;

/** The day's temperature as it is expected now, and as it was measured. */
type DayScales = { expected: DayScale; observed: DayScale };

const mean = (values: readonly number[]): number => (
  values.reduce((total, value) => total + value, 0) / values.length
);

/**
 * The device's own energy signature over the days behind its means: what the
 * fit predicts for a day's expected temperature, relative to what it predicts
 * for the days the mean was taken over. Only a device that clearly uses more in
 * cold weather is adjusted: a month of an unrelated device's days nearly always
 * has some slope, so the fit's confidence interval must exclude none. Every
 * other device, one with too few days to fit, and a day without an expected
 * temperature keep their history as it is.
 */
function resolveDayScales(
  meteredDays: readonly MeteredDayEnergy[], temperatures: DailyTemperatures, nowMs: number,
): DayScales | undefined {
  const days = meteredDays.flatMap(({ dateKey, kWh }): EnergySignatureDay[] => {
    const tempMeanC = temperatures.observedMeanC(dateKey);
    return tempMeanC === undefined ? [] : [{ dateKey, kwhTotal: kWh, tempMeanC, quality: COMPLETE_DAY }];
  });
  const fit = fitEnergySignature(days, nowMs);
  if (fit?.slopeCiLow === undefined || fit.slopeCiLow <= 0) return undefined;
  const predictKWh = (tempMeanC: number, dateKey: string) => (
    Math.max(0, predictDailyKwh(fit, tempMeanC, dateKey) ?? 0)
  );
  const meanKWh = mean(days.map(({ tempMeanC, dateKey }) => predictKWh(tempMeanC, dateKey)));
  if (meanKWh <= 0) return undefined;
  const scaleBy = (temperatureOf: (dateKey: string) => number | undefined): DayScale => {
    const scales = new Map<string, number | undefined>();
    return (dateKey) => {
      if (scales.has(dateKey)) return scales.get(dateKey);
      const tempMeanC = temperatureOf(dateKey);
      const scale = tempMeanC === undefined ? undefined : predictKWh(tempMeanC, dateKey) / meanKWh;
      scales.set(dateKey, scale);
      return scale;
    };
  };
  return {
    expected: scaleBy((dateKey) => temperatures.expectedMeanC(dateKey)),
    observed: scaleBy((dateKey) => temperatures.observedMeanC(dateKey)),
  };
}

type Adjusted = { from: DeviceHourlyEnergyRead; read: DeviceHourlyEnergyRead };

/**
 * Each device's hourly history adjusted for outdoor temperature
 * (`notes/managed-load-forecast.md`), to a day as cold as the one the hour is
 * in: the mean of a local hour scaled to it, and its highest day taken after
 * moving every day to it. The one answer every forecast of managed draw reads:
 * the battery plan the mean, Smart tasks the highest.
 *
 * A device is fitted when its history changes, so once an hour, and keeps that
 * answer until the next change. While the home collects no outdoor temperature
 * the history is returned as it is.
 */
export class TemperatureAdjustedHourlyEnergy implements DeviceHourlyEnergySource {
  private readonly adjusted = new Map<string, Adjusted>();

  constructor(
    private readonly history: DeviceHourlyEnergySource,
    private readonly temperatures: DailyTemperatureSource,
  ) {}

  read(deviceId: string, nowMs: number): DeviceHourlyEnergyRead {
    const from = this.history.read(deviceId, nowMs);
    if (from.kind === 'insufficient_history' || from.kind === 'unavailable') return from;
    const known = this.adjusted.get(deviceId);
    if (known?.from === from) return known.read;
    const temperatures = this.temperatures.read();
    if (!temperatures) return from;
    const scales = resolveDayScales(from.meteredDays, temperatures, nowMs);
    const read = scales ? this.adjust(from, scales) : from;
    this.adjusted.set(deviceId, { from, read });
    return read;
  }

  dayStartAt(atMs: number): number {
    return this.history.dayStartAt(atMs);
  }

  dateKeyAt(atMs: number): string {
    return this.history.dateKeyAt(atMs);
  }

  private adjust(
    from: Extract<DeviceHourlyEnergyRead, LearnedHours>, { expected, observed }: DayScales,
  ): DeviceHourlyEnergyRead {
    const scaleAt = (atMs: number): number => expected(this.dateKeyAt(atMs)) ?? 1;
    const hourAt: LearnedHours['hourAt'] = (atMs) => {
      const hour = from.hourAt(atMs);
      return hour && { ...hour, meanKWh: hour.meanKWh * scaleAt(atMs) };
    };
    // Moves each day by the difference the fit gives between its own temperature
    // and the expected one, in this hour's share of the day. What set the day
    // apart otherwise stays, and the moved days' mean is the scaled mean above.
    const highestKWhAt: LearnedHours['highestKWhAt'] = (atMs) => {
      const expectedScale = expected(this.dateKeyAt(atMs));
      const hour = from.hourAt(atMs);
      if (!hour || expectedScale === undefined) return from.highestKWhAt(atMs);
      return Math.max(0, ...from.measuredHoursAt(atMs).map(({ dateKey, kWh }) => (
        kWh + hour.meanKWh * (expectedScale - (observed(dateKey) ?? expectedScale))
      )));
    };
    if (from.kind === 'learned_hours') return { ...from, hourAt, highestKWhAt };
    const { day } = from;
    return {
      ...from,
      hourAt,
      highestKWhAt,
      day: { ...day, expectedKWh: (dayStartMs) => day.expectedKWh(dayStartMs) * scaleAt(dayStartMs) },
    };
  }
}
