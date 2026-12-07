import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { HomeBatteryControlCapability } from '../../packages/contracts/src/types';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { getZonedParts } from '../../packages/shared-domain/src/utils/dateUtils';
import { resolveBatterySolarScope, type BatterySolarScopeSource } from './batterySolarScope';
import { countedBatteries } from './batteryCopies';

const SMOOTHING_MS = 30 * 60 * 1000;
const MAX_SAMPLE_WEIGHT_MS = 5 * 60 * 1000;
const HOUR_MS = 3_600_000;
const MIN_HOURLY_COVERAGE_MS = 45 * 60 * 1000;
const HOURLY_ERROR_WEIGHT = 0.25;

/** A resolved whole-home power balance, all terms from accepted observations. */
export type BatteryDemandSample = {
  atMs: number;
  netImportKW: number;
  solarKW: number;
  batteryPowerKW: number;
  managedPowerKW: number;
};

type BackgroundObservation = { atMs: number; powerKW: number };
export type BatteryBackgroundForecast = { meanKWh: number; positiveErrorKWh: number };

type ObservedHour = {
  startsAtMs: number;
  localHour: number;
  forecastKWh: number | undefined;
  lastPowerKW: number;
  coveredMs: number;
  weightedPowerKWMs: number;
};

const smoothHourlyError = (previous: number | undefined, error: number): number => (
  previous === undefined ? error : previous + HOURLY_ERROR_WEIGHT * (error - previous)
);

/**
 * Battery-neutral background demand. Storage is removed from the measured power
 * balance before learning, so charging cannot teach itself a future load and
 * supplying cannot hide household demand. Known managed draw is forecast by the
 * commitment owner separately; unmetered loads remain in this background.
 *
 * Only the batteries whose power counts are summed (`countedBatteries`: a
 * Bluetooth or cloud copy is left out while a local device reports the same
 * flow). A battery without a reading this sample
 * counts as idle rather than discarding the sample: learning only sharpens the
 * estimate and never leaves the plan without one.
 *
 * The prototype learns a bounded local-hour profile while running. Unobserved
 * hours use the recently measured background, rather than fabricated zeroes.
 * Completed meter hours also teach the positive error against that hour's
 * starting forecast. No observation means no forecast.
 */
export class BatteryDemandForecaster {
  private latest: BackgroundObservation | undefined;
  private readonly hours = new Map<number, BackgroundObservation>();
  private observedHour: ObservedHour | undefined;
  private readonly errorsByHour = new Map<number, number>();
  private latestErrorKWh: number | undefined;

  constructor(
    private readonly getDevices: () => readonly DeviceSurfaces[],
    private readonly getTimeZone: () => string,
    private readonly solarScope: BatterySolarScopeSource,
    private readonly isPlanningEnabled: () => boolean,
    /** The battery owner's control capability for a device (`BatteryControlOwner.readControlCapability`). */
    private readonly readControlCapability: (deviceId: string) => HomeBatteryControlCapability | 'not_battery',
  ) {}

  /** Main meter tap. A missing solar read skips learning, retaining accepted history. */
  recordNetSample(netPowerW: number, generationW: number | undefined, atMs: number): void {
    if (!this.isPlanningEnabled()) return;
    const devices = this.getDevices();
    const batteries = countedBatteries(
      devices.filter((device) => device.deviceClass === 'battery'), this.readControlCapability,
    );
    if (batteries.length === 0) return;
    const solarScope = resolveBatterySolarScope(this.solarScope);
    if (solarScope === 'shared' || (solarScope === 'main' && generationW === undefined)) return;
    let batteryPowerKW = 0;
    for (const battery of batteries) {
      if (!battery.available || battery.batteryPower === undefined) continue;
      batteryPowerKW += battery.batteryPower.signedW / 1000;
    }
    const managedPowerKW = devices.reduce((total, device) => (
      device.managed && !device.isBatteryOrSolar && hasObservedMeasuredPower(device)
        ? total + device.measuredPowerKw : total
    ), 0);
    this.observe({
      atMs, netImportKW: netPowerW / 1000, solarKW: solarScope === 'none' ? 0 : (generationW ?? 0) / 1000,
      batteryPowerKW, managedPowerKW,
    });
  }

