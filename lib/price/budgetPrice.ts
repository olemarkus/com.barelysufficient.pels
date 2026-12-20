// Planning price (`budgetPrice`) — where import and export meet, as inputs.
//
// For a prosumer, the cost of consuming in an hour is not the grid import price
// alone: up to the forecast solar surplus, consuming merely forgoes the (low/
// negative) export price, so flexible load should shift toward hours where
// self-consuming your own solar is cheapest. `budgetPrice` is that single per-hour
// planning signal — a coverage-weighted blend of the export price (for the surplus
// band) and the import price (above it). It is DERIVED from `total` + `exportPrice`
// + the injected forecast surplus; it never feeds money/receipts (those stay on
// `total`). When no surplus is forecast it is left unset (≡ total), so non-prosumer
// behaviour is byte-identical.

import { getHourStartInTimeZone } from '../utils/hourBuckets';
import type { CombinedPriceFields } from './priceTypes';
import type { PowerLimitSettings } from '../../packages/contracts/src/capacitySettings';
import { configuredPowerCeiling, gridImportCeilingKw } from '../../packages/shared-domain/src/settings/powerLimits';

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value));

const isPositiveFinite = (value: number | undefined): value is number => (
  typeof value === 'number' && Number.isFinite(value) && value > 0
);

/**
 * Coverage-weighted planning price for one hour, or `undefined` when it should fall
 * back to `total` (no export price, no trusted surplus, or no flexible appetite).
 * `coverage = clamp(surplus / expectedManagedDraw, 0, 1)` — a smooth gradient that
 * spreads load rather than over-pulling everything into thin-surplus hours.
 */
export const resolveBudgetPrice = (params: {
  totalPrice: number;
  exportPrice: number | undefined;
  surplusKwh: number | undefined;
  expectedManagedDrawKwh: number;
}): number | undefined => {
  const { totalPrice, exportPrice, surplusKwh, expectedManagedDrawKwh } = params;
  if (typeof exportPrice !== 'number' || !Number.isFinite(exportPrice)) return undefined;
  if (!isPositiveFinite(surplusKwh) || !isPositiveFinite(expectedManagedDrawKwh)) return undefined;
  const coverage = clampUnit(surplusKwh / expectedManagedDrawKwh);
  const blended = coverage * exportPrice + (1 - coverage) * totalPrice;
  return Number.isFinite(blended) ? blended : undefined;
};

/**
 * Resolve the planning price for one entry: the finite `budgetPrice` when the
 * producer derived one, else the import `total`. The single fallback rule every
 * planning consumer (daily-budget shaping, smart-task horizons) applies, so an
 * absent `budgetPrice` is byte-identical to planning on `total`. The price levels
 * and the lowest-price Flow cards are not consumers: they read the import price.
 * Boundary-safe for persisted payloads: a present but non-finite `budgetPrice`
 * (junk write) falls back to the total. Never used for money/receipts (those
 * stay on `total`), and never clamped — a `<= 0` planning price is legal
 * (self-consuming surplus can be cheaper than free).
 */
export const resolvePlanningPrice = (budgetPrice: number | undefined, totalPrice: number): number => (
  typeof budgetPrice === 'number' && Number.isFinite(budgetPrice) ? budgetPrice : totalPrice
);

/**
 * Stable estimate of the hour's flexible (managed) appetite (kWh), the blend
 * denominator: the lower enabled power limit as configured
 * (`configuredPowerCeiling`), the most a managed home could pull in an hour. A
 * conservative, stable estimate that keeps the blend near `total`; with only
 * Capacity limit on it is the hard cap, as it always was.
 *
 * With no power limit enabled the saved hard cap value stays the estimate. Here
 * it sizes an appetite, it limits nothing: the blend only weighs forecast surplus
 * against it. Dropping the estimate would drive the coverage to zero and lose the
 * solar-aware planning price for exactly the homes that turn both limits off
 * (no capacity tariff, often solar), which planned with it before the switches
 * existed.
 */
/** The power owner supplies the selected tariff's effective hard-target read,
 * not a planning margin or a held monthly peak. */
type BudgetPricePowerLimitSettings = PowerLimitSettings & {
  tariffSchedule?: { at(atMs: number): number; fingerprint: string };
};

export const resolveExpectedManagedDrawKwh = (
  settings: BudgetPricePowerLimitSettings, atMs = Date.now(),
): number => {
  const configured = settings.tariffSchedule
    ? { ...settings, limitKw: settings.tariffSchedule.at(atMs) }
    : settings;
  return configuredPowerCeiling(configured, atMs)?.kw ?? settings.limitKw;
};

