import { describe, expect, it } from 'vitest';
import {
  isEvChargingSessionSmoothingSettings,
  normalizeEvChargingSessionSmoothingSettings,
  resolveEvChargingManualAllowance,
} from '../../packages/shared-domain/src/settings/evChargingSessionSmoothing';

describe('charging continuity settings', () => {
  it('resolves legacy and manual opt-ins independently of invalid entries', () => {
    const manual = { maxExtraCostPerBreak: 0, priceUnit: 'kr' };
    const amountOnly = { maxExtraCostPerBreak: 1 };
    const valid = { automatic: true, manual, amountOnly, off: false };
    expect(isEvChargingSessionSmoothingSettings(valid)).toBe(true);
    const raw = {
      ...valid,
      badAmount: { maxExtraCostPerBreak: -1, priceUnit: 'kr' },
      infinity: { maxExtraCostPerBreak: Infinity, priceUnit: 'kr' },
      badUnit: { maxExtraCostPerBreak: 1, priceUnit: '  ' },
      wrongType: { maxExtraCostPerBreak: '0.2' },
    };
    expect(isEvChargingSessionSmoothingSettings(raw)).toBe(false);
    expect(normalizeEvChargingSessionSmoothingSettings(raw)).toEqual({
      automatic: true, manual, amountOnly,
    });
  });

  it('converts equivalent price units and uses Automatic after a currency change', () => {
    const manual = { maxExtraCostPerBreak: 0.25, priceUnit: 'kr' };
    expect(resolveEvChargingManualAllowance(manual, ' NOK ')).toBe(0.25);
    expect(resolveEvChargingManualAllowance(manual, 'øre/kWh')).toBe(25);
    expect(resolveEvChargingManualAllowance({ maxExtraCostPerBreak: 25, priceUnit: 'øre' }, 'kr')).toBe(0.25);
    expect(resolveEvChargingManualAllowance(manual, 'EUR/kWh')).toBeUndefined();
    expect(resolveEvChargingManualAllowance({ maxExtraCostPerBreak: 0.25, priceUnit: 'EUR' }, '€/kWh')).toBe(0.25);
    expect(resolveEvChargingManualAllowance({ maxExtraCostPerBreak: 0.25 }, 'kr')).toBeUndefined();
    expect(resolveEvChargingManualAllowance(true, 'kr')).toBeUndefined();
  });
});
