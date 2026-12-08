import type { PriceSchemeSetting } from '../../../contracts/src/settingsUi/prices.js';

/** Spot-linked export can follow either native spot source. */
export const hasNativeSpot = (scheme: PriceSchemeSetting): boolean => scheme === 'norway' || scheme === 'sweden';

export type PriceSourceCurrencies = { previous?: string | null; next?: string | null };

/** A source switch across incompatible amount units requires a fresh amount. */
export const crossesPriceUnitBoundary = (
  previous: PriceSchemeSetting,
  next: PriceSchemeSetting,
  currencies: PriceSourceCurrencies = {},
): boolean => {
  if (previous === next) return false;
  if (previous === 'norway' || next === 'norway') return true;
  if (previous !== 'sweden' && next !== 'sweden') return false;
  const other = previous === 'sweden' ? currencies.next : currencies.previous;
  return other?.toUpperCase() !== 'SEK';
};

export type ExportSchemeChangePlan = 'none' | 'disable_export' | 'normalize_share';

export const resolveExportSchemeChangePlan = (
  previousScheme: PriceSchemeSetting,
  nextScheme: PriceSchemeSetting,
  exportPriceEnabled: boolean,
  exportSpotFactor: number,
  exportFixed: number,
  currencies?: PriceSourceCurrencies,
): ExportSchemeChangePlan => {
  if (!exportPriceEnabled) return 'none';
  if (crossesPriceUnitBoundary(previousScheme, nextScheme, currencies) && exportFixed !== 0) return 'disable_export';
  if (!hasNativeSpot(nextScheme) && exportSpotFactor !== 0) return 'normalize_share';
  return 'none';
};
