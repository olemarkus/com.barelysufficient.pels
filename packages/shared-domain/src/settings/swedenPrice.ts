import type { SwedenPriceArea, SwedenTariffSelection } from '../../../contracts/src/settingsUi/prices.js';
import { isUnknownRecord } from '../recordGuards.js';

export type { SwedenPriceArea, SwedenTariffSelection };

export const SWEDEN_PRICE_AREAS = ['SE1', 'SE2', 'SE3', 'SE4'] as const;

export const isSwedenPriceArea = (raw: unknown): raw is SwedenPriceArea => (
  typeof raw === 'string' && SWEDEN_PRICE_AREAS.some((area) => area === raw)
);

export const isTariffCompanyOrgNo = (value: unknown): value is string => (
  typeof value === 'string' && /^\d{6}-\d{4}$/.test(value)
);

export const readSwedenTariffSelection = (raw: unknown): SwedenTariffSelection | null => {
  if (!isUnknownRecord(raw)) return null;
  const { companyOrgNo, tariffName } = raw;
  if (!isTariffCompanyOrgNo(companyOrgNo)) return null;
  if (tariffName === undefined || tariffName === null || tariffName === '') return { companyOrgNo };
  if (typeof tariffName !== 'string' || !tariffName.trim() || tariffName.length > 300) return null;
  return { companyOrgNo, tariffName };
};
