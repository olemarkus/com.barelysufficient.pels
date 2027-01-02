import {
  getVatMultiplier,
  NORWAY_2027_POLICY_EFFECTIVE_AT_MS,
  VAT_MULTIPLIER_EXEMPT,
} from '../../packages/shared-domain/src/price/norwayPrice';

export { VAT_MULTIPLIER_STANDARD } from '../../packages/shared-domain/src/price/norwayPrice';

export type RegionalPricingRules = {
  vatMultiplier: number;
  consumptionTaxExVat: number;
  supportThresholdExVat: number;
  supportCoverage: number;
  hasVat: boolean;
};

export const CONSUMPTION_TAX_STANDARD_2026_EX_VAT = 7.13;
export const ELECTRICITY_SUPPORT_COVERAGE = 0.90;

const ELECTRICITY_SUPPORT_THRESHOLD_2026_EX_VAT = 77;
const ELECTRICITY_SUPPORT_THRESHOLD_2027_EX_VAT = 79;
const CONSUMPTION_TAX_STANDARD_2027_EX_VAT = 7.32;

const FINNMARK = '56';
const TROMS = '55';

/** Karlsøy, Lyngen, Storfjord, Kåfjord, Skjervøy, Nordreisa and Kvænangen. */
const TAX_EXEMPT_TROMS_MUNICIPALITIES = new Set(['5534', '5536', '5538', '5540', '5542', '5544', '5546']);

/** Whether the county alone leaves the consumption tax open: only part of Troms is exempt. */
export const consumptionTaxNeedsMunicipality = (countyCode: string): boolean => countyCode === TROMS;

/**
 * Households and cabins in Finnmark and seven municipalities in Troms pay no
 * consumption tax. A Troms home whose municipality is not known pays the
 * standard rate, as most of the county does.
 */
export const isConsumptionTaxExempt = (countyCode: string, municipalityCode: string | null): boolean => (
  countyCode === FINNMARK
  || (countyCode === TROMS && municipalityCode !== null && TAX_EXEMPT_TROMS_MUNICIPALITIES.has(municipalityCode))
);

const getConsumptionTaxRate = (taxExempt: boolean, atMs: number): number => {
  if (taxExempt) return 0;
  return atMs >= NORWAY_2027_POLICY_EFFECTIVE_AT_MS
    ? CONSUMPTION_TAX_STANDARD_2027_EX_VAT
    : CONSUMPTION_TAX_STANDARD_2026_EX_VAT;
};

export const calculateElectricitySupport = (
  spotPriceExVat: number,
  thresholdExVat: number,
  coverage: number,
): number => (
  spotPriceExVat > thresholdExVat
    ? (spotPriceExVat - thresholdExVat) * coverage
    : 0
);

export const getRegionalPricingRules = (
  priceArea: string, consumptionTaxExempt: boolean, atMs: number,
): RegionalPricingRules => {
  const vatMultiplier = getVatMultiplier(priceArea);
  const supportThresholdExVat = atMs >= NORWAY_2027_POLICY_EFFECTIVE_AT_MS
    ? ELECTRICITY_SUPPORT_THRESHOLD_2027_EX_VAT
    : ELECTRICITY_SUPPORT_THRESHOLD_2026_EX_VAT;
  return {
    vatMultiplier,
    consumptionTaxExVat: getConsumptionTaxRate(consumptionTaxExempt, atMs),
    supportThresholdExVat,
    supportCoverage: ELECTRICITY_SUPPORT_COVERAGE,
    hasVat: vatMultiplier !== VAT_MULTIPLIER_EXEMPT,
  };
};
