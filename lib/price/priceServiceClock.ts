import { resolveExportPriceInclVat } from './exportPrice';
import {
  resolvePriceLevelSchedule, type CurrentPriceSample, type PriceLevelBand, type PriceLevelSchedule,
} from './priceLevelUtils';
import { normalizeError } from '../utils/errorUtils';
import { getLogger } from '../logging/logger';
import type { CombinedPricePeriod, PriceScheme } from './priceTypes';
import type { SettingsPort } from '../ports/homeyRuntime';
import { readExportPriceSetup, type ExportPriceSetup } from './exportPriceSetupRead';
import { priceFromExportTerms } from './homeyExportPrice';
import { resolveHomeyPriceSeries } from './homeyPriceFormula';

const logger = getLogger('price/clock');

const currentPrices = (
  period: CombinedPricePeriod | null,
  setup: ExportPriceSetup | null,
  readUnit: () => string | null,
): CurrentPriceSample['prices'] => {
  if (!period) return null;
  let unit: string;
  try {
    unit = readUnit() ?? '';
  } catch (error) {
    logger.warn({ event: 'price_clock_unit_unavailable', err: normalizeError(error) });
    // A currency read failure must not stop level changes or the next boundary.
    return null;
  }
  let exportPrice: number | null = null;
  if (setup?.enabled) {
    exportPrice = setup.source === 'manual'
      ? resolveExportPriceInclVat({ ...period, config: setup }) ?? null
      : period.exportPrice ?? null;
  }
  return {
    importPrice: period.totalPrice,
    exportPrice,
    unit: unit && !unit.endsWith('/kWh') ? `${unit}/kWh` : unit,
  };
};

/**
 * Resolve export settings once, independently of the import clock. Homey
 * needs the raw spot and the import formula together to price feed-in.
 * Power by the Hour already publishes feed-in on the raw periods.
 */
export const buildPriceLevelSchedule = (
  series: CombinedPricePeriod[],
  band: PriceLevelBand,
  nowMs: number,
  scheme: PriceScheme,
  settings: SettingsPort,
  readUnit: () => string | null,
): PriceLevelSchedule => {
  const read = readExportPriceSetup(settings, scheme);
  const setup = read.state === 'resolved' ? read.setup : null;
  const priceExport = setup?.enabled && setup.source === 'homey_energy'
    ? (spot: number, price: number) => priceFromExportTerms(setup.terms, spot, price)
    : undefined;
  const periods = scheme === 'homey' ? resolveHomeyPriceSeries(series, settings, priceExport).periods : series;
  const { current, ...schedule } = resolvePriceLevelSchedule(periods, band, nowMs);
  return { ...schedule, prices: currentPrices(current, setup, readUnit) };
};
