import type { SettingsUiPricesPayload } from '../../../contracts/src/settingsUi/prices.ts';
import { normalizeCombinedPrices } from './combinedPrices.ts';
import { resolveCostDisplayFromCombinedPrices, resolveInlinePriceUnit } from './priceUnit.ts';

// The cheapest upcoming hour, so the owner can pick a good moment for a heavy
// appliance. The formatter takes the unit and clock renderer from its caller and
// stays scheme-agnostic; `readCheapestUpcomingHour` owns the payload and its age.

export type CheapestUpcomingHourInput = {
  hours: ReadonlyArray<{ startsAtMs: number; price: number }>;
  nowMs: number;
  // How far ahead to look. Defaults to 18h so "tonight" and "tomorrow morning"
  // are both eligible without dragging in next-week noise.
  horizonMs?: number;
  unitLabel: string;
  // Divisor to scale a raw per-hour price into the display unit (øre → kr ÷ 100),
  // matching the CostDisplay the smart-task and Budget price surfaces use, so
  // the Overview reads `0.32 kr/kWh` — the same unit as those adjacent
  // tabs — instead of a lone `32 øre/kWh`. Defaults to 1 (Flow/Homey neutral
  // units, which are already in display scale).
  divisor?: number;
  // Locale-formatted clock time renderer (`02:00`). Pulled out for testability
  // — the production caller passes the settings-UI locale formatter.
  formatClockTime: (timestampMs: number) => string;
};

const DEFAULT_HORIZON_MS = 18 * 60 * 60 * 1000;

const formatPriceForSubline = (displayPrice: number, unitLabel: string): string => {
  // Whole-number øre stay integer-friendly; everything else (the scaled
  // "kr/kWh" the caller now passes for Nordpool, or a Flow/Homey unit) gets two
  // decimals to match the standard pricing convention used across the rest of
  // the UI — "0.32 kr/kWh". Takes the already-rounded display price from
  // `toDisplayPrice` so the rendered number is definitionally the one hour
  // selection compared — and a negative price that rounds to zero prints
  // "0.00", never "-0.00" (both template coercion and toFixed drop the sign
  // of -0).
  if (unitLabel.toLowerCase().startsWith('øre')) {
    return `${displayPrice} ${unitLabel}`;
  }
  return unitLabel ? `${displayPrice.toFixed(2)} ${unitLabel}` : displayPrice.toFixed(2);
};

// Rounds a raw per-hour price to the precision the subline actually displays
// (whole øre, or two decimals for scaled kr / Flow units). Hour selection
// compares at this precision so a sub-display difference — e.g. the 1e-14 øre
// float residue Norgespris adjustment arithmetic leaves on an otherwise flat
// band — can never make a later hour beat an earlier one that renders the
// same price.
const toDisplayPrice = (
  price: number,
  unitLabel: string,
  divisor: number,
): number => {
  const scaled = price / divisor;
  if (unitLabel.toLowerCase().startsWith('øre')) {
    return Math.round(scaled);
  }
  return Number(scaled.toFixed(2));
};

export const formatCheapestUpcomingHour = (
  input: CheapestUpcomingHourInput,
): string | null => {
  const horizonMs = input.horizonMs ?? DEFAULT_HORIZON_MS;
  const windowEnd = input.nowMs + horizonMs;
  const upcoming = input.hours.filter((hour) => (
    hour.startsAtMs > input.nowMs && hour.startsAtMs <= windowEnd
  ));
  if (upcoming.length === 0) return null;
  const divisor = Math.max(1, input.divisor ?? 1);
  const cheapest = upcoming.reduce((best, hour) => {
    const hourPrice = toDisplayPrice(hour.price, input.unitLabel, divisor);
    const bestPrice = toDisplayPrice(best.price, input.unitLabel, divisor);
    if (hourPrice < bestPrice) return hour;
    if (hourPrice === bestPrice && hour.startsAtMs < best.startsAtMs) return hour;
    return best;
  });
  const clockText = input.formatClockTime(cheapest.startsAtMs);
  const displayPrice = toDisplayPrice(cheapest.price, input.unitLabel, divisor);
  const priceText = formatPriceForSubline(displayPrice, input.unitLabel);
  return `${clockText}, ${priceText}`;
};

// Format an upcoming-hour timestamp in the user's locale, 24h clock — matches
// the dayViewChart x-axis convention used elsewhere in the settings UI.
const formatClockTimeShort = (timestampMs: number): string => {
  const date = new Date(timestampMs);
  const h = date.getHours().toString().padStart(2, '0');
  const m = date.getMinutes().toString().padStart(2, '0');
  return `${h}:${m}`;
};

const STALE_PRICE_AGE_MS = 6 * 60 * 60 * 1000;

/** The cheapest hour ahead as the Overview shows it, or `null` without fresh prices. */
export const readCheapestUpcomingHour = (
  prices: SettingsUiPricesPayload | null | undefined,
  nowMs: number,
): string | null => {
  if (!prices) return null;
  const combined = prices.combinedPrices;
  if (!combined || typeof combined !== 'object') return null;
  // The combined-prices payload shape lives in
  // `packages/settings-ui/src/ui/combinedPrices.ts` so the horizon chart
  // (`deadlinePlanData.ts`) and the Overview agree on which
  // entries are valid.
  const hours = normalizeCombinedPrices(combined)
    .flatMap((row) => {
      const startsAtMs = new Date(row.startsAt).getTime();
      return Number.isFinite(startsAtMs) ? [{ startsAtMs, price: row.total }] : [];
    });
  if (hours.length === 0) return null;
  // Stale-data gate: if even the latest entry is more than 6h in the past the
  // payload predates the current window and we should not anticipate from it.
  const latest = hours.reduce((best, hour) => (hour.startsAtMs > best ? hour.startsAtMs : best), 0);
  if (latest + STALE_PRICE_AGE_MS < nowMs) return null;
  // Scale to the same display unit the smart-task and Budget price surfaces use
  // (øre → kr ÷ divisor) so adjacent tabs never show the same magnitude in two
  // units — the Overview reads `0.32 kr/kWh`, not `32 øre/kWh`.
  const costDisplay = resolveCostDisplayFromCombinedPrices(combined);
  return formatCheapestUpcomingHour({
    hours,
    nowMs,
    unitLabel: resolveInlinePriceUnit(costDisplay),
    divisor: costDisplay.divisor,
    formatClockTime: formatClockTimeShort,
  });
};
