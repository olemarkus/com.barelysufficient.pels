import { describe, expect, it } from 'vitest';
import { getRegionalPricingRules } from '../../lib/price/priceComponents';
import {
  getNorgesprisTarget,
  VAT_MULTIPLIER_EXEMPT,
  VAT_MULTIPLIER_STANDARD,
} from '../../packages/shared-domain/src/price/norwayPrice';

const BEFORE_2027 = Date.parse('2026-12-31T22:59:59.999Z');
const FROM_2027 = Date.parse('2026-12-31T23:00:00.000Z');

describe('Norwegian electricity price policy by effective hour', () => {
  it('keeps 2026 rates through the last hour and changes rates at midnight in Norway', () => {
    expect(getNorgesprisTarget(VAT_MULTIPLIER_STANDARD, BEFORE_2027)).toBe(50);
    expect(getNorgesprisTarget(VAT_MULTIPLIER_STANDARD, FROM_2027)).toBe(56.25);
    expect(getNorgesprisTarget(VAT_MULTIPLIER_EXEMPT, BEFORE_2027)).toBe(40);
    expect(getNorgesprisTarget(VAT_MULTIPLIER_EXEMPT, FROM_2027)).toBe(45);

    expect(getRegionalPricingRules('NO1', '03', BEFORE_2027)).toMatchObject({
      consumptionTaxExVat: 7.13,
      supportThresholdExVat: 77,
    });
    expect(getRegionalPricingRules('NO1', '03', FROM_2027)).toMatchObject({
      consumptionTaxExVat: 7.32,
      supportThresholdExVat: 79,
    });
  });

  it('preserves the reduced Troms and Finnmark tax while updating the support threshold', () => {
    expect(getRegionalPricingRules('NO4', '55', BEFORE_2027).consumptionTaxExVat).toBe(0.60);
    expect(getRegionalPricingRules('NO4', '55', FROM_2027)).toMatchObject({
      consumptionTaxExVat: 0.60,
      supportThresholdExVat: 79,
      usesReducedConsumptionTax: true,
    });
  });
});
