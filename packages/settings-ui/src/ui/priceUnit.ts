// Shared price-unit resolution for chart axes and tooltips. Both the Budget
// chart and the Deadline-plan horizon chart format prices the same way so the
// user is never left guessing whether a value is øre or kr per kWh.

import type { CostDisplay } from './dailyBudgetCost.ts';

const NEUTRAL_PRICE_LABEL = 'Price';

const normalizeUnitWithKwh = (unit: string): string => (
  unit.toLowerCase().includes('/kwh') ? unit : `${unit}/kWh`
);

/**
 * Returns the axis/tooltip label for a price value already scaled to the
 * `display.unit` (i.e. divided by `display.divisor` when relevant). Falls
 * back to the neutral `Price` label when the source unit is missing, so
 * Flow / Homey payloads with placeholder units never get a misleading
 * Norwegian-specific label.
 */
export const resolvePriceUnitLabel = (display: CostDisplay): string => {
  const unit = display.unit.trim();
  if (!unit) return NEUTRAL_PRICE_LABEL;
  return normalizeUnitWithKwh(unit);
};

/**
 * The unit printed after a price number in a sentence, readout or axis tick.
 * Empty when the source has no unit: the neutral `Price` label names an axis,
 * and after a number it read as a unit (`0.20 Price`).
 */
export const resolveInlinePriceUnit = (display: CostDisplay): string => (
  display.unit.trim() ? resolvePriceUnitLabel(display) : ''
);

/** `0.20 kr/kWh`, or the bare `0.20` when there is no unit. */
export const withInlinePriceUnit = (value: string, unit: string): string => (
  unit ? `${value} ${unit}` : value
);

/** The number {@link formatScaledPriceValue} shows, without its unit. */
export const formatScaledPriceNumber = (rawPrice: number, display: CostDisplay): string => {
  const scaledValue = rawPrice / Math.max(1, display.divisor);
  return (Math.abs(scaledValue) < 0.005 ? 0 : scaledValue).toFixed(2);
};

/**
 * Format a RAW per-hour price (e.g. an øre value from the price store) as a
 * display string scaled through the {@link CostDisplay} divisor (øre → kr ÷ 100),
 * e.g. `0.34 kr/kWh`. Signed values pass through unclamped (a negative export
 * price = the home pays to export). Sub-half-cent magnitudes snap to zero so a
 * tiny negative never renders as `-0.00`. Flow/Homey payloads with a blank
 * display unit render the bare number, mirroring the tooltip's unit-less
 * fallback. Shared by the Budget hero "Export price now" subline and the
 * Electricity-prices "Right now" export row so the two never drift.
 */
export const formatScaledPriceValue = (rawPrice: number, display: CostDisplay): string => {
  const scaled = formatScaledPriceNumber(rawPrice, display);
  return display.unit.trim() ? `${scaled} ${resolvePriceUnitLabel(display)}` : scaled;
};

type CombinedPricesUnitFields = {
  priceScheme?: unknown;
  priceUnit?: unknown;
};

/**
 * Derives the same {@link CostDisplay} from the raw `combinedPrices` payload
 * that `dailyBudget.ts` uses. Deadline-plan rendering reuses this so its
 * tooltips and axis labels stay aligned with the Budget chart.
 */
export const resolveCostDisplayFromCombinedPrices = (combinedPrices: unknown): CostDisplay => {
  if (!combinedPrices || typeof combinedPrices !== 'object') {
    return { unit: 'kr', divisor: 100 };
  }
  const { priceScheme, priceUnit } = combinedPrices as CombinedPricesUnitFields;
  if (priceScheme === 'sweden' || priceScheme === 'flow' || priceScheme === 'homey' || priceScheme === 'powerhour') {
    const unit = typeof priceUnit === 'string' && priceUnit !== 'price units' ? priceUnit : '';
    return { unit, divisor: 1 };
  }
  return { unit: 'kr', divisor: 100 };
};
