import type {
  NorwayPriceModelSetting,
  NorwayPriceSetup,
  PriceSchemeSetting,
  SettingsUiPricesPayload,
  SwedenPriceSetup,
} from '../../../contracts/src/settingsUi/prices.ts';
import {
  getNorgesprisTarget, getVatMultiplier, VAT_MULTIPLIER_EXEMPT,
} from '../../../shared-domain/src/price/norwayPrice.ts';
import { getFlowPricePayload } from '../../../shared-domain/src/price/flowPriceUtils.ts';
import { getDateKeyInTimeZone, shiftDateKey } from '../../../shared-domain/src/utils/dateUtils.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import { normalizeCombinedPrices } from './combinedPrices.ts';
import { getHomeyTimezone } from './homey.ts';
import { gridCompanyNameOf } from './gridCompanies.ts';

/**
 * How far the owner has set up prices: which source PELS is pricing from, and
 * which of the values it prices with are the owner's and which PELS assumed.
 *
 * The page shows an assumed value as an assumption, never as a choice, and the
 * surfaces where price behaviour is turned on (Price-aware devices, a device's
 * Price-based control, the setup path) say whether prices are set up at all.
 * All of them read the runtime's `priceSetup` through here, so they agree.
 */

/** Why the source select shows what it does, when the owner never chose it. */
export type PriceSourceAssumption =
  | { kind: 'none' }
  | { kind: 'assumed'; reason: 'in_norway' | 'in_sweden' | 'outside_norway' | 'location_unknown' };

/**
 * The Norway settings PELS fills in for the owner, each with the value it
 * prices with, as the runtime reports it. `chosen` means there is nothing to
 * flag: the owner chose it. The grid company needs no entry: the page holds
 * the stored one, and an empty one is never a default PELS prices with.
 */
export type NorwayChoices =
  | { kind: 'unknown' }
  | { kind: 'resolved'; choices: Pick<NorwayPriceSetup, 'county' | 'pricingModel' | 'priceArea'> };

export const norgesprisTargetText = (norway: NorwayChoices, atMs = Date.now()): string => {
  if (norway.kind === 'unknown') return 'Your price area determines whether VAT applies to the fixed spot price.';
  const area = norway.choices.priceArea;
  const vat = getVatMultiplier(area.value);
  const tax = vat === VAT_MULTIPLIER_EXEMPT ? 'VAT exempt' : 'including VAT';
  const rate = `${getNorgesprisTarget(vat, atMs)} øre/kWh (${tax})`;
  return area.chosen
    ? `The fixed spot price in ${area.value} is ${rate}.`
    : `Until you choose your price area, PELS uses ${area.value}, where the fixed spot price is ${rate}.`;
};

export type ResolvedPriceSetupStatus = { state: 'complete' | 'open'; summary: string };

export type PriceSetupStatus = { state: 'unavailable' } | ResolvedPriceSetupStatus;

/**
 * Only when the read describes the source the page shows: right after the owner
 * picks a source the cached read can still describe the one before.
 */
export const resolvePriceSourceAssumption = (
  read: SettingsUiPricesPayload['priceSetup'],
  shownScheme: PriceSchemeSetting,
): PriceSourceAssumption => {
  if (read.state !== 'resolved' || read.setup.source.scheme !== shownScheme) return { kind: 'none' };
  const { basis } = read.setup.source;
  if (basis.kind === 'chosen') return { kind: 'none' };
  if (basis.kind === 'default') return { kind: 'assumed', reason: 'location_unknown' };
  if (basis.country === 'NO') return { kind: 'assumed', reason: 'in_norway' };
  if (basis.country === 'SE') return { kind: 'assumed', reason: 'in_sweden' };
  return { kind: 'assumed', reason: 'outside_norway' };
};

/** `unknown` without the read: the page then claims nothing it does not know. */
export const resolveNorwayChoices = (read: SettingsUiPricesPayload['priceSetup']): NorwayChoices => {
  if (read.state !== 'resolved') return { kind: 'unknown' };
  const { county, pricingModel, priceArea } = read.setup.norway;
  return { kind: 'resolved', choices: { county, pricingModel, priceArea } };
};

