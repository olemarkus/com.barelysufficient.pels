import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { resolveHomeyHttpStatusCode } from '../utils/homeyHttpStatusError';

export type HomeyInsightsGet = (path: string) => Promise<unknown>;
type TimelineCapability = 'onoff' | 'target_temperature';

export const READ_DEADLINE_MS = 10_000;
export const READ_TIMED_OUT = Symbol('diagnostics read timed out');

type Unavailable = {
  state: 'unavailable';
  reason: 'timeout' | 'missing_log' | 'invalid_response' | 'read_failed';
};

type TimelineEntry = {
  atMs: number;
  value: boolean | number;
  originUri?: string;
  originName?: string;
};

const unavailable = (reason: Unavailable['reason']): Unavailable => ({ state: 'unavailable', reason });

export async function withReadDeadline<T>(read: Promise<T>): Promise<T | typeof READ_TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof READ_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(READ_TIMED_OUT), READ_DEADLINE_MS);
  });
  try {
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function readTimelineEntry(raw: unknown, capability: TimelineCapability): TimelineEntry[] {
  if (!isUnknownRecord(raw) || typeof raw.t !== 'string') return [];
  const atMs = Date.parse(raw.t);
  const value = raw.v;
  if (!Number.isFinite(atMs)) return [];
  if (typeof value !== 'boolean' && (typeof value !== 'number' || !Number.isFinite(value))) return [];
  if ((capability === 'onoff') !== (typeof value === 'boolean')) return [];

  // Homey also provides user and client names and IDs. Keep app and Flow origins only.
  const { originUri, originName } = raw;
  if (typeof originUri === 'string' && /^homey:(?:app|flow|advancedflow):[\w.-]{1,160}$/.test(originUri)) {
    return [{
      atMs, value, originUri,
      ...(typeof originName === 'string' ? { originName: originName.slice(0, 160) } : {}),
    }];
  }
  return [{ atMs, value }];
}

export async function readHomeyInsightsTimeline(
  get: HomeyInsightsGet, deviceId: string, capability: TimelineCapability,
  window: { fromMs: number; toMs: number }, maxEntries: number,
) {
  const owner = `homey:device:${encodeURIComponent(deviceId)}`;
  const logId = `${owner}:${capability}`;
  // Boolean logs return recent changes. Numeric logs use five-second samples at lastHour resolution.
  const resolution = capability === 'onoff' ? 'last24Hours' : 'lastHour';
  const path = `manager/insights/log/${owner}/${logId}/entry?resolution=${resolution}`;
  try {
    const raw = await withReadDeadline(get(path));
    if (raw === READ_TIMED_OUT) return unavailable('timeout');
    if (!isUnknownRecord(raw) || !Array.isArray(raw.values)) return unavailable('invalid_response');
    const parsed = raw.values.flatMap((entry: unknown) => readTimelineEntry(entry, capability));
    if (raw.values.length > 0 && parsed.length === 0) return unavailable('invalid_response');

    const entries = parsed.filter(({ atMs }) => atMs >= window.fromMs && atMs <= window.toMs)
      .sort((a, b) => a.atMs - b.atMs);
    return {
      state: 'available' as const, entries: entries.slice(-maxEntries),
      leftOut: Math.max(0, entries.length - maxEntries),
    };
  } catch (error) {
    return unavailable(resolveHomeyHttpStatusCode(error) === 404 ? 'missing_log' : 'read_failed');
  }
}
