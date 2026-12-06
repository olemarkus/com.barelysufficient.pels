import type { PriceDataStore } from './priceDataStore';
import { getDebugEmitter } from '../logging/logger';
import type { PricePayloadKey } from './priceCacheStore';
import {
  getDateKeyInTimeZone,
  shiftDateKey,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { FLOW_PRICES_TODAY, FLOW_PRICES_TOMORROW } from '../utils/settingsKeys';
import {
  buildFlowEntries,
  getFlowPricePayload,
  getExpectedFlowHours,
  getMissingFlowHours,
  parseFlowPricePayloadInput,
  type FlowPricePayload,
  type FlowPricePeriod,
} from '../../packages/shared-domain/src/price/flowPriceUtils';

const emitPriceDebug = getDebugEmitter('price', 'price');

/**
 * Which source the line is about, for the debug record only — the helpers
 * themselves are source-agnostic and read every payload the same way.
 */
export type PriceSourceLabel = 'Flow prices' | 'Homey prices' | 'Power by the Hour prices';

type CombinedPayloadParams = {
  now: Date;
  timeZone: string;
  todayPayload: FlowPricePayload | null;
  tomorrowPayload: FlowPricePayload | null;
  label: PriceSourceLabel;
};

/**
 * The two stored day payloads as one ordered series of priced periods.
 *
 * Periods, not hours: a Homey Energy zone on the 15-minute market stores four
 * per hour, and the hour-shaped consumers get `toHourlyPrices` applied on top
 * (`PriceService.getCombinedHourlyPrices`). A payload from an hourly source
 * yields one 60-minute period per hour, as before.
 */
export const buildCombinedPricePeriodsFromPayloads = (params: CombinedPayloadParams): FlowPricePeriod[] => {
  const { now, timeZone, todayPayload, tomorrowPayload, label } = params;
  const todayKey = getDateKeyInTimeZone(now, timeZone);
  // Compare payloads by local calendar day instead of adding 24h to the current instant.
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const resolvePayload = (
    payload: FlowPricePayload | null,
    key: string,
  ): { entries: FlowPricePeriod[]; used: boolean } => {
    if (payload?.dateKey !== key) return { entries: [], used: false };
    return { entries: buildFlowEntries(payload, timeZone), used: true };
  };

  const todayResult = resolvePayload(todayPayload, todayKey);
  const useTomorrowAsToday = !todayResult.used && tomorrowPayload?.dateKey === todayKey;
  const todayEntries = useTomorrowAsToday && tomorrowPayload
    ? buildFlowEntries(tomorrowPayload, timeZone)
    : todayResult.entries;
  if (useTomorrowAsToday && tomorrowPayload) {
    emitPriceDebug({ event: 'price_tomorrow_used_as_today', priceSource: label, date: todayKey });
  }

  const tomorrowEntries = useTomorrowAsToday
    ? []
    : resolvePayload(tomorrowPayload, tomorrowKey).entries;

  return [...todayEntries, ...tomorrowEntries]
    .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());
};

export type FlowSlotChange =
  | { slot: 'today'; action: 'cleared'; from: string }
  | { slot: 'tomorrow'; action: 'cleared'; from: string }
  | { slot: 'tomorrow'; action: 'promoted_to_today'; from: string };

type PurgeStaleFlowSlotsParams = {
  now: Date;
  timeZone: string;
  todayPayload: FlowPricePayload | null;
  tomorrowPayload: FlowPricePayload | null;
};

export type PurgeStaleFlowSlotsResult = {
  todayPayload: FlowPricePayload | null;
  tomorrowPayload: FlowPricePayload | null;
  changes: FlowSlotChange[];
};

const resolveTomorrowChange = (
  tomorrowPayload: FlowPricePayload | null,
  tomorrowKey: string,
  canPromote: boolean,
): FlowSlotChange[] => {
  if (!tomorrowPayload) return [];
  if (canPromote) {
    return [{ slot: 'tomorrow', action: 'promoted_to_today', from: tomorrowPayload.dateKey }];
  }
  if (tomorrowPayload.dateKey !== tomorrowKey) {
    return [{ slot: 'tomorrow', action: 'cleared', from: tomorrowPayload.dateKey }];
  }
  return [];
};

