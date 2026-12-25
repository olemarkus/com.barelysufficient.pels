import type {
  AlertsTimelineEntry,
  ControlContestAlert,
  ReadingsBackAlert,
  ReadingsStoppedAlert,
} from '../../../contracts/src/alertsTimeline.ts';
import { readingAge } from '../../../shared-domain/src/powerReadingsBanner.ts';
import { formatContestedValue } from '../../../shared-domain/src/contestedSetting.ts';
import { formatClock, formatDayAndClock } from './controlContestCopy.ts';

/**
 * The Alerts page's words (`notes/ui-terminology.md` § "Alerts page"). A row
 * is worded from the facts the runtime stored, in the past tense: it outlives
 * the situation it records, so an old row must not read as though it were
 * still happening.
 */
export const ALERTS_TITLE = 'Alerts';
export const ALERTS_LEDE = 'Alerts from the last 7 days. Kept when PELS restarts.';
export const ALERTS_EMPTY = 'No alerts in the last 7 days.';
export const ALERTS_READ_FAILED = 'PELS could not read the alerts for this Homey.';
export const ALERTS_TRY_AGAIN = 'Try again';
export const ALERTS_MAIN_ONLY_READINGS = 'Power reading alerts cover the Main home.';
export const ALERTS_NOTIFICATION_SETTINGS = 'Notification settings';

export type AlertTone = 'warning' | 'positive';

export type AlertRowCopy = { title: string; body: string; tone: AlertTone };

const NOTHING_LEFT = 'PELS had no managed devices left to limit.';
const HELD = 'No limit was on, so PELS left your managed devices as they were, apart from solar-surplus loads.';

const stoppedBody = ({ cause, directive, silentForMs }: ReadingsStoppedAlert): string => {
  const lead = cause === 'frozen_reading'
    ? `Your power reading did not change for ${readingAge(silentForMs)}.`
    : `No new power reading for ${readingAge(silentForMs)}.`;
  return `${lead} ${directive === 'shed' ? 'PELS limited your managed devices.' : HELD}`;
};

const BACK_BODY: Record<ReadingsBackAlert['directive'], string> = {
  shed: 'PELS resumed your managed devices.',
  hold: 'PELS went back to planning your managed devices as usual.',
};

const contestBody = (alert: ControlContestAlert): string => {
  const { setting, count } = alert;
  const commanded = formatContestedValue(setting, alert.commanded);
  const observed = formatContestedValue(setting, alert.observed);
  switch (setting) {
    case 'temperature':
      return `Reported another temperature ${count} times after PELS set it to ${commanded}.`;
    case 'charging_current':
      return `Reported another charging current ${count} times after PELS set it to ${commanded}.`;
    case 'on_off':
      return `Turned ${observed} ${count} times after PELS turned it ${commanded}.`;
    case 'charging_phases':
      return `The charger reported another phase setting ${count} times after PELS changed the charging phases.`;
    default:
      return `Reported another level ${count} times after PELS set its level.`;
  }
};

export const alertRowCopy = (entry: AlertsTimelineEntry): AlertRowCopy => {
  switch (entry.kind) {
    case 'peak_demand_breach':
      return {
        title: 'Manual action needed',
        body: entry.namesHome
          ? `Peak demand target breach imminent in ${entry.homeName}. ${NOTHING_LEFT}`
          : `Peak demand target breach imminent. ${NOTHING_LEFT}`,
        tone: 'warning',
      };
    case 'readings_stopped':
      return { title: 'No new power readings', body: stoppedBody(entry), tone: 'warning' };
    case 'readings_back':
      return { title: 'Power readings back', body: BACK_BODY[entry.directive], tone: 'positive' };
    case 'control_contest':
      return { title: `${entry.deviceName} doesn't keep PELS's changes`, body: contestBody(entry), tone: 'warning' };
    case 'smart_task_missed':
      return {
        title: 'Smart task missed',
        body: `${entry.deviceName} did not reach its target by its ready-by time.`,
        tone: 'warning',
      };
    default: {
      const exhaustive: never = entry;
      return exhaustive;
    }
  }
};

const dayKey = (ms: number, timeZone: string): string => (
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms)
);

/** A row's time in the Homey's time zone: the clock time today, `24 Dec, 18:42` on another day. */
export const formatAlertTime = (atMs: number, nowMs: number, timeZone: string): string => (
  dayKey(atMs, timeZone) === dayKey(nowMs, timeZone) ? formatClock(atMs, timeZone) : formatDayAndClock(atMs, timeZone)
);

/** The Settings hub row's supporting line: the latest alert's time, or the empty line. */
export const alertsHubLine = (latestAtMs: number | null, nowMs: number, timeZone: string): string => (
  latestAtMs === null ? ALERTS_EMPTY : `Latest alert ${formatAlertTime(latestAtMs, nowMs, timeZone)}`
);
