import {
  fitEnergySignature, predictDailyKwh, type EnergySignatureDay,
} from '../../packages/shared-domain/src/energySignature/energySignature';
import type { DailyTemperatures, DailyTemperatureSource } from '../ports/dailyTemperature';
import type {
  DeviceHourlyEnergyRead, DeviceHourlyEnergySource, LearnedHours, MeteredDayEnergy,
} from '../ports/deviceHourlyEnergy';

/** The power owner admits only days metered in every hour, and the weather owner only full days. */
const COMPLETE_DAY = { partialTemp: false, missingKwh: false, unreliablePower: false, backfilled: false };

/** How much more or less than its mean a device is expected to use on a local day; 1 is the mean. */
type DayScale = (dateKey: string) => number;

const UNADJUSTED: DayScale = () => 1;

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
 * temperature keep the mean.
 */
function resolveDayScale(
  meteredDays: readonly MeteredDayEnergy[], temperatures: DailyTemperatures, nowMs: number,
): DayScale {
  const days = meteredDays.flatMap(({ dateKey, kWh }): EnergySignatureDay[] => {
    const tempMeanC = temperatures.observedMeanC(dateKey);
    return tempMeanC === undefined ? [] : [{ dateKey, kwhTotal: kWh, tempMeanC, quality: COMPLETE_DAY }];
  });
  const fit = fitEnergySignature(days, nowMs);
  if (fit?.slopeCiLow === undefined || fit.slopeCiLow <= 0) return UNADJUSTED;
  const predictKWh = (tempMeanC: number, dateKey: string) => (
    Math.max(0, predictDailyKwh(fit, tempMeanC, dateKey) ?? 0)
  );
  const meanKWh = mean(days.map(({ tempMeanC, dateKey }) => predictKWh(tempMeanC, dateKey)));
  if (meanKWh <= 0) return UNADJUSTED;
  const scales = new Map<string, number>();
  return (dateKey) => {
    const known = scales.get(dateKey);
    if (known !== undefined) return known;
    const expectedC = temperatures.expectedMeanC(dateKey);
    const scale = expectedC === undefined ? 1 : predictKWh(expectedC, dateKey) / meanKWh;
    scales.set(dateKey, scale);
    return scale;
  };
}

type Adjusted = { from: DeviceHourlyEnergyRead; read: DeviceHourlyEnergyRead };

/**
 * Each device's hourly history adjusted for outdoor temperature
 * (`notes/managed-load-forecast.md`): the mean of a local hour, scaled by what
 * the device uses on a day as cold as the one the hour is in. The one answer
 * every forecast of managed draw reads, the battery plan's and Smart tasks'.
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
    const scale = resolveDayScale(from.meteredDays, temperatures, nowMs);
    const read = scale === UNADJUSTED ? from : this.adjust(from, scale);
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
    from: Extract<DeviceHourlyEnergyRead, LearnedHours>, scale: DayScale,
  ): DeviceHourlyEnergyRead {
    const scaleAt = (atMs: number): number => scale(this.dateKeyAt(atMs));
    const hourAt: LearnedHours['hourAt'] = (atMs) => {
      const hour = from.hourAt(atMs);
      return hour && { ...hour, meanKWh: hour.meanKWh * scaleAt(atMs) };
    };
    if (from.kind === 'learned_hours') return { ...from, hourAt };
    const { day } = from;
    return {
      ...from,
      hourAt,
      day: { ...day, expectedKWh: (dayStartMs) => day.expectedKWh(dayStartMs) * scaleAt(dayStartMs) },
    };
  }
}
