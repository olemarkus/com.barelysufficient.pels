import { getZonedParts, type Hour } from '../../packages/shared-domain/src/utils/dateUtils';

// The same buckets are visited by multiple plan passes on every meter sample.
// Keep at most one long DST day's worth of hours, keyed by the actual instant.
const hours = new Map<number, Hour>();
let cachedZone: string | undefined;

export function bucketHour(startMs: number, timeZone: string): Hour {
  if (cachedZone !== timeZone) {
    hours.clear();
    cachedZone = timeZone;
  }
  const cached = hours.get(startMs);
  if (cached !== undefined) return cached;
  const { hour } = getZonedParts(new Date(startMs), timeZone);
  if (hours.size >= 25) hours.clear();
  hours.set(startMs, hour);
  return hour;
}