/** Per-hour inputs the blend needs beyond the price entry itself. */
export type BudgetPriceInputs = {
  /** Forecast self-consumable solar surplus for the hour CONTAINING `instantMs` (kWh). */
  getSurplusKwh: (instantMs: number) => number | undefined;
  /**
   * The live power-limit settings, read on every apply so a runtime limit change
   * is reflected, not frozen at boot. The appetite is resolved from them here
   * (`resolveExpectedManagedDrawKwh`), not in the wiring.
   */
  getPowerLimitSettings: () => BudgetPricePowerLimitSettings;
};

/**
 * Layer the planning price onto a combined price series, scheme-independently
 * (it reads only `total` + `exportPrice` off each entry). No-op (returns the input
 * untouched) when there is no flexible appetite, keeping non-prosumer behaviour
 * byte-identical.
 *
 * The forecast surplus is an hourly figure, so each entry asks for the hour it
 * starts in — identity for an hourly entry, and the containing hour for a
 * quarter. Nothing is scaled down to the quarter, and nothing should be: the
 * blend weighs surplus against the flexible appetite, and over a quarter of an
 * hour both are a quarter of their hourly selves, so the coverage — and
 * therefore the planning price — is the same number either way. Scaling one
 * without the other is what would be wrong.
 */
export const applyBudgetPrices = <T extends CombinedPriceFields>(
  prices: T[],
  inputs: BudgetPriceInputs | undefined,
  timeZone: string,
): T[] => {
  if (!inputs) return prices;
  const powerLimits = inputs.getPowerLimitSettings();
  if (!powerLimits.tariffSchedule && !powerLimits.monthlyCapacityChoice
    && !isPositiveFinite(resolveExpectedManagedDrawKwh(powerLimits))) return prices;
  return prices.map((entry) => {
    const startsAtMs = Date.parse(entry.startsAt);
    if (!Number.isFinite(startsAtMs)) return entry;
    const expectedManagedDrawKwh = resolveExpectedManagedDrawKwh(powerLimits, startsAtMs);
    if (!isPositiveFinite(expectedManagedDrawKwh)) return entry;
    const surplusKwh = Number.isFinite(startsAtMs)
      ? inputs.getSurplusKwh(getHourStartInTimeZone(new Date(startsAtMs), timeZone))
      : undefined;
    const budgetPrice = resolveBudgetPrice({
      totalPrice: entry.totalPrice,
      exportPrice: entry.exportPrice,
      surplusKwh,
      expectedManagedDrawKwh,
    });
    return typeof budgetPrice === 'number' ? { ...entry, budgetPrice } : entry;
  });
};

/**
 * The hours whose forecast surplus {@link applyBudgetPrices} can turn into a
 * planning price for `prices`: the hour each entry with an export price starts
 * in. An entry without one keeps its import price whatever the surplus.
 */
export const resolveBudgetPricedHours = (
  prices: ReadonlyArray<Readonly<CombinedPriceFields>>,
  timeZone: string,
): number[] => {
  const hoursMs = new Set<number>();
  for (const { startsAt, exportPrice } of prices) {
    const startsAtMs = Date.parse(startsAt);
    if (typeof exportPrice !== 'number' || !Number.isFinite(exportPrice) || !Number.isFinite(startsAtMs)) continue;
    hoursMs.add(getHourStartInTimeZone(new Date(startsAtMs), timeZone));
  }
  return [...hoursMs];
};

/**
 * What {@link applyBudgetPrices} reads from `inputs` to price those hours, so
 * a holder of a planning series can tell whether a rebuild would differ: the
 * flexible appetite, then each hour's surplus. Nothing without inputs, and the
 * appetite alone when it rules the planning price out.
 */
export const readBudgetPriceInputs = (
  hoursMs: readonly number[],
  inputs: BudgetPriceInputs | undefined,
): unknown[] => {
  if (!inputs) return [];
  const powerLimits = inputs.getPowerLimitSettings();
  if (powerLimits.tariffSchedule) {
    // Compare the selected calendar itself and the configured appetite inputs,
    // plus every priced hour's surplus. An already-known current-time boundary
    // must not change this key, but a future calendar revision must.
    return [
      powerLimits.tariffSchedule.fingerprint, powerLimits.capacityEnabled,
      powerLimits.limitKw, gridImportCeilingKw(powerLimits.gridImportCeiling),
      ...hoursMs.map((hourMs) => inputs.getSurplusKwh(hourMs)),
    ];
  }
  const expectedManagedDrawKwh = resolveExpectedManagedDrawKwh(powerLimits);
  if (!powerLimits.monthlyCapacityChoice) {
    if (!isPositiveFinite(expectedManagedDrawKwh)) return [expectedManagedDrawKwh];
    return [expectedManagedDrawKwh, ...hoursMs.map((hourMs) => inputs.getSurplusKwh(hourMs))];
  }
  return [expectedManagedDrawKwh, ...hoursMs.flatMap((hourMs) => [
    resolveExpectedManagedDrawKwh(powerLimits, hourMs), inputs.getSurplusKwh(hourMs),
  ])];
};
