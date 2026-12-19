import type {
  SupportReportRequest, SupportReportSection, SupportReportTrigger,
} from '../../packages/contracts/src/supportReport';
import { readHomeyInsightsTimeline, type HomeyInsightsGet } from './homeyInsightsTimeline';
import { supportReportWindow } from './supportReportHistory';

export const ON_OFF_HISTORY_REPORT_TITLE = 'Homey on/off history';
const DAY_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 50;

export async function readSupportReportOnOffHistory(
  get: HomeyInsightsGet, deviceId: string | undefined, request: SupportReportRequest,
  capturedAtMs: number, trigger: SupportReportTrigger,
): Promise<SupportReportSection[]> {
  if (trigger !== 'owner' || request.subject.kind !== 'device' || deviceId === undefined) return [];
  const { fromMs, toMs } = supportReportWindow(request, capturedAtMs);
  const coverageFromMs = Math.max(fromMs, toMs - DAY_MS);
  if (request.occurredAtMs < coverageFromMs) {
    return [{
      title: ON_OFF_HISTORY_REPORT_TITLE,
      values: { fromMs, toMs, state: 'unavailable', reason: 'incident_outside_history' },
    }];
  }
  const timeline = await readHomeyInsightsTimeline(
    get, deviceId, 'onoff', { fromMs: coverageFromMs, toMs }, MAX_ENTRIES,
  );
  if (timeline.state === 'unavailable' && timeline.reason === 'missing_log') return [];
  return [{ title: ON_OFF_HISTORY_REPORT_TITLE, values: { fromMs, toMs, coverageFromMs, ...timeline } }];
}
