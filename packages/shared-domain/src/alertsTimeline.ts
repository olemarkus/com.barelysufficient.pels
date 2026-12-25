import type {
  AlertsTimelineEntry,
  ReadingsSilenceCause,
} from '../../contracts/src/alertsTimeline';
import type { ContestedValue } from '../../contracts/src/controlContest';
import type { SilentMeterDirective } from '../../contracts/src/meterOutage';
import { isContestedSetting } from './contestedSetting';
import { isUnknownRecord, type UnknownRecord } from './recordGuards';

/**
 * The Alerts page's retention, for the runtime that writes the
 * `alerts_timeline` setting and the settings UI that reads it.
 */
export const ALERTS_RETENTION_DAYS = 7;
export const ALERTS_MAX_ENTRIES = 50;
const ALERTS_RETENTION_MS = ALERTS_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const text = (value: unknown): value is string => typeof value === 'string' && value !== '';
const timestamp = (value: unknown): value is number => (
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
);
const isCause = (value: unknown): value is ReadingsSilenceCause => (
  value === 'no_samples' || value === 'frozen_reading'
);
const isDirective = (value: unknown): value is SilentMeterDirective => value === 'shed' || value === 'hold';
const isContestedValue = (value: unknown): value is ContestedValue => (
  typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
);

const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Each kind's own fields, checked one by one. */
const KIND_FIELDS: Readonly<Record<AlertsTimelineEntry['kind'], (entry: UnknownRecord) => boolean>> = {
  peak_demand_breach: (entry) => text(entry.homeId) && text(entry.homeName) && typeof entry.namesHome === 'boolean',
  readings_stopped: (entry) => isCause(entry.cause) && isDirective(entry.directive) && timestamp(entry.silentForMs),
  readings_back: (entry) => isCause(entry.cause) && isDirective(entry.directive),
  control_contest: (entry) => text(entry.deviceId) && text(entry.deviceName) && isContestedSetting(entry.setting)
    && timestamp(entry.sinceMs) && isCount(entry.count)
    && isContestedValue(entry.commanded) && isContestedValue(entry.observed),
  smart_task_missed: (entry) => text(entry.deviceId) && text(entry.deviceName) && text(entry.historyId),
};

const parseKindFields = (entry: UnknownRecord): boolean => (
  typeof entry.kind === 'string' && Object.hasOwn(KIND_FIELDS, entry.kind)
    && KIND_FIELDS[entry.kind as AlertsTimelineEntry['kind']](entry)
);

/** One stored row, or `undefined` when it does not read as one: the setting is an external read. */
export const parseAlertsTimelineEntry = (raw: unknown): AlertsTimelineEntry | undefined => {
  if (!isUnknownRecord(raw) || !text(raw.id) || !timestamp(raw.atMs) || !parseKindFields(raw)) return undefined;
  return raw as AlertsTimelineEntry;
};

/** The stored list read entry by entry. `dropped` counts the entries that did not parse. */
export const parseAlertsTimeline = (raw: unknown): { entries: AlertsTimelineEntry[]; dropped: number } | null => {
  if (!Array.isArray(raw)) return null;
  const entries = raw.flatMap((item) => {
    const entry = parseAlertsTimelineEntry(item);
    return entry ? [entry] : [];
  });
  return { entries, dropped: raw.length - entries.length };
};

/**
 * Newest first, one row per id (the first one listed wins), nothing older than
 * {@link ALERTS_RETENTION_DAYS} days and at most {@link ALERTS_MAX_ENTRIES}.
 */
export const retainAlerts = (entries: readonly AlertsTimelineEntry[], nowMs: number): AlertsTimelineEntry[] => {
  const ids = new Set<string>();
  return entries
    .filter((entry) => {
      if (ids.has(entry.id)) return false;
      ids.add(entry.id);
      return true;
    })
    .filter((entry) => entry.atMs >= nowMs - ALERTS_RETENTION_MS)
    .sort((a, b) => b.atMs - a.atMs || (a.id < b.id ? 1 : -1))
    .slice(0, ALERTS_MAX_ENTRIES);
};