// Rotates flow-price slots when the local date rolls over so a stale "tomorrow"
// payload (now dated today) is promoted into the today slot, and any payload
// dated outside its expected slot is cleared. Pure — caller persists the result.
export const purgeStaleFlowPriceSlots = (
  params: PurgeStaleFlowSlotsParams,
): PurgeStaleFlowSlotsResult => {
  const { now, timeZone, todayPayload, tomorrowPayload } = params;
  const todayKey = getDateKeyInTimeZone(now, timeZone);
  const tomorrowKey = shiftDateKey(todayKey, 1);

  const todayIsStale = todayPayload !== null && todayPayload.dateKey !== todayKey;
  const afterTodayClear: FlowPricePayload | null = todayIsStale ? null : todayPayload;

  const canPromoteTomorrow = tomorrowPayload !== null
    && tomorrowPayload.dateKey === todayKey
    && afterTodayClear === null;

  const tomorrowChange = resolveTomorrowChange(tomorrowPayload, tomorrowKey, canPromoteTomorrow);
  const todayChange: FlowSlotChange[] = todayIsStale && todayPayload
    ? [{ slot: 'today', action: 'cleared', from: todayPayload.dateKey }]
    : [];

  const nextToday = canPromoteTomorrow ? tomorrowPayload : afterTodayClear;
  const nextTomorrow = tomorrowChange.length > 0 ? null : tomorrowPayload;

  return {
    todayPayload: nextToday,
    tomorrowPayload: nextTomorrow,
    changes: [...todayChange, ...tomorrowChange],
  };
};

type StoreFlowPriceParams = {
  kind: 'today' | 'tomorrow';
  raw: unknown;
  timeZone: string;
  writeFlowPayload: (key: PricePayloadKey, payload: FlowPricePayload | null) => void;
  updateCombinedPrices: () => void;
};

export const storeFlowPriceData = (params: StoreFlowPriceParams): {
  dateKey: string;
  storedCount: number;
  missingHours: number[];
} => {
  const { kind, raw, timeZone, writeFlowPayload, updateCombinedPrices } = params;
  const todayKey = getDateKeyInTimeZone(new Date(), timeZone);
  const dateKey = kind === 'tomorrow' ? shiftDateKey(todayKey, 1) : todayKey;
  const parsed = parseFlowPricePayloadInput(raw, { dateKey, timeZone });
  const pricesByHour = parsed.pricesByHour;

  const payload: FlowPricePayload = {
    dateKey,
    pricesByHour,
    pricesBySlot: parsed.pricesBySlot,
    updatedAt: new Date().toISOString(),
  };

  const settingKey = kind === 'today' ? FLOW_PRICES_TODAY : FLOW_PRICES_TOMORROW;
  writeFlowPayload(settingKey, payload);

  const missingHours = getMissingFlowHours(pricesByHour, getExpectedFlowHours(dateKey, timeZone));
  if (missingHours.length > 0) {
    emitPriceDebug({
      event: 'flow_prices_missing_hours',
      date: dateKey,
      missingHourCount: missingHours.length,
      missingHours,
    });
  }

  updateCombinedPrices();

  return {
    dateKey,
    storedCount: parsed.pricesBySlot?.length ?? Object.keys(pricesByHour).length,
    missingHours,
  };
};

export function rotateFlowPriceSlots(
  store: PriceDataStore, now: Date, timeZone: string,
  todaySettingKey: PricePayloadKey, tomorrowSettingKey: PricePayloadKey, label: PriceSourceLabel,
): { todayPayload: FlowPricePayload | null; tomorrowPayload: FlowPricePayload | null } {
  const purge = purgeStaleFlowPriceSlots({
    now,
    timeZone,
    todayPayload: getFlowPricePayload(store.readFlowPayload(todaySettingKey)),
    tomorrowPayload: getFlowPricePayload(store.readFlowPayload(tomorrowSettingKey)),
  });
  purge.changes.forEach((change) => {
    emitPriceDebug({
      event: 'flow_price_slot_rotated', priceSource: label,
      slot: change.slot, action: change.action, from: change.from,
    });
  });
  if (purge.changes.some((c) => c.slot === 'today' || c.action === 'promoted_to_today')) {
    store.writeFlowPayload(todaySettingKey, purge.todayPayload);
  }
  if (purge.changes.some((c) => c.slot === 'tomorrow')) {
    store.writeFlowPayload(tomorrowSettingKey, purge.tomorrowPayload);
  }
  return { todayPayload: purge.todayPayload, tomorrowPayload: purge.tomorrowPayload };
}
