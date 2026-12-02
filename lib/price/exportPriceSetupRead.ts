import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import type { SettingsPort } from '../ports/homeyRuntime';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import {
  EXPORT_FIXED, EXPORT_PRICE_ENABLED, EXPORT_PRICE_SOURCE, EXPORT_SPOT_FACTOR,
} from '../../packages/shared-domain/src/settings/settingsKeys';
import { readExportPriceConfig } from './exportPrice';
import { readExportTerms, type MirroredExportTerms } from './homeyExportPrice';
import { usesHomeyExportTerms } from './homeyScheme';
import { usesPowerhourExportPrices } from './powerhourScheme';
import type { PriceScheme } from './priceTypes';

/**
 * The export price as PELS applies it, for diagnostics: whether one is on, and
 * which source prices it. A home's solar and battery plans weigh exported
 * energy at this price, so a report has to say it; whether the owner turned it
 * on cannot be told from a period's export price alone, because Homey's own
 * terms can equal the import price.
 *
 * `homey_energy` carries Homey's terms as PELS mirrored them (`null` before the
 * first mirror); `power_by_the_hour` takes the app's published feed-in price;
 * `manual` is the owner's share of spot and fixed amount. The source is the one
 * in effect on the price source PELS runs on, as the price build resolves it.
 */
export type ExportPriceSetup =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly source: 'homey_energy'; readonly terms: MirroredExportTerms | null }
  | { readonly enabled: true; readonly source: 'power_by_the_hour' }
  | {
    readonly enabled: true;
    readonly source: 'manual';
    readonly spotFactorPercent: number;
    readonly fixedInclVat: number;
  };

export type ExportPriceSetupRead =
  | { readonly state: 'resolved'; readonly setup: ExportPriceSetup }
  | { readonly state: 'unavailable' };

const EXPORT_PRICE_KEYS = [EXPORT_PRICE_ENABLED, EXPORT_PRICE_SOURCE, EXPORT_SPOT_FACTOR, EXPORT_FIXED] as const;

const finiteOr = (value: unknown, fallback: number): number => isFiniteNumber(value) ? value : fallback;

const resolveExportPriceSetup = (settings: SettingsPort, scheme: PriceScheme): ExportPriceSetupRead => {
  const keys = readSettingsKeyList(settings);
  if (keys.status !== 'resolved') return { state: 'unavailable' };
  const stored = new Map<string, unknown>(EXPORT_PRICE_KEYS.map((key) => [key, settings.get(key)]));
  // A listed key that reads back nothing or a malformed amount is not a resolved owner's choice.
  if (EXPORT_PRICE_KEYS.some((key) => keys.keys.includes(key) && stored.get(key) == null)) {
    return { state: 'unavailable' };
  }
  if ([EXPORT_SPOT_FACTOR, EXPORT_FIXED].some((key) => keys.keys.includes(key) && !isFiniteNumber(stored.get(key)))) {
    return { state: 'unavailable' };
  }
  if (stored.get(EXPORT_PRICE_ENABLED) !== true) return { state: 'resolved', setup: { enabled: false } };
  if (usesHomeyExportTerms(settings, scheme)) {
    const terms = readExportTerms(settings);
    if (terms.kind === 'suspect') return { state: 'unavailable' };
    return {
      state: 'resolved',
      setup: { enabled: true, source: 'homey_energy', terms: terms.kind === 'terms' ? terms.value : null },
    };
  }
  if (usesPowerhourExportPrices(settings, scheme)) {
    return { state: 'resolved', setup: { enabled: true, source: 'power_by_the_hour' } };
  }
  const config = readExportPriceConfig({
    getRaw: (key) => stored.get(key),
    getNumber: (key, fallback) => finiteOr(stored.get(key), fallback),
  });
  return {
    state: 'resolved',
    setup: {
      enabled: true, source: 'manual', spotFactorPercent: config.spotFactorPercent, fixedInclVat: config.fixedInclVat,
    },
  };
};

/** The export price in force on `scheme`; `unavailable` when a settings read missed. */
export const readExportPriceSetup = (settings: SettingsPort, scheme: PriceScheme): ExportPriceSetupRead => {
  try {
    return resolveExportPriceSetup(settings, scheme);
  } catch {
    return { state: 'unavailable' };
  }
};
