import { isDeepStrictEqual } from 'node:util';
import type {
  SupportReportLog, SupportReportLogLine, SupportReportLogSelection, SupportReportRequest,
} from '../../packages/contracts/src/supportReport';
import type { LogTailRead } from './logTailStore';
import { supportReportWindow } from './supportReportHistory';

/**
 * What a day's report about the whole app leaves out of its log: each command
 * PELS sent, its acknowledgement, and the level a stepped device reported,
 * which its activity rows already record as the states they led to. On a busy
 * home these lines alone would push the morning out of a daily report. A change
 * nobody commanded (`realtime_capability_drift`) stays. A report about one
 * device, or about the hour before an incident, keeps them all: its activity
 * covers less.
 */
export const DAY_REPORT_OMITTED_LOG_EVENTS: readonly string[] = [
  'binary_command_applied',
  'binary_command_succeeded',
  'target_command_applied',
  'target_waiting_for_confirmation',
  'stepped_load_report_received',
];

/**
 * Periodic readings a day's report about the whole app keeps once an hour,
 * enough to follow a trend; its sections hold the current reading. A device
 * reading that keeps dropping out and coming back keeps its first drop and
 * recovery each hour.
 */
export const DAY_REPORT_HOURLY_LOG_EVENTS: readonly string[] = [
  'app_memory_footprint',
  'periodic_status',
  'device_capabilities_withheld',
  'device_capability_read_recovered',
];

const KEEP_EVERY_LINE: SupportReportLogSelection = { omittedEvents: [], hourlyEvents: [], omitsOwnEchoes: false };
const DAY_REPORT_LOG_SELECTION: SupportReportLogSelection = {
  omittedEvents: DAY_REPORT_OMITTED_LOG_EVENTS, hourlyEvents: DAY_REPORT_HOURLY_LOG_EVENTS, omitsOwnEchoes: true,
};

/** Which kept lines a report reads: a day's report about the whole app thins its log; any other keeps it all. */
export const supportReportLogSelection = (request: SupportReportRequest): SupportReportLogSelection => (
  request.historyWindow !== 'incident' && request.subject.kind === 'app' ? DAY_REPORT_LOG_SELECTION : KEEP_EVERY_LINE
);

const REPEATED_SUMMARY_EVENTS = new Set([
  'frequent_calls',
  'flow_conflict_detection',
  'periodic_device_health_summary',
]);

/**
 * Fold an unchanged summary into the line that first reported it, after report
 * filtering: a summary that says the same as the one before it (no Flow
 * conflicts, the same device counts) adds only its count and last time. A
 * changed summary starts a new line.
 */
export function foldSupportReportLog(lines: readonly SupportReportLogLine[]): SupportReportLogLine[] {
  const folded: SupportReportLogLine[] = [];
  const lastByScope = new Map<string, number>();
  /* eslint-disable functional/immutable-data -- Update this function's own output in one pass. */
  for (const line of lines) {
    const { event, module, component, homeId, deviceId, chargerId } = line.entry;
    if (typeof event !== 'string' || !REPEATED_SUMMARY_EVENTS.has(event)) {
      folded.push(line);
      continue;
    }

    const scope = JSON.stringify([event, module, component, homeId, deviceId, chargerId]);
    const index = lastByScope.get(scope) ?? folded.length;
    const previous = folded[index];
    if (previous && line.level === 'info' && previous.level === 'info'
      && line.atMs >= (previous.repeated?.lastAtMs ?? previous.atMs)
      && isDeepStrictEqual(previous.entry, line.entry)) {
      folded[index] = {
        ...previous,
        repeated: { count: (previous.repeated?.count ?? 1) + 1, lastAtMs: line.atMs },
      };
      continue;
    }
    lastByScope.set(scope, folded.length);
    folded.push(line);
  }
  /* eslint-enable functional/immutable-data */
  return folded;
}

/**
 * The most kept log one report reads, newest first, so the app never builds more
 * in memory than this. A busy home's day is about 1 MiB, and compressed it fits
 * the report's size limit with the rest of the evidence.
 */
const SUPPORT_REPORT_LOG_BUDGET_BYTES = 2 * 1024 * 1024;

export type SupportReportLogReader = (
  fromMs: number, toMs: number, maxBytes: number, selection: SupportReportLogSelection,
) => LogTailRead;

/** The kept log, within the log budget. */
export const readSupportReportLog = (
  read: SupportReportLogReader, request: SupportReportRequest, capturedAtMs: number,
): SupportReportLog => {
  const { fromMs, toMs } = supportReportWindow(request, capturedAtMs);
  const selection = supportReportLogSelection(request);
  let tail: LogTailRead;
  try {
    tail = read(fromMs, toMs, SUPPORT_REPORT_LOG_BUDGET_BYTES, selection);
  } catch {
    return { state: 'unavailable', reason: 'The kept log could not be read.' };
  }
  return {
    state: 'available', lines: foldSupportReportLog(tail.lines), overflow: tail.overflow,
    fromMs, toMs, leftOutForSize: tail.leftOut,
    ...selection,
  };
};
