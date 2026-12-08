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
  usesReducedConsumptionTax: boolean;
};

export const CONSUMPTION_TAX_STANDARD_2026_EX_VAT = 7.13;
const CONSUMPTION_TAX_REDUCED_FROM_2026_EX_VAT = 0.60;
export const ELECTRICITY_SUPPORT_COVERAGE = 0.90;

const ELECTRICITY_SUPPORT_THRESHOLD_2026_EX_VAT = 77;
const ELECTRICITY_SUPPORT_THRESHOLD_2027_EX_VAT = 79;
const CONSUMPTION_TAX_STANDARD_2027_EX_VAT = 7.32;

const REDUCED_CONSUMPTION_TAX_COUNTIES = new Set(['55', '56']);

export const getConsumptionTaxRate = (countyCode: string, atMs: number): number => {
  if (REDUCED_CONSUMPTION_TAX_COUNTIES.has(countyCode)) return CONSUMPTION_TAX_REDUCED_FROM_2026_EX_VAT;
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

export const getRegionalPricingRules = (priceArea: string, countyCode: string, atMs: number): RegionalPricingRules => {
  const vatMultiplier = getVatMultiplier(priceArea);
  const consumptionTaxExVat = getConsumptionTaxRate(countyCode, atMs);
  const standardConsumptionTax = atMs >= NORWAY_2027_POLICY_EFFECTIVE_AT_MS
    ? CONSUMPTION_TAX_STANDARD_2027_EX_VAT
    : CONSUMPTION_TAX_STANDARD_2026_EX_VAT;
  const supportThresholdExVat = atMs >= NORWAY_2027_POLICY_EFFECTIVE_AT_MS
    ? ELECTRICITY_SUPPORT_THRESHOLD_2027_EX_VAT
    : ELECTRICITY_SUPPORT_THRESHOLD_2026_EX_VAT;
  return {
    vatMultiplier,
    consumptionTaxExVat,
    supportThresholdExVat,
    supportCoverage: ELECTRICITY_SUPPORT_COVERAGE,
    hasVat: vatMultiplier !== VAT_MULTIPLIER_EXEMPT,
    usesReducedConsumptionTax: consumptionTaxExVat !== standardConsumptionTax,
  };
};
