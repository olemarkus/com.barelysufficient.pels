import type { HomeyDeviceLike, Logger } from '../../utils/types';
import { getDebugEmitter, isDebugTopicEnabled } from '../../logging/logger';
import { shouldEmitOnChange, type LogDedupeEntry } from '../../logging/logDedupe';
import { isPlausibleWholeHomePowerW } from '../../power/wholeHomePowerPlausibility';

import {
  asLiveEnergyReport,
  extractLiveMeterItems,
  extractLiveMeterPowerWatts,
  extractLivePowerWattsByDeviceId,
  resolveLiveGeneration,
  type LiveDevicePowerWatts,
  type LiveEnergyReport,
  type LiveGeneration,
  type LiveMeterItem,
} from '../managerEnergy';
import {
  getEnergyLiveReport,
  getRawDevice,
  readRawDeviceInventory,
  logDeviceTransportRuntimeError,
} from './managerHomeyApi';
import { projectMeterDevice, type MeterInventoryPublisher } from './meterInventory';
import {
  compactDeviceForTransport, parseHomeyDevicePayload, readHomeyDevicePayload, type RejectedHomeyDeviceField,
} from './homeyDevicePayload';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';

const emitDeviceDebug = getDebugEmitter('devices', 'devices');
const liveReportLogState = new WeakMap<Logger, Map<string, LogDedupeEntry>>();

// Sample routine readings once a minute; meter identity and resolution changes
// emit immediately. Watts remain in the payload, outside the dedupe signature.
function shouldLogLiveReport(logger: Logger, key: 'live_report' | 'meter_report', signature: string): boolean {
  let state = liveReportLogState.get(logger);
  if (!state) {
    state = new Map();
    liveReportLogState.set(logger, state);
  }
  return shouldEmitOnChange({ state, key, signature, now: Date.now(), repeatAfterMs: 60_000 });
}

export type DeviceFetchSource = 'raw_manager_devices' | 'targeted_by_id';

/**
 * Result of a device-list fetch. `failedIds` is the set of requested ids whose
 * by-id NETWORK read actually failed this cycle (404/timeout/invalid payload) —
 * the ONLY ids the targeted-refresh grace may retain. It is always empty for a
 * full (`raw_manager_devices`) read, which either succeeds wholly or throws.
 * A device that was fetched successfully but later dropped by PARSING (unmanaged
 * /unsupported/ineligible) is NOT in `failedIds` and must not be retained.
 */
export type DeviceFetchResult = {
  devices: HomeyDeviceLike[];
  fetchSource: DeviceFetchSource;
  failedIds: string[];
  /**
   * Entries this read dropped at the payload parse (`parseHomeyDevicePayload`).
   * A full read with any is not proof that a device it lacks is absent.
   */
  rejectedPayloads: number;
  /** The ids of the dropped entries that carry one: devices Homey has and this read could not take. */
  rejectedIds: readonly string[];
};

const REJECTED_PAYLOAD_REPEAT_MS = 60 * 60 * 1000;
const lastRejectedPayloadWarning = new WeakMap<Logger, LogDedupeEntry>();

const rejectedDeviceId = (entry: unknown): string | undefined => (
  isUnknownRecord(entry) && typeof entry.id === 'string' && entry.id.trim().length > 0 ? entry.id : undefined
);

type RejectedDevicePayload = { deviceId: string | undefined; field: RejectedHomeyDeviceField };

/**
 * A rejected device is gone from PELS, so an owner's log has to say which one,
 * and which field failed (`fields`, in the order of `deviceIds`).
 */
function warnRejectedDevicePayloads(logger: Logger, rejections: readonly RejectedDevicePayload[]): void {
  if (rejections.length === 0) {
    lastRejectedPayloadWarning.delete(logger);
    return;
  }
  const deviceIds = rejections.map((rejection) => rejection.deviceId ?? 'unknown');
  const signature = deviceIds.join(',');
  const now = Date.now();
  const previous = lastRejectedPayloadWarning.get(logger);
  if (previous?.signature === signature && now - previous.emittedAt < REJECTED_PAYLOAD_REPEAT_MS) return;
  lastRejectedPayloadWarning.set(logger, { signature, emittedAt: now });
  logger.structuredLog.warn({
    event: 'device_payload_rejected', deviceIds, fields: rejections.map((rejection) => rejection.field),
  });
}

