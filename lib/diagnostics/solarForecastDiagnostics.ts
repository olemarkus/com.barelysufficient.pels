import type { SupportReportSection } from '../../packages/contracts/src/supportReport';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import {
  classifyHourNetEvidence, PV_HOUR_MIN_COVERAGE, type PvGenerationHistory,
} from '../../packages/shared-domain/src/solar/pvGenerationHistory';
import {
  getDateKeyInTimeZone, getDateKeyStartMs, getZonedParts, isCalendarDateKey, shiftDateKey,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { parseSolarForecastDay, type SolarForecastDayRead } from '../solar/homeyEnergySolarForecast';
import type { PvForecastHour } from '../solar/pvForecastService';
import { createJsonRowAccess, type JsonRowAccess } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';
import { normalizeError } from '../utils/errorUtils';
import { getLogger } from '../logging/logger';

const HOUR_MS = 3_600_000;
const EVENING_START_HOUR = 20;
const RETAINED_DAYS = 7;
const logger = getLogger('diagnostics/solar-forecast');
export const SOLAR_FORECAST_DIAGNOSTICS_INTERVAL_MS = 30 * 60_000;
export const SOLAR_FORECAST_DIAGNOSTICS_TITLE = 'Solar forecast accuracy';

type Snapshot = { capturedAtMs: number; hours: Record<string, number> };
type ForecastDay = {
  startMs: number;
  endMs: number;
  learned?: Snapshot;
  homeyEnergy?: Snapshot;
};

type SolarForecastDiagnosticsInputs = {
  enabled(): boolean;
  canReadHomey(): boolean;
  hasGenerationHistory(): boolean;
  now(): number;
  timeZone(): string;
  readLearned(hours: readonly number[]): PvForecastHour[];
  fetchHomey(dateKey: string): Promise<SolarForecastDayRead>;
  readGeneration(): PvGenerationHistory;
};

const isSnapshot = (value: unknown, startMs: number, endMs: number): value is Snapshot => {
  if (!isUnknownRecord(value) || !isFiniteNumber(value.capturedAtMs) || value.capturedAtMs >= startMs
    || !isUnknownRecord(value.hours)) return false;
  const entries = Object.entries(value.hours);
  return entries.length > 0 && entries.every(([key, kwh]) => {
    const hour = Number(key);
    return String(hour) === key && hour % HOUR_MS === 0 && hour >= startMs && hour + HOUR_MS <= endMs
      && isFiniteNumber(kwh) && kwh >= 0;
  });
};

const acceptDay = (value: unknown, key: string): ForecastDay | undefined => {
  if (!isCalendarDateKey(key) || !isUnknownRecord(value)) return undefined;
  const { startMs, endMs, learned, homeyEnergy } = value;
  if (!isFiniteNumber(startMs) || !isFiniteNumber(endMs) || endMs <= startMs || endMs - startMs > 26 * HOUR_MS
    || (learned !== undefined && !isSnapshot(learned, startMs, endMs))
    || (homeyEnergy !== undefined && !isSnapshot(homeyEnergy, startMs, endMs))) return undefined;
  return { startMs, endMs, learned, homeyEnergy };
};

const dayHours = ({ startMs, endMs }: ForecastDay): number[] => {
  const firstHour = Math.ceil(startMs / HOUR_MS) * HOUR_MS;
  const hourCount = Math.floor((endMs - firstHour) / HOUR_MS);
  return Array.from({ length: hourCount }, (_, index) => firstHour + index * HOUR_MS);
};

const snapshot = (capturedAtMs: number, hours: readonly number[], kwhAt: (hour: number) => number | undefined) => {
  const points = hours.flatMap((hour) => {
    const kwh = kwhAt(hour);
    return isFiniteNumber(kwh) && kwh >= 0 ? [[String(hour), kwh] as const] : [];
  });
  return points.length > 0 ? { capturedAtMs, hours: Object.fromEntries(points) } : undefined;
};

const reportDay = (date: string, day: ForecastDay, generation: PvGenerationHistory) => {
  const openHour = Math.floor((generation.lastSampleMs ?? -Infinity) / HOUR_MS) * HOUR_MS;
  const hours = dayHours(day).map((hourStartMs) => {
    const key = String(hourStartMs);
    const bucket = generation.hourly[key];
    const accepted = bucket && hourStartMs !== openHour && !generation.taintedHourStarts?.[key]
      && bucket.coveredMs >= PV_HOUR_MIN_COVERAGE * HOUR_MS;
    return {
      hourStartMs,
      actualKwh: accepted ? bucket.kwh : null,
      actualCoverageMs: bucket?.coveredMs ?? 0,
      netEvidence: accepted ? classifyHourNetEvidence(bucket) : null,
      learnedKwh: day.learned?.hours[key] ?? null,
      homeyEnergyKwh: day.homeyEnergy?.hours[key] ?? null,
    };
  });
  const score = (field: 'learnedKwh' | 'homeyEnergyKwh', captured: Snapshot | undefined) => {
    if (!captured) return null;
    const matched = hours.flatMap((hour) => (
      hour.actualKwh === null || hour[field] === null ? [] : [{ actual: hour.actualKwh, forecast: hour[field] }]
    ));
    const actualKwh = matched.reduce((sum, hour) => sum + hour.actual, 0);
    const forecastKwh = matched.reduce((sum, hour) => sum + hour.forecast, 0);
    return {
      capturedAtMs: captured.capturedAtMs,
      matchedHours: matched.length,
      matchedActualKwh: matched.length ? actualKwh : null,
      matchedForecastKwh: matched.length ? forecastKwh : null,
      matchedMeanAbsoluteErrorKwh: matched.length
        ? matched.reduce((sum, hour) => sum + Math.abs(hour.forecast - hour.actual), 0) / matched.length : null,
      dayErrorKwh: matched.length === hours.length && hours.length * HOUR_MS === day.endMs - day.startMs
        ? forecastKwh - actualKwh : null,
    };
  };
  return {
    date,
    startMs: day.startMs,
    endMs: day.endMs,
    learned: score('learnedKwh', day.learned),
    homeyEnergy: score('homeyEnergyKwh', day.homeyEnergy),
    hours,
  };
};

export class SolarForecastDiagnostics {
  private table?: JsonRowAccess<ForecastDay>;
  private lastPrunedDate?: string;
  private running = false;
  private stopped = false;

  constructor(private readonly db: UserdataDatabase, private readonly inputs: SolarForecastDiagnosticsInputs) {}

  private get rows(): JsonRowAccess<ForecastDay> {
    this.table ??= createJsonRowAccess(this.db, 'solar_forecast_diagnostics', ['date', 'row_json'], acceptDay);
    return this.table;
  }

  async captureEvening(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.capture();
    } catch (error) {
      logger.warn({ event: 'solar_forecast_diagnostics_capture_failed', err: normalizeError(error) });
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.stopped = true;
  }

  private async capture(): Promise<void> {
    const at = this.inputs.now();
    const timeZone = this.inputs.timeZone();
    const now = new Date(at);
    const today = getDateKeyInTimeZone(now, timeZone);
    this.pruneExpired(today);
    if (!this.inputs.enabled() || getZonedParts(now, timeZone).hour < EVENING_START_HOUR
      || (!this.inputs.canReadHomey() && !this.inputs.hasGenerationHistory())) return;
    const date = shiftDateKey(today, 1);
    const day = this.readTargetDay(date, timeZone);
    const hours = dayHours(day);
    const learned = day.learned ?? this.captureLearned(at, hours);
    if (learned && learned !== day.learned) this.save(date, { ...day, learned });
    if (day.homeyEnergy || !this.inputs.canReadHomey()) return;
    await this.captureHomey(date, { ...day, learned }, timeZone, at, hours);
  }

  private readTargetDay(date: string, timeZone: string): ForecastDay {
    const startMs = getDateKeyStartMs(date, timeZone);
    const endMs = getDateKeyStartMs(shiftDateKey(date, 1), timeZone);
    const retained = this.rows.readRetained(date);
    if (retained.kind === 'present' && retained.value.startMs === startMs && retained.value.endMs === endMs) {
      return retained.value;
    }
    return { startMs, endMs };
  }

  private async captureHomey(
    date: string, day: ForecastDay, timeZone: string, requestedAtMs: number, hours: number[],
  ): Promise<void> {
    const read = await this.inputs.fetchHomey(date);
    const capturedAtMs = this.inputs.now();
    if (read.kind !== 'resolved' || this.stopped || capturedAtMs < requestedAtMs || capturedAtMs >= day.startMs
      || this.inputs.timeZone() !== timeZone || !this.inputs.enabled() || !this.inputs.canReadHomey()) return;
    const { kwhByHourStart } = parseSolarForecastDay(read.body);
    const homeyEnergy = snapshot(capturedAtMs, hours, (hour) => kwhByHourStart[String(hour)]);
    if (homeyEnergy) this.save(date, { ...day, homeyEnergy });
  }

  private captureLearned(at: number, hours: number[]): Snapshot | undefined {
    const learned = new Map(this.inputs.readLearned(hours).map((hour) => [hour.hourStartMs, hour.generationKwh]));
    return snapshot(at, hours, (hour) => learned.get(hour));
  }

  private save(date: string, day: ForecastDay): void {
    this.db.transaction(() => {
      this.rows.upsert(date, day);
      const keys = [...this.rows.read().keys()];
      for (const key of keys.slice(0, Math.max(0, keys.length - RETAINED_DAYS))) this.rows.remove(key);
    });
  }

  private pruneExpired(today: string): void {
    if (today === this.lastPrunedDate) return;
    const cutoff = shiftDateKey(today, 1 - RETAINED_DAYS);
    this.db.transaction(() => {
      for (const key of this.rows.read().keys()) {
        if (key < cutoff) this.rows.remove(key);
      }
    });
    this.lastPrunedDate = today;
  }

  readDaily(fromMs: number, capturedAtMs: number): SupportReportSection | undefined {
    if (this.stopped || !this.inputs.enabled()) return undefined;
    const days = [...this.rows.readAllRetained()].flatMap(([date, row]) => (
      row.kind === 'present' && row.value.endMs > fromMs && row.value.endMs <= capturedAtMs
        ? [{ date, day: row.value }] : []
    ));
    if (days.length === 0) return undefined;
    const generation = this.inputs.readGeneration();
    return {
      title: SOLAR_FORECAST_DIAGNOSTICS_TITLE,
      values: { days: days.map(({ date, day }) => reportDay(date, day, generation)) },
    };
  }
}
