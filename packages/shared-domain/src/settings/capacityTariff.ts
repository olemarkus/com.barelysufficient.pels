import type { CapacityTariffSelection, GoteborgProductCode } from '../../../contracts/src/capacityTariff';
import { isFiniteNumber } from '../numberGuards';

export const GOTEBORG_PRODUCT_CEILINGS_KW: Readonly<Record<GoteborgProductCode, number>> = {
  GN6KW: 6,
  GN10KW: 10,
  GN14KW: 14,
  GN43KW: 43,
};

export const isGoteborgProductCode = (value: unknown): value is GoteborgProductCode => (
  typeof value === 'string' && Object.hasOwn(GOTEBORG_PRODUCT_CEILINGS_KW, value)
);

/** Missing/malformed settings do not constitute a new selection. */
export const resolveCapacityTariffSelection = (raw: unknown): CapacityTariffSelection | null => {
  if (typeof raw !== 'object' || raw === null || !('kind' in raw)) return null;
  if (raw.kind === 'none') return { kind: 'none' };
  if (raw.kind !== 'goteborg' || !('productCode' in raw) || !isGoteborgProductCode(raw.productCode)
    || !('chargeableLimitKw' in raw) || !isFiniteNumber(raw.chargeableLimitKw)
    || raw.chargeableLimitKw <= 0 || raw.chargeableLimitKw > 1000) return null;
  return { kind: 'goteborg', productCode: raw.productCode, chargeableLimitKw: raw.chargeableLimitKw };
};

/** The target during chargeable hours (and wherever coverage is missing). */
export const goteborgChargeableTargetKw = (
  ordinaryTargetKw: number,
  selection: Extract<CapacityTariffSelection, { kind: 'goteborg' }>,
): number => Math.min(
  ordinaryTargetKw, selection.chargeableLimitKw, GOTEBORG_PRODUCT_CEILINGS_KW[selection.productCode],
);