const DEVICE_FETCH_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000];

async function readDeviceInventoryWithRetries<T>(logger: Logger, read: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= DEVICE_FETCH_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      lastError = error;
      if (attempt < DEVICE_FETCH_RETRY_DELAYS_MS.length) {
        const delay = DEVICE_FETCH_RETRY_DELAYS_MS[attempt];
        emitDeviceDebug({ event: 'device_fetch_retry', attempt: attempt + 1, retryDelayMs: delay });
        await new Promise((resolve) => { setTimeout(resolve, delay); });
      }
    }
  }
  logDeviceTransportRuntimeError(
    logger,
    { event: 'device_fetch_failed_after_retries', attempts: DEVICE_FETCH_RETRY_DELAYS_MS.length + 1 },
    lastError,
  );
  throw lastError;
}

function logDeviceInventory(logger: Logger, validDevices: number, rejections: readonly RejectedDevicePayload[]): void {
  warnRejectedDevicePayloads(logger, rejections);
  emitDeviceDebug({ event: 'manager_api_devices_returned', validDevices, invalidEntries: rejections.length });
}

export async function fetchDevicesWithFallback(
  { logger, publish }: { logger: Logger; publish?: MeterInventoryPublisher },
): Promise<DeviceFetchResult> {
  const inventory = await collectNormalizedInventory(logger, async (entries) => {
    const rows: HomeyDeviceLike[] = [];
    // eslint-disable-next-line functional/immutable-data -- Snapshot construction needs all valid devices.
    for await (const device of entries) rows.push(compactDeviceForTransport(device));
    return rows;
  }, publish);
  const { result: devices, rejectedPayloads, rejectedIds } = inventory;
  return { devices, fetchSource: 'raw_manager_devices', failedIds: [], rejectedPayloads, rejectedIds };
}

export async function readDeviceInventory<T>(
  logger: Logger, collect: (devices: AsyncIterable<HomeyDeviceLike>) => Promise<T>,
): Promise<T> {
  return (await collectNormalizedInventory(logger, collect)).result;
}

function collectNormalizedInventory<T>(
  logger: Logger, collect: (devices: AsyncIterable<HomeyDeviceLike>) => Promise<T>,
  publish?: MeterInventoryPublisher,
): Promise<{ result: T } & Pick<DeviceFetchResult, 'rejectedPayloads' | 'rejectedIds'>> {
  return readDeviceInventoryWithRetries(logger, async () => {
    let keyed = false;
    const { result, validDevices, rejections, metadata } = await readRawDeviceInventory(async (entries) => {
      const rejected: RejectedDevicePayload[] = [];
      const rows: ReturnType<typeof projectMeterDevice>[] = [];
      let valid = 0;
      async function* normalized(): AsyncGenerator<HomeyDeviceLike> {
        for await (const entry of entries) {
          // eslint-disable-next-line functional/immutable-data -- Metadata belongs to this complete attempt.
          if (publish && keyed) rows.push(projectMeterDevice(entry));
          const read = readHomeyDevicePayload(entry);
          if (read.kind === 'rejected') {
            /* eslint-disable-next-line functional/immutable-data -- Collect what each rejected payload lacked. */
            rejected.push({ deviceId: rejectedDeviceId(entry), field: read.field });
          } else {
            valid += 1;
            yield read.device;
          }
        }
      }
      return { result: await collect(normalized()), validDevices: valid, rejections: rejected, metadata: rows };
    }, 'collection', (value) => { keyed = value; });
    publish?.(keyed ? metadata : undefined);
    logDeviceInventory(logger, validDevices, rejections);
    return {
      result, rejectedPayloads: rejections.length,
      rejectedIds: rejections.flatMap(({ deviceId }) => (deviceId === undefined ? [] : [deviceId])),
    };
  });
}