/**
 * Whether a payload-fed source has given PELS prices for today or tomorrow.
 * PELS keeps the days it last read, so a day left from a stopped source does
 * not count as configured prices.
 */
const hasCurrentPriceDay = (days: readonly unknown[]): boolean => {
  const todayKey = getDateKeyInTimeZone(new Date(), getHomeyTimezone());
  const current = new Set([todayKey, shiftDateKey(todayKey, 1)]);
  return days.some((raw) => {
    const day = getFlowPricePayload(raw);
    return day !== null && current.has(day.dateKey);
  });
};

export const homeyEnergyHasPrices = (
  payload: Pick<SettingsUiPricesPayload, 'homeyToday' | 'homeyTomorrow'>,
): boolean => hasCurrentPriceDay([payload.homeyToday, payload.homeyTomorrow]);

/** A transient source-day read can leave the runtime serving its accepted Flow prices. */
const hasRetainedFlowPrices = (combined: unknown): boolean => {
  if (!isUnknownRecord(combined) || combined.priceScheme !== 'flow') return false;
  const timeZone = getHomeyTimezone();
  const todayKey = getDateKeyInTimeZone(new Date(), timeZone);
  const current = new Set([todayKey, shiftDateKey(todayKey, 1)]);
  return normalizeCombinedPrices(combined).some(({ startsAt }) => {
    const date = new Date(startsAt);
    return Number.isFinite(date.getTime()) && current.has(getDateKeyInTimeZone(date, timeZone));
  });
};

export const NORWAY_PRICE_MODEL_NAMES: Record<NorwayPriceModelSetting, string> = {
  stromstotte: 'Strømstøtte',
  norgespris: 'Norgespris',
};

const gridCompanyName = (organizationNumber: string): string => (
  gridCompanyNameOf(organizationNumber) ?? 'your grid company'
);

const joinAnd = (items: string[]): string => (
  items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
);

const resolveNorwayStatus = (norway: NorwayPriceSetup): PriceSetupStatus => {
  const { gridCompany, priceArea, pricingModel } = norway;
  const model = NORWAY_PRICE_MODEL_NAMES[pricingModel.value];
  if (gridCompany.kind === 'chosen' && priceArea.chosen && pricingModel.chosen) {
    return {
      state: 'complete',
      summary: `Norway · ${gridCompanyName(gridCompany.organizationNumber)} · ${priceArea.value} · ${model}`,
    };
  }
  const lead = gridCompany.kind === 'chosen'
    ? `Norway · ${gridCompanyName(gridCompany.organizationNumber)}`
    : 'Norway, without your grid tariff';
  const assumed = [
    ...(priceArea.chosen ? [] : [priceArea.value]),
    ...(pricingModel.chosen ? [] : [model]),
  ];
  const tail = assumed.length > 0
    ? `PELS uses ${joinAnd(assumed)} until you choose.`
    : 'Choose your grid company to include it.';
  return { state: 'open', summary: `${lead}. ${tail}` };
};

const SOURCE_NAMES: Record<Exclude<PriceSchemeSetting, 'norway' | 'sweden'>, string> = {
  homey: 'Homey Energy',
  flow: 'Flow',
  powerhour: 'Power by the Hour',
};

/**
 * Prices are set up when the owner chose the source and the source can price
 * the home: on Norway's own source that takes the grid company, the price area
 * and the pricing model. The other sources must have given PELS prices for
 * today or tomorrow, with a supported price setup on Homey Energy.
 */
export const NORGESPRIS_METER_REQUIRED = 'Norgespris needs measured monthly usage to apply its cap. '
  + 'Choose another price source or connect a whole-home meter.';

export const priceRequiresMonthlyUsage = (read: SettingsUiPricesPayload['priceSetup']): boolean => (
  read.state === 'resolved' && 'unavailableReason' in read.setup
  && read.setup.unavailableReason === 'monthly_usage_required'
);

