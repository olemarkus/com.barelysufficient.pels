import type { SupportReportRequest, SupportReportSection } from '../../packages/contracts/src/supportReport';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { resolveHomeyHttpStatusCode } from '../utils/homeyHttpStatusError';
import type { AppMemorySnapshot } from './appMemoryFootprint';
import { READ_TIMED_OUT, withReadDeadline, type HomeyInsightsGet } from './homeyInsightsTimeline';
import { supportReportWindow } from './supportReportHistory';
import { readAppMemorySection } from './supportReportHomeyApps';

export const HOMEY_MEMORY_REPORT_TITLE = 'Homey memory';

const DAY_MS = 24 * 60 * 60_000;
/** Homey's memory log counts in these, so its figures here do too. */
const HOMEY_MB = 1_000_000;
/** Homey keeps a value every five minutes. A finer step is not the history this report has room for. */
const MIN_STEP_MS = 60_000;
const SYSTEM_MEMORY_LOG = { ownerUri: 'homey:manager:system', id: 'homey:manager:system:memory' };
const appMemoryLog = (appId: string) => ({
  ownerUri: 'homey:manager:apps', id: `homey:manager:apps:${appId}-mem`,
});

type MemoryLog = ReturnType<typeof appMemoryLog>;
type Unavailable = {
  state: 'unavailable';
  reason: 'timeout' | 'not_provided' | 'invalid_response' | 'read_failed';
};
/** One value per step from `fromMs`, in the log's own MB; `null` where Homey kept none. */
type MemoryHistory = { state: 'available'; fromMs: number; stepMs: number; values: (number | null)[] };

const unavailable = (reason: Unavailable['reason']): Unavailable => ({ state: 'unavailable', reason });

const readRaw = async (
  get: HomeyInsightsGet, path: string,
): Promise<{ state: 'read'; body: unknown } | Unavailable> => {
  try {
    const body = await withReadDeadline(get(path));
    return body === READ_TIMED_OUT ? unavailable('timeout') : { state: 'read', body };
  } catch (error) {
    return unavailable(resolveHomeyHttpStatusCode(error) === 404 ? 'not_provided' : 'read_failed');
  }
};

const text = (value: unknown): string | null => (
  typeof value === 'string' && value !== '' ? value.slice(0, 80) : null
);
const amount = (value: unknown): number | null => (
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
);
const megabytes = (value: unknown): number | null => {
  const bytes = amount(value);
  return bytes === null ? null : Math.round(bytes / HOMEY_MB);
};

/**
 * Homey's model, memory and last start. The same answer holds network names and
 * addresses, so each field is picked here and no other part is kept. `null` is a
 * field this model does not give.
 */
const readSystem = async (get: HomeyInsightsGet) => {
  const read = await readRaw(get, 'manager/system');
  if (read.state === 'unavailable') return read;
  if (!isUnknownRecord(read.body)) return unavailable('invalid_response');
  const { body } = read;
  const fields = {
    modelId: text(body.homeyModelId),
    modelName: text(body.homeyModelName),
    totalMb: megabytes(body.totalmem),
    freeMb: megabytes(body.freemem),
    uptimeSec: amount(body.uptime),
    rebootReason: text(body.rebootReason),
  };
  return Object.values(fields).every((value) => value === null)
    ? unavailable('invalid_response') : { state: 'available' as const, ...fields };
};

/**
 * The log over the report's window, at most its last 48 hours: the longest Homey
 * keeps at five-minute steps. `fromMs` is where Homey's answer starts.
 */
const readHistory = async (
  get: HomeyInsightsGet, { ownerUri, id }: MemoryLog, { fromMs, toMs }: { fromMs: number; toMs: number },
): Promise<MemoryHistory | Unavailable> => {
  const resolution = toMs - fromMs > DAY_MS ? 'last48Hours' : 'last24Hours';
  const read = await readRaw(get, `manager/insights/log/${ownerUri}/${id}/entry?resolution=${resolution}`);
  if (read.state === 'unavailable') return read;
  if (!isUnknownRecord(read.body) || !Array.isArray(read.body.values)) return unavailable('invalid_response');
  const stepMs = amount(read.body.step);
  if (stepMs === null || stepMs < MIN_STEP_MS) return unavailable('invalid_response');
  const byStep = new Map<number, number | null>();
  for (const entry of read.body.values as unknown[]) {
    const atMs = isUnknownRecord(entry) && typeof entry.t === 'string' ? Date.parse(entry.t) : NaN;
    if (!isUnknownRecord(entry) || !(atMs >= fromMs && atMs <= toMs)) continue;
    const value = amount(entry.v);
    byStep.set(Math.floor(atMs / stepMs), value === null ? null : Math.round(value));
  }
  if (byStep.size === 0) return unavailable('invalid_response');
  const first = Math.min(...byStep.keys());
  const values = Array.from(
    { length: Math.floor(toMs / stepMs) - first + 1 }, (_, index) => byStep.get(first + index) ?? null,
  );
  return { state: 'available', fromMs: first * stepMs, stepMs, values };
};

/**
 * The Homey's own memory beside the app's. Homey can stop an app because the
 * whole Homey runs low, and the app's memory alone cannot show that. Homey keeps
 * both histories itself, so a report sent after a stop still holds the hours
 * before it. Only a report about the whole app carries them.
 */
const readHomeyMemorySection = async (
  get: HomeyInsightsGet, appId: string, request: SupportReportRequest, capturedAtMs: number,
): Promise<SupportReportSection> => {
  const window = supportReportWindow(request, capturedAtMs);
  const [system, history] = await Promise.all([
    readSystem(get),
    request.subject.kind === 'app' ? Promise.all([
      readHistory(get, SYSTEM_MEMORY_LOG, window), readHistory(get, appMemoryLog(appId), window),
    ]) : undefined,
  ]);
  return {
    title: HOMEY_MEMORY_REPORT_TITLE,
    values: { system, ...(history ? { homeyMemoryLog: history[0], appMemoryLog: history[1] } : {}) },
  };
};

/** The app's memory and the Homey's, read at the same time. */
export const readMemorySections = async (
  readAppMemory: () => Promise<AppMemorySnapshot>,
  ...homeyMemory: Parameters<typeof readHomeyMemorySection>
) => {
  const [app, homey] = await Promise.all([
    readAppMemorySection(readAppMemory), readHomeyMemorySection(...homeyMemory),
  ]);
  return [...app, { state: 'available' as const, section: homey }];
};