  observe(sample: BatteryDemandSample): void {
    if (this.latest !== undefined && sample.atMs <= this.latest.atMs) return;
    const powerKW = Math.max(0, sample.netImportKW + sample.solarKW - sample.batteryPowerKW - sample.managedPowerKW);
    const timeZone = this.getTimeZone();
    this.observeHour(sample.atMs, powerKW, timeZone);
    const previous = this.latest;
    const elapsedMs = previous === undefined
      ? SMOOTHING_MS : Math.min(MAX_SAMPLE_WEIGHT_MS, sample.atMs - previous.atMs);
    const weight = previous === undefined ? 1 : 1 - Math.exp(-elapsedMs / SMOOTHING_MS);
    const recentKW = previous === undefined ? powerKW : previous.powerKW + weight * (powerKW - previous.powerKW);
    this.latest = { atMs: sample.atMs, powerKW: recentKW };
    const hour = getZonedParts(new Date(sample.atMs), timeZone).hour;
    const observed = this.hours.get(hour);
    this.hours.set(hour, {
      atMs: sample.atMs,
      powerKW: observed === undefined ? powerKW : observed.powerKW + weight * (powerKW - observed.powerKW),
    });
  }

  /** Gross background kWh and its learned upward forecast error for a full hour. */
  forecast(hourStartMs: number): BatteryBackgroundForecast | undefined {
    const hour = getZonedParts(new Date(hourStartMs), this.getTimeZone()).hour;
    const meanKWh = this.hours.get(hour)?.powerKW ?? this.latest?.powerKW;
    if (meanKWh === undefined) return undefined;
    return { meanKWh, positiveErrorKWh: this.errorsByHour.get(hour) ?? this.latestErrorKWh ?? 0 };
  }

  private observeHour(atMs: number, powerKW: number, timeZone: string): void {
    // The horizon reads full UTC buckets even when the local hours used for
    // the profile are offset from UTC.
    const startsAtMs = Math.floor(atMs / HOUR_MS) * HOUR_MS;
    const observed = this.observedHour;
    const previous = this.latest;
    if (observed !== undefined && previous !== undefined) {
      const coveredMs = Math.min(atMs, observed.startsAtMs + HOUR_MS, previous.atMs + MAX_SAMPLE_WEIGHT_MS)
        - previous.atMs;
      const updated = {
        ...observed,
        coveredMs: observed.coveredMs + coveredMs,
        weightedPowerKWMs: observed.weightedPowerKWMs + observed.lastPowerKW * coveredMs,
        lastPowerKW: powerKW,
      };
      if (startsAtMs === observed.startsAtMs) {
        this.observedHour = updated;
        return;
      }
      this.finishHour(updated);
    }
    const localHour = getZonedParts(new Date(startsAtMs), timeZone).hour;
    const recentForecast = previous !== undefined && atMs - previous.atMs <= MAX_SAMPLE_WEIGHT_MS
      ? previous.powerKW : undefined;
    this.observedHour = {
      startsAtMs, localHour, forecastKWh: this.hours.get(localHour)?.powerKW ?? recentForecast,
      lastPowerKW: powerKW, coveredMs: 0, weightedPowerKWMs: 0,
    };
  }

  private finishHour(observed: ObservedHour): void {
    const { coveredMs, forecastKWh, localHour, weightedPowerKWMs } = observed;
    if (coveredMs < MIN_HOURLY_COVERAGE_MS || forecastKWh === undefined) return;
    const error = Math.max(0, weightedPowerKWMs / coveredMs - forecastKWh);
    this.errorsByHour.set(localHour, smoothHourlyError(this.errorsByHour.get(localHour), error));
    this.latestErrorKWh = smoothHourlyError(this.latestErrorKWh, error);
  }
}
