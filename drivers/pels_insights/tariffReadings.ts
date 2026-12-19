import type { PelsHost } from '../../lib/app/pelsHost';
import { nextCapacityMonthStartMs } from '../../lib/power/capacityQuarterTracking';
import { resolveHeldPowerLimits } from '../../lib/power/heldCapacityLimit';
import { NORWAY_BILLING_ZONE } from '../../lib/power/norwayMonthlyCapacityHistory';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { HomeOperatingMode } from '../../packages/contracts/src/homeOperatingMode';
import type { NorwayMonthlyCapacityRead } from '../../packages/contracts/src/norwayMonthlyCapacity';
import { readingGroups } from './readings';

type Reading = number | boolean | null;
type Snapshot = { values: Record<string, Reading>; nextChangeMs: number };
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const RETRY_MS = 30_000;
const tariffIds = [...readingGroups.monthlyCapacity, ...readingGroups.monthPeak, ...readingGroups.peakHours];

function monthlyCapacity(read?: NorwayMonthlyCapacityRead) {
  // Keep the owner's ranking, including the current hour's running minimum.
  if (read?.state !== 'ready' || !read.peaks.length) {
    return Object.fromEntries(readingGroups.monthlyCapacity.map((id) => [id, null]));
  }
  return {
    pels_monthly_average: read.average.state === 'recorded' ? read.average.kw : null,
    pels_tier_lower: read.tier.lowerKw,
    pels_tier_upper: read.tier.upperKw,
    pels_daily_peak_1: read.peaks[0]?.kw ?? null,
    pels_daily_peak_2: read.peaks[1]?.kw ?? null,
    pels_daily_peak_3: read.peaks[2]?.kw ?? null,
  };
}

/** The device serializes refresh with status writes and Repair. Timers and
 * meter events only ask for another read through that same queue. */
export class TariffReadings {
  private timer?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;
  private destroyed = false;

  constructor(
    private readonly host: PelsHost,
    private readonly has: (id: string) => boolean,
    private readonly write: (id: string, value: Reading) => Promise<void>,
    private readonly enqueue: () => void,
    private readonly mode: () => HomeOperatingMode | undefined,
  ) {}

  async refresh(): Promise<void> {
    if (this.destroyed) return;
    clearTimeout(this.timer);
    if (!tariffIds.some(this.has)) {
      this.watchMeter(false);
      return;
    }

    let snapshot: Snapshot;
    try {
      snapshot = this.snapshot(Date.now());
    } catch (error) {
      this.arm(Date.now() + RETRY_MS);
      throw error;
    }
    this.arm(snapshot.nextChangeMs);
    // A rejected SDK write must not prevent the remaining readings updating.
    const failures: unknown[] = [];
    for (const [id, value] of Object.entries(snapshot.values)) {
      if (this.destroyed || !this.has(id)) continue;
      try {
        await this.write(id, value);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length && !this.destroyed) {
      clearTimeout(this.timer);
      this.arm(Math.min(snapshot.nextChangeMs, Date.now() + RETRY_MS));
      throw failures[0];
    }
  }

  private snapshot(now: number): Snapshot {
    const mode = this.mode();
    if (!mode || (mode === 'metered' && !this.host.capacitySettingsStore.hasAcceptedScalars())) {
      // No owner answer yet. Do not turn a startup gap into a month reset.
      return { values: {}, nextChangeMs: now + RETRY_MS };
    }
    return this.read(mode === 'metered' ? this.host.getCapacityScalars() : undefined, now);
  }

  private read(scalars: CapacityScalarSettings | undefined, now: number) {
    const quarter = this.quarterSettings(scalars);
    this.watchMeter(Boolean(quarter));
    const calendar = scalars && readingGroups.peakHours.some(this.has)
      ? this.host.capacitySettingsStore.readPeakHours(scalars, now) : undefined;
    const month = scalars && readingGroups.monthlyCapacity.some(this.has)
      ? this.host.readNorwayMonthlyCapacity() : undefined;
    return {
      nextChangeMs: Math.min(
        calendar?.nextChangeMs ?? Infinity,
        month && month.state !== 'hidden' ? nextCapacityMonthStartMs(now, NORWAY_BILLING_ZONE) : Infinity,
        quarter ? nextCapacityMonthStartMs(now, this.host.getTimeZone()) : Infinity,
      ),
      values: {
        ...monthlyCapacity(month),
        ...this.monthPeak(quarter, now),
        pels_peak_hours: calendar?.active ?? null,
      },
    };
  }

  private quarterSettings(scalars?: CapacityScalarSettings) {
    return scalars?.capacityEnabled && scalars.periodMinutes === 15 && readingGroups.monthPeak.some(this.has)
      ? scalars : undefined;
  }

  private monthPeak(scalars: CapacityScalarSettings | undefined, now: number) {
    if (!scalars) return { pels_month_peak: null, pels_following_month_peak: null };
    // A selected peak-hours tariff always has an hourly period. Only the
    // quarter-hour owner can raise the held limit to the month's peak.
    const peak = this.host.getCurrentMonthCapacityPeak(now);
    return {
      pels_month_peak: peak.state === 'recorded' ? peak.peakKw : null,
      pels_following_month_peak: scalars.followMonthPeak
        ? resolveHeldPowerLimits(scalars, peak).hardCapSource === 'month_peak' : null,
    };
  }

  private watchMeter(enabled: boolean): void {
    if (enabled) this.unsubscribe ??= this.host.subscribeMeterMonthlyPeak(this.enqueue);
    else {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    }
  }

  private arm(atMs: number): void {
    if (atMs === Infinity) return;
    // A full month exceeds Node's timeout range. The early wake re-reads
    // the same owners and arms the remaining time.
    this.timer = setTimeout(this.enqueue, Math.min(MAX_TIMEOUT_MS, Math.max(100, atMs - Date.now())));
  }

  destroy(): void {
    this.destroyed = true;
    clearTimeout(this.timer);
    this.watchMeter(false);
  }
}
