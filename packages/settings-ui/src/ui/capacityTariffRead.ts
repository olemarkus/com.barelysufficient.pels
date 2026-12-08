import type { CapacityTariffCatalogueRead, CapacityTariffStatus } from '../../../contracts/src/capacityTariff.ts';
import type { SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power.ts';
import { isFiniteNumber } from '../../../shared-domain/src/numberGuards.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import { resolveActiveCapacityTariffSelection } from '../../../shared-domain/src/settings/capacityTariff.ts';
import { isPriceSchemeSetting } from '../../../shared-domain/src/settings/priceScheme.ts';
import { isTariffCompanyOrgNo } from '../../../shared-domain/src/settings/swedenPrice.ts';

type PeakHoursStatus = Extract<CapacityTariffStatus, { kind: 'peakHours' }>;
type Directory = Extract<CapacityTariffCatalogueRead, { kind: 'directory' }>;
type Company = Extract<CapacityTariffCatalogueRead, { kind: 'company' }>;

export const resolveCapacityTariffPowerRead = (
  payload: SettingsUiPowerPayload, savedScheme: unknown,
): SettingsUiPowerPayload => {
  // A confirmed source change can arrive before the runtime power snapshot catches up.
  if (!isPriceSchemeSetting(savedScheme) || savedScheme === 'sweden') return payload;
  const runtime = payload.capacityScalars;
  if (runtime.state === 'resolved' && runtime.scalars.capacityTariff) {
    const { capacityTariff: _tariff, ...scalars } = runtime.scalars;
    return { ...payload, capacityTariff: { kind: 'none' }, capacityScalars: { state: 'resolved', scalars } };
  }
  return { ...payload, capacityTariff: { kind: 'none' } };
};

const isEpochMs = (value: unknown): value is number => isFiniteNumber(value) && Math.abs(value) <= 8.64e15;

const classifyTransition = (value: unknown): PeakHoursStatus['nextTransition'] | undefined => {
  if (value === null) return null;
  if (!isUnknownRecord(value) || !isEpochMs(value.atMs)
    || !isFiniteNumber(value.limitKw) || value.limitKw <= 0) return undefined;
  return { atMs: value.atMs, limitKw: value.limitKw };
};

const classifyCoverage = (value: unknown): PeakHoursStatus['coverage'] | undefined => {
  if (!isUnknownRecord(value)) return undefined;
  if (value.kind === 'uncovered') return { kind: 'uncovered' };
  if (value.kind === 'covered' && isEpochMs(value.endsAtMs)) return { kind: 'covered', endsAtMs: value.endsAtMs };
  return undefined;
};

/** Classify the runtime's tariff read at the transport boundary. */
export const classifyCapacityTariffStatus = (value: unknown): CapacityTariffStatus | undefined => {
  if (!isUnknownRecord(value)) return undefined;
  if (value.kind === 'none') return { kind: 'none' };
  if (value.kind !== 'peakHours' && value.kind !== 'available') return undefined;
  const coverage = classifyCoverage(value.coverage);
  const { peakHoursDescription, tariffNameListed } = value;
  if (coverage === undefined || (peakHoursDescription !== null && typeof peakHoursDescription !== 'string')
    || (tariffNameListed !== null && typeof tariffNameListed !== 'boolean')) return undefined;
  if (value.kind === 'available') return { kind: 'available', coverage, peakHoursDescription, tariffNameListed };
  const selection = resolveActiveCapacityTariffSelection(value.selection);
  const nextTransition = classifyTransition(value.nextTransition);
  if (!selection || nextTransition === undefined
    || !isFiniteNumber(value.currentLimitKw) || value.currentLimitKw <= 0) {
    return undefined;
  }
  return {
    kind: 'peakHours', selection, currentLimitKw: value.currentLimitKw, nextTransition, coverage,
    peakHoursDescription, tariffNameListed,
  };
};

const classifyDirectory = (value: unknown): Directory['companies'] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const companies: Array<Directory['companies'][number]> = [];
  for (const item of value) {
    if (!isUnknownRecord(item) || !isTariffCompanyOrgNo(item.companyOrgNo)
      || typeof item.companyName !== 'string' || item.companyName.trim() === '') return undefined;
    companies.push({ companyOrgNo: item.companyOrgNo, companyName: item.companyName });
  }
  return new Set(companies.map((company) => company.companyOrgNo)).size === companies.length ? companies : undefined;
};

const classifyTariffs = (value: unknown): Company['tariffs'] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const tariffs: Array<Company['tariffs'][number]> = [];
  for (const item of value) {
    if (!isUnknownRecord(item) || typeof item.tariffName !== 'string'
      || item.tariffName.trim() === '' || item.tariffName.length > 300 || typeof item.hasPeakHours !== 'boolean') {
      return undefined;
    }
    tariffs.push({ tariffName: item.tariffName, hasPeakHours: item.hasPeakHours });
  }
  return new Set(tariffs.map((tariff) => tariff.tariffName)).size === tariffs.length ? tariffs : undefined;
};

/** Discovery is a separate, explicitly requested read; passive power reads never populate it. */
export const classifyCapacityTariffCatalogue = (raw: unknown): CapacityTariffCatalogueRead | undefined => {
  if (!isUnknownRecord(raw)) return undefined;
  const value = raw.capacityTariffCatalogue;
  if (!isUnknownRecord(value)) return undefined;
  if (value.kind === 'unavailable') {
    const { reason } = value;
    if (reason === 'market' || reason === 'directory' || reason === 'company') return { kind: 'unavailable', reason };
  }
  if (value.kind === 'directory') {
    const companies = classifyDirectory(value.companies);
    if (companies !== undefined) return { kind: 'directory', companies };
  }
  if (value.kind === 'company' && isTariffCompanyOrgNo(value.companyOrgNo)) {
    const tariffs = classifyTariffs(value.tariffs);
    if (tariffs !== undefined) return { kind: 'company', companyOrgNo: value.companyOrgNo, tariffs };
  }
  return undefined;
};