/** Independent second read of the listed device for the diagnostic comparison. */
export function readRawDeviceForComparison(deviceId: string): Promise<HomeyDeviceLike | null> {
  return readRawDeviceInventory(async (entries) => {
    let match: HomeyDeviceLike | null = null;
    for await (const entry of entries) {
      if (match !== null) continue;
      const device = parseHomeyDevicePayload(entry);
      if (device?.id === deviceId) match = device;
    }
    return match;
  });
}

// Discard presentation fields as each read finishes. Keeping the raw batch
// until the slowest device replies makes all those fields live together.
function readTransportDevice(id: string) {
  return getRawDevice(id).then((raw) => {
    const device = parseHomeyDevicePayload(raw);
    return { deviceId: id, device: device && compactDeviceForTransport(device) };
  }, (error: unknown) => ({ deviceId: id, error }));
}

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export async function fetchDevicesByIds(
  deviceIds: string[],
  logger: Logger,
  readFull: (() => Promise<DeviceFetchResult>) | null = () => fetchDevicesWithFallback({ logger }),
): Promise<DeviceFetchResult> {
  if (deviceIds.length === 0) {
    return { devices: [], fetchSource: 'targeted_by_id', failedIds: [], rejectedPayloads: 0, rejectedIds: [] };
  }
  const results = await Promise.allSettled(deviceIds.map(readTransportDevice));
  const devices: HomeyDeviceLike[] = [];
  const failedIds: string[] = [];
  for (const result of results) {
    // Surface parser exceptions separately from transient network misses.
    if (result.status === 'rejected') throw result.reason;
    const { deviceId } = result.value;
    if ('device' in result.value) {
      const { device } = result.value;
      if (device !== null) {
        devices.push(device);
      } else {
        failedIds.push(deviceId);
        emitDeviceDebug({ event: 'targeted_device_fetch_invalid_payload', deviceId });
      }
    } else {
      failedIds.push(deviceId);
      const err = result.value.error as Error | undefined;
      emitDeviceDebug({
        event: 'targeted_device_fetch_failed',
        deviceId,
        error: err?.message || 'unknown error',
      });
    }
  }
  // A targeted (by-id) refresh is UPDATE-ONLY — it refreshes the devices we
  // already know about. So any read that returns at least one device is enough
  // to commit those successes. A device whose by-id NETWORK read failed THIS
  // cycle (404, timeout, invalid payload) is reported in `failedIds`: the
  // transport's snapshot overlay RETAINS those ids for a per-device grace
  // (`mergeTargetedRefreshSnapshot`) — they are transient misses, not removals.
  // The projection then prunes to the committed (overlaid) batch. (A device that
  // was fetched fine but parsed out is NOT in `failedIds`, so it is dropped
  // immediately, never retained.) Cascading every flaky single-device read to a
  // full re-fetch is what once let one bad device stall the whole snapshot the
  // capacity controller relies on. We fall back to the full fetch ONLY when
  // EVERY requested id failed (`devices` is empty) — there is nothing to commit,
  // so a genuine recovery path is warranted.
  if (devices.length === 0 && failedIds.length > 0 && readFull !== null) {
    emitDeviceDebug({
      event: 'targeted_fetch_fallback_to_full',
      failures: failedIds.length,
    });
    return readFull();
  }
  if (failedIds.length > 0) {
    logger.structuredLog.warn({
      event: 'targeted_fetch_partial',
      succeeded: devices.length,
      failed: failedIds.length,
    });
  }
  return { devices, fetchSource: 'targeted_by_id', failedIds, rejectedPayloads: 0, rejectedIds: [] };
}
/* eslint-enable functional/immutable-data */

