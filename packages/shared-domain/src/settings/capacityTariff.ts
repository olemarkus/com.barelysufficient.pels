import type {
  ActiveCapacityTariffSelection, CapacityTariffSelection,
} from '../../../contracts/src/capacityTariff';
import { isFiniteNumber } from '../numberGuards';
import { isUnknownRecord } from '../recordGuards';

export const isTariffCompanyOrgNo = (value: unknown): value is string => (
  typeof value === 'string' && /^\d{6}-\d{4}$/.test(value)
);

/** Missing/malformed settings do not constitute a new selection. */
export const resolveCapacityTariffSelection = (raw: unknown): CapacityTariffSelection | null => {
  if (!isUnknownRecord(raw)) return null;
  const { kind, companyOrgNo, tariffName, peakLimitKw } = raw;
  if (kind === 'none') return { kind };
  if (kind !== 'peakHours' || !isTariffCompanyOrgNo(companyOrgNo)
    || typeof tariffName !== 'string' || tariffName.trim().length === 0 || tariffName.length > 300
    || !isFiniteNumber(peakLimitKw) || peakLimitKw <= 0 || peakLimitKw > 1000) return null;
  return { kind, companyOrgNo, tariffName, peakLimitKw };
};

/** The lower target applies during peak hours and wherever coverage is missing. */
export const peakHoursTargetKw = (
  ordinaryTargetKw: number, selection: ActiveCapacityTariffSelection,
): number => Math.min(ordinaryTargetKw, selection.peakLimitKw);