const resolveNorwaySourceStatus = (norway: NorwayPriceSetup, chosen: boolean): PriceSetupStatus => {
  const status = resolveNorwayStatus(norway);
  return status.state === 'complete' && !chosen
    ? { state: 'open', summary: 'PELS uses the Norway source until you choose one.' } : status;
};

const SWEDEN_PRICE_STATUS_TEXT: Record<SwedenPriceSetup['status']['kind'], string> = {
  area_missing: 'Choose your Swedish price area.',
  tariff_missing: 'Choose your grid company and tariff to include grid charges in your prices.',
  tariff_loading: 'Your grid tariff is unavailable. Retry tariffs in Electricity prices.',
  tariff_removed: 'Your saved grid tariff is no longer listed. Choose another tariff.',
  tariff_uncovered: 'Your grid tariff has no usable prices for this period. Review your tariff.',
  spot_unavailable: 'Swedish spot prices are unavailable. Refresh prices to try again.',
  settings_unavailable: 'Could not read Swedish price settings. Refresh prices to try again.',
  ready: '',
};

export const swedenPriceStatusText = ({ status }: SwedenPriceSetup): string => SWEDEN_PRICE_STATUS_TEXT[status.kind];

export const swedenPriceSelectionSummary = ({ priceArea, tariff }: SwedenPriceSetup): string => (
  ['Sweden', priceArea, tariff?.tariffName].filter(Boolean).join(' · ')
);

const resolveSwedenPriceStatus = (sweden: SwedenPriceSetup | undefined): PriceSetupStatus => {
  if (!sweden) return { state: 'unavailable' };
  return sweden.status.kind === 'ready'
    ? { state: 'complete', summary: swedenPriceSelectionSummary(sweden) }
    : { state: 'open', summary: swedenPriceStatusText(sweden) };
};

export const resolvePriceSetupStatus = (
  payload: Pick<
    SettingsUiPricesPayload,
    'priceSetup' | 'homeyToday' | 'homeyTomorrow' | 'homeyPriceFormula'
    | 'powerhourToday' | 'powerhourTomorrow' | 'flowToday' | 'flowTomorrow' | 'combinedPrices'
  >,
): PriceSetupStatus => {
  const read = payload.priceSetup;
  if (read.state !== 'resolved') return { state: 'unavailable' };
  if (priceRequiresMonthlyUsage(read)) return { state: 'open', summary: NORGESPRIS_METER_REQUIRED };
  const { source, norway } = read.setup;
  if (source.scheme === 'norway') return resolveNorwaySourceStatus(norway, source.basis.kind === 'chosen');
  if (source.scheme === 'sweden') return resolveSwedenPriceStatus(read.setup.sweden);
  if (source.scheme === 'homey') {
    if (!homeyEnergyHasPrices(payload)) {
      return { state: 'open', summary: 'Homey Energy has no prices for your Homey.' };
    }
    // A price setup in Homey that PELS cannot work out pauses prices, whatever
    // Homey holds; Electricity prices says why.
    const formula = payload.homeyPriceFormula.kind;
    if (formula === 'unsupported' || formula === 'prices_nothing') {
      return { state: 'open', summary: 'PELS can’t use the price setup in Homey Energy.' };
    }
  }
  if (source.scheme === 'powerhour' && !hasCurrentPriceDay([payload.powerhourToday, payload.powerhourTomorrow])) {
    return { state: 'open', summary: 'Power by the Hour has no prices yet.' };
  }
  if (source.scheme === 'flow'
    && !hasCurrentPriceDay([payload.flowToday, payload.flowTomorrow])
    && !hasRetainedFlowPrices(payload.combinedPrices)) {
    return { state: 'open', summary: 'Send today’s or tomorrow’s prices through a Flow.' };
  }
  const name = SOURCE_NAMES[source.scheme];
  return source.basis.kind === 'chosen'
    ? { state: 'complete', summary: name }
    : { state: 'open', summary: `PELS uses ${name} until you choose a source.` };
};