/**
 * One live energy report, resolved at this adapter so nothing nullable crosses
 * it. `unavailable` is a FAILED read (dead REST client, thrown fetch, a payload
 * that is not a report — see `asLiveEnergyReport`) — not a measurement, so a
 * consumer publishes nothing from it and lets held state age out. `measured`
 * is a parsed payload whose parts each say what they found. No flag, no sibling
 * enum, no `null` that means two things.
 *
 * The report reads meters, not homes: which home a meter belongs to, and which
 * one is Main, is the caller's business (`lib/home/homeMeters.ts`).
 */
export type LiveMeterReport =
  | { readonly state: 'unavailable' }
  | {
    readonly state: 'measured';
    /**
     * One entry per requested meter that produced a FINITE reading. A requested
     * id whose reading is absent or non-finite is simply not a key, never a
     * fabricated zero; the consumer's freshness machinery handles the gap.
     */
    readonly meterPowerW: Readonly<Record<string, number>>;
    /** Gross PV generation from the same payload. `+`-only; `unavailable` = a malformed signal, publish nothing. */
    readonly generation: LiveGeneration;
  };

export type LivePowerReport =
  | { readonly state: 'unavailable' }
  | (Extract<LiveMeterReport, { state: 'measured' }> & {
    readonly byDeviceId: LiveDevicePowerWatts;
    readonly deviceCount: number;
  });

// Resolve each requested meter id against the one live payload (one fetch
// serves every home). Only finite, plausible readings land in the map; an
// implausible one is a missing sample (`lib/power/wholeHomePowerPlausibility.ts`).
const extractMeterPowerW = (
  report: unknown,
  meterDeviceIds: readonly string[],
): Record<string, number> => Object.fromEntries(
  meterDeviceIds.flatMap((meterDeviceId) => {
    const watts = extractLiveMeterPowerWatts(report, meterDeviceId);
    if (watts === null) return [];
    if (!isPlausibleWholeHomePowerW(watts)) {
      emitDeviceDebug({ event: 'whole_home_meter_reading_implausible', meterDeviceId, watts });
      return [];
    }
    return [[meterDeviceId, watts] as const];
  }),
);

/**
 * A whole-home PRODUCTION read: the report's generation (`measured`, `none`,
 * or `unavailable` for a present-but-malformed signal), or `unavailable` when
 * the read itself failed — the same state, because both are the same no-op to
 * the caller. The distinction from `none` matters on `flow`, where net keeps
 * arriving from the Flow card independently — publishing a failure as a fresh
 * "producing nothing" observation would overwrite a good reading, stamp it
 * `now`, and so slip past the freshness window straight into
 * `generationBuckets`. The adapter owns the classification (root
 * `AGENTS.md`); the caller decides whether to publish.
 *
 * Deliberately narrower than {@link fetchLivePowerReport}: production comes from
 * the report's own `totalGenerated` aggregate, independent of meter selection,
 * so this needs neither the selection nor the per-device/sub-meter lanes.
 */
export type LiveGenerationRead = LiveGeneration;

/**
 * The one read + shape gate behind both live-report fetches: `null` from the
 * REST layer is the uninitialised-client sentinel, and anything that is not a
 * record with an `items` array is a malformed payload (an empty 2xx body
 * resolves `undefined`). Both leave as `null` here after their own log line,
 * so the callers have a single "no report" branch.
 */
async function readLiveEnergyReport(logger: Logger, unavailableEvent: string): Promise<LiveEnergyReport | null> {
  const raw = await getEnergyLiveReport();
  if (raw === null) {
    logger.error({ event: unavailableEvent, reasonCode: 'rest_client_not_initialized' });
    return null;
  }
  const report = asLiveEnergyReport(raw);
  if (report === null) {
    logger.error({ event: unavailableEvent, reasonCode: 'malformed_payload' });
  }
  return report;
}

export async function fetchLiveGenerationW(logger: Logger): Promise<LiveGenerationRead> {
  try {
    const report = await readLiveEnergyReport(logger, 'energy_live_generation_unavailable');
    return report === null ? { state: 'unavailable' } : resolveLiveGeneration(report);
  } catch (error) {
    logDeviceTransportRuntimeError(logger, { event: 'energy_live_generation_fetch_failed' }, error);
    return { state: 'unavailable' };
  }
}

