import {
  getDateKeyInTimeZone,
  getTimeZoneOffsetMinutes,
  getZonedParts,
  shiftDateKey,
} from '../../../packages/shared-domain/src/utils/dateUtils';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const DEADLINE_RESERVE_MS = HOUR_MS;

export const isInDeadlineReserve = (nowMs: number, deadlineAtMs: number): boolean => (
  nowMs >= deadlineAtMs - DEADLINE_RESERVE_MS && nowMs < deadlineAtMs
);

// A wall-clock date and time in the deadline's time zone.
type LocalDateTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

export type DeferredObjectiveDeadlineResolution = {
  deadlineAtMs: number;
  localDateKey: string;
  rollsToNextDay: boolean;
} | {
  deadlineAtMs: null;
  localDateKey: string;
  rollsToNextDay: boolean;
};

export const resolveDeferredObjectiveDeadline = (
  nowMs: number,
  timeZone: string,
  deadlineLocalTime: string,
): DeferredObjectiveDeadlineResolution => {
  const todayKey = getDateKeyInTimeZone(new Date(nowMs), timeZone);
  const todayDeadline = resolveLocalDateTimeMs(todayKey, deadlineLocalTime, timeZone, nowMs);
  if (typeof todayDeadline === 'number' && todayDeadline > nowMs) {
    return {
      deadlineAtMs: todayDeadline,
      localDateKey: todayKey,
      rollsToNextDay: false,
    };
  }

  const tomorrowKey = shiftDateKey(todayKey, 1);
  return {
    deadlineAtMs: resolveLocalDateTimeMs(tomorrowKey, deadlineLocalTime, timeZone),
    localDateKey: tomorrowKey,
    rollsToNextDay: true,
  };
};

/**
 * Format an absolute deadline timestamp back to a local HH:mm string in the given timezone.
 * Used as a display helper for log fields and flow-card tokens that historically referenced
 * deadlineLocalTime — the persisted shape is now absolute, but the display string still has
 * value for users.
 */
export const formatDeadlineLocalTime = (deadlineAtMs: number, timeZone: string): string => {
  if (!Number.isFinite(deadlineAtMs)) return '';
  const parts = getZonedParts(new Date(deadlineAtMs), timeZone);
  const hh = String(parts.hour).padStart(2, '0');
  const mm = String(parts.minute).padStart(2, '0');
  return `${hh}:${mm}`;
};

const resolveLocalDateTimeMs = (
  dateKey: string,
  localTime: string,
  timeZone: string,
  earliestAfterMs?: number,
): number | null => {
  const candidates = resolveAllLocalDateTimeMs(dateKey, localTime, timeZone);
  return candidates.find((candidateMs) => (
    earliestAfterMs === undefined
    || candidateMs > earliestAfterMs
  )) ?? null;
};

const resolveAllLocalDateTimeMs = (dateKey: string, localTime: string, timeZone: string): number[] => {
  const dateParts = parseDateKey(dateKey);
  const timeParts = parseLocalTime(localTime);
  if (!dateParts || !timeParts) return [];

  const target = {
    ...dateParts,
    ...timeParts,
    second: 0,
  };
  const approximateUtcMs = Date.UTC(
    target.year,
    target.month - 1,
    target.day,
    target.hour,
    target.minute,
    0,
    0,
  );
  return resolveLocalDateTimeCandidates(approximateUtcMs, target, timeZone);
};

const resolveLocalDateTimeCandidates = (
  approximateUtcMs: number,
  target: LocalDateTime,
  timeZone: string,
): number[] => {
  const offsets = collectCandidateOffsets(approximateUtcMs, timeZone);
  const candidates = new Set<number>();
  for (const offsetMinutes of offsets) {
    const candidateMs = approximateUtcMs - offsetMinutes * MINUTE_MS;
    if (matchesLocalTarget(candidateMs, target, timeZone)) {
      candidates.add(candidateMs);
    }
  }
  return [...candidates].sort((left, right) => left - right);
};

const collectCandidateOffsets = (approximateUtcMs: number, timeZone: string): Set<number> => {
  const offsets = new Set<number>();
  for (const probeDeltaMs of [-36 * HOUR_MS, -12 * HOUR_MS, 0, 12 * HOUR_MS, 36 * HOUR_MS]) {
    const probeMs = approximateUtcMs + probeDeltaMs;
    const offset = getTimeZoneOffsetMinutes(new Date(probeMs), timeZone);
    offsets.add(offset);
    const candidateMs = approximateUtcMs - offset * MINUTE_MS;
    offsets.add(getTimeZoneOffsetMinutes(new Date(candidateMs), timeZone));
  }
  return offsets;
};

const matchesLocalTarget = (
  candidateMs: number,
  target: LocalDateTime,
  timeZone: string,
): boolean => {
  const parts = getZonedParts(new Date(candidateMs), timeZone);
  return (
    parts.year === target.year
    && parts.month === target.month
    && parts.day === target.day
    && parts.hour === target.hour
    && parts.minute === target.minute
    && parts.second === target.second
  );
};

const parseDateKey = (dateKey: string): { year: number; month: number; day: number } | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
};

const parseLocalTime = (localTime: string): { hour: number; minute: number } | null => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(localTime);
  if (!match) return null;
  return {
    hour: Number(match[1]),
    minute: Number(match[2]),
  };
};
