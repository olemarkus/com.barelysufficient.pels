import { priceRateLabelToAmountUnit } from '../price/priceUnitLabel';
import { isUnknownRecord } from '../recordGuards';

type ManualEvChargingSessionSmoothing = {
  maxExtraCostPerBreak: number;
  priceUnit?: string;
};

export type EvChargingSessionSmoothingPreference = true | ManualEvChargingSessionSmoothing;

/** Charger opt-ins; an absent entry prefers the ordinary cheapest schedule. */
export type EvChargingSessionSmoothingSettings = Record<string, EvChargingSessionSmoothingPreference>;

const isPreference = (entry: unknown): entry is EvChargingSessionSmoothingPreference => (
  entry === true || (isUnknownRecord(entry)
    && typeof entry.maxExtraCostPerBreak === 'number'
    && Number.isFinite(entry.maxExtraCostPerBreak)
    && entry.maxExtraCostPerBreak >= 0
    && (entry.priceUnit === undefined || (typeof entry.priceUnit === 'string' && entry.priceUnit.trim() !== '')))
);

/** Resolve healthy opt-ins independently; malformed siblings grant no preference. */
export const normalizeEvChargingSessionSmoothingSettings = (value: unknown): EvChargingSessionSmoothingSettings => (
  isUnknownRecord(value)
    ? Object.fromEntries(Object.entries(value).filter(
      (pair): pair is [string, EvChargingSessionSmoothingPreference] => isPreference(pair[1]),
    ))
    : {}
);

/** A complete fresh map is required before a browser may merge and save one charger. */
export const isEvChargingSessionSmoothingSettings = (
  value: unknown,
): value is Record<string, EvChargingSessionSmoothingPreference | false> => (
  isUnknownRecord(value) && Object.values(value).every((entry) => entry === false || isPreference(entry))
);

const moneyUnit = (label: string): string => {
  const unit = priceRateLabelToAmountUnit(label).toLowerCase();
  if (unit === 'price units') return '';
  return unit === '€' ? 'eur' : unit;
};
const isKroner = (unit: string): boolean => unit === 'kr' || unit === 'nok';

/** No compatible money unit means the saved opt-in uses Automatic. */
export const resolveEvChargingManualAllowance = (
  preference: EvChargingSessionSmoothingPreference | undefined,
  activePriceUnit: string,
): number | undefined => {
  if (!preference || preference === true || preference.priceUnit === undefined) return undefined;
  const from = moneyUnit(preference.priceUnit);
  const to = moneyUnit(activePriceUnit);
  if (!from || !to) return undefined;
  const amount = preference.maxExtraCostPerBreak;
  if (from === to || (isKroner(from) && isKroner(to))) return amount;
  if (from === 'øre' && isKroner(to)) return amount / 100;
  if (isKroner(from) && to === 'øre') {
    const converted = amount * 100;
    return Number.isFinite(converted) ? converted : undefined;
  }
  return undefined;
};