/** One poll's selected meters and generation, without a discarded all-device power map. */
export async function fetchLiveMeterReport(
  logger: Logger,
  meterDeviceIds: readonly string[],
): Promise<LiveMeterReport> {
  try {
    const report = await readLiveEnergyReport(logger, 'energy_live_report_unavailable');
    if (report === null) {
      liveReportLogState.delete(logger);
      return { state: 'unavailable' };
    }
    const generation = resolveLiveGeneration(report);
    const meterPowerW = extractMeterPowerW(report, meterDeviceIds);
    if (isDebugTopicEnabled('devices') && shouldLogLiveReport(logger, 'meter_report', JSON.stringify([
      Object.keys(meterPowerW), generation.state,
    ]))) emitDeviceDebug({
      event: 'energy_live_report_received',
      source: 'homey_energy',
      meterPowerW,
      metersRequested: meterDeviceIds.length,
      ...(generation.state === 'measured' ? { generationW: generation.watts } : {}),
    });
    return { state: 'measured', meterPowerW, generation };
  } catch (error) {
    liveReportLogState.delete(logger);
    logDeviceTransportRuntimeError(logger, { event: 'energy_live_report_fetch_failed' }, error);
    return { state: 'unavailable' };
  }
}

export async function fetchLivePowerReport(params: {
  logger: Logger;
  /** The meters to read; empty reads none and still fills the per-device lanes. */
  meterDeviceIds: readonly string[];
}): Promise<LivePowerReport> {
  const { logger, meterDeviceIds } = params;
  try {
    const report = await readLiveEnergyReport(logger, 'energy_live_report_unavailable');
    if (report === null) {
      liveReportLogState.delete(logger);
      return { state: 'unavailable' };
    }
    const byDeviceId = extractLivePowerWattsByDeviceId(report);
    const generation = resolveLiveGeneration(report);
    const meterPowerW = extractMeterPowerW(report, meterDeviceIds);
    const deviceCount = Object.keys(byDeviceId).length;
    // The signature tracks what the report answered, not who asked: the poll,
    // the snapshot refresh and a temperature recovery request different meters,
    // and keying on the request would reopen the once-a-minute gate on every
    // call. Which meter is Main's is said by `main_meter_no_reading` and the
    // sample ingest, which know; this event names every meter it read.
    if (isDebugTopicEnabled('devices') && shouldLogLiveReport(logger, 'live_report', JSON.stringify([
      Object.keys(meterPowerW), generation.state, deviceCount,
    ]))) emitDeviceDebug({
      event: 'energy_live_report_received',
      source: 'homey_energy',
      meterPowerW,
      metersRequested: meterDeviceIds.length,
      ...(generation.state === 'measured' ? { generationW: generation.watts } : {}),
      deviceCount,
    });
    return { state: 'measured', byDeviceId, meterPowerW, generation, deviceCount };
  } catch (error) {
    liveReportLogState.delete(logger);
    logDeviceTransportRuntimeError(logger, { event: 'energy_live_report_fetch_failed' }, error);
    return { state: 'unavailable' };
  }
}

/**
 * The meter items of the live energy report — the same seam the
 * meter-selection reader resolves against, so the picker offers exactly what a
 * selection can read (no capability/class proxy over the device list).
 * Rejects rather than resolving empty when there is no answer to give: an
 * uninitialised client, a malformed payload or a failed read. A report listing
 * no items is passed on: only the device inventory can tell a home without a
 * meter from Homey Energy warming up after a reboot (`readHomeyEnergyMeters`).
 */
export async function fetchLiveMeterItems(): Promise<LiveMeterItem[]> {
  const report = asLiveEnergyReport(await getEnergyLiveReport());
  if (report === null) throw new Error('Homey Energy live report unavailable');
  return extractLiveMeterItems(report);
}
