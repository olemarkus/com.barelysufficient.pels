import { describe, expect, it } from 'vitest';
import { getRegionalPricingRules, isConsumptionTaxExempt } from '../../lib/price/priceComponents';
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

    expect(getRegionalPricingRules('NO1', false, BEFORE_2027)).toMatchObject({
      consumptionTaxExVat: 7.13,
      supportThresholdExVat: 77,
    });
    expect(getRegionalPricingRules('NO1', false, FROM_2027)).toMatchObject({
      consumptionTaxExVat: 7.32,
      supportThresholdExVat: 79,
    });
  });

  it('charges an exempt home no consumption tax in either year', () => {
    expect(getRegionalPricingRules('NO4', true, BEFORE_2027).consumptionTaxExVat).toBe(0);
    expect(getRegionalPricingRules('NO4', true, FROM_2027)).toMatchObject({
      consumptionTaxExVat: 0,
      supportThresholdExVat: 79,
    });
  });

  it.each([
    ['Finnmark, from the county alone', '56', null, true],
    ['Karlsøy', '55', '5534', true],
    ['Lyngen', '55', '5536', true],
    ['Storfjord', '55', '5538', true],
    ['Kåfjord', '55', '5540', true],
    ['Skjervøy', '55', '5542', true],
    ['Nordreisa', '55', '5544', true],
    ['Kvænangen', '55', '5546', true],
    ['Tromsø', '55', '5501', false],
    ['Balsfjord', '55', '5532', false],
    ['Troms before the municipality is found', '55', null, false],
    ['another county, whatever municipality is saved', '18', '5544', false],
  ])('resolves the exemption for %s', (_place, county, municipality, exempt) => {
    expect(isConsumptionTaxExempt(county, municipality)).toBe(exempt);
  });
});
