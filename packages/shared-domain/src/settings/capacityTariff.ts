import type {
  ActiveCapacityTariffSelection, CapacityTariffSelection,
} from '../../../contracts/src/capacityTariff';
import { isFiniteNumber } from '../numberGuards';
import { isUnknownRecord } from '../recordGuards';

import { isTariffCompanyOrgNo } from './swedenPrice';

/** Missing/malformed settings do not constitute a new selection. */
export const resolveCapacityTariffSelection = (raw: unknown): CapacityTariffSelection | null => {
  if (!isUnknownRecord(raw)) return null;
  const { kind, peakLimitKw } = raw;
  if (kind === 'none') return { kind };
  if (kind !== 'peakHours' || !isFiniteNumber(peakLimitKw) || peakLimitKw <= 0 || peakLimitKw > 1000) return null;
  return { kind, peakLimitKw };
}

/** A resolved runtime policy carries the identity of the selected Swedish tariff. */
export const resolveActiveCapacityTariffSelection = (raw: unknown): ActiveCapacityTariffSelection | null => {
  if (!isUnknownRecord(raw)) return null;
  const selection = resolveCapacityTariffSelection(raw);
  const { companyOrgNo, tariffName } = raw;
  if (selection?.kind !== 'peakHours' || !isTariffCompanyOrgNo(companyOrgNo)
    || typeof tariffName !== 'string' || !tariffName.trim() || tariffName.length > 300) return null;
  return { ...selection, companyOrgNo, tariffName };
};

/** The lower target applies during peak hours and wherever coverage is missing. */
export const peakHoursTargetKw = (
  ordinaryTargetKw: number, selection: Pick<ActiveCapacityTariffSelection, 'peakLimitKw'>,
): number => Math.min(ordinaryTargetKw, selection.peakLimitKw);
