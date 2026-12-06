import type { SettingsPort } from '../ports/homeyRuntime';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { readSettingsKeyList } from '../utils/settingsKeyList';

const HOUR_MS = 3_600_000;
const key = (id: string) => `battery_price_purchase.${id}`;
type Purchase = { cycle: string; spentWh: number; watts: number; until: number };
const nonNegative = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Gross AC input committed to this sale window, including unanswered purchases. */
export class BatteryPurchaseBudget {
  constructor(private readonly settings: SettingsPort) {}

  private read(id: string): Purchase | undefined | null {
    try {
      const keys = readSettingsKeyList(this.settings);
      if (keys.status !== 'resolved') return null;
      if (!keys.keys.includes(key(id))) return undefined;
      const value = this.settings.get(key(id));
      if (!isUnknownRecord(value) || typeof value.cycle !== 'string' || !nonNegative(value.spentWh)
        || !nonNegative(value.watts) || !nonNegative(value.until)) return null;
      return { cycle: value.cycle, spentWh: value.spentWh, watts: value.watts, until: value.until };
    } catch { return null; }
  }

  availableWh(id: string, cycle: string, limitWh: number, watts: number, now: number): number {
    const prior = this.read(id);
    if (prior === null) return 0;
    if (!prior || prior.cycle !== cycle) return limitWh;
    const overlap = Math.min(watts, prior.watts) * Math.max(0, prior.until - now) / HOUR_MS;
    return Math.max(0, limitWh - prior.spentWh) + overlap;
  }

  reserve(id: string, cycle: string, limitWh: number, watts: number, until: number, now: number): boolean {
    const read = this.read(id);
    if (read === null || until <= now) return false;
    const prior = read?.cycle === cycle ? read : undefined;
    const overlapMs = Math.max(0, Math.min(until, prior?.until ?? 0) - now);
    const coveredWh = Math.min(watts, prior?.watts ?? 0) * overlapMs / HOUR_MS;
    const spentWh = (prior?.spentWh ?? 0) + watts * (until - now) / HOUR_MS - coveredWh;
    if (spentWh > limitWh + 1e-8) return false;
    this.settings.set(key(id), { cycle, spentWh, watts, until });
    return true;
  }
}
