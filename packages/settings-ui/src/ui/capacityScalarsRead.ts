import type { SettingsUiCapacityScalarsRead } from '../../../contracts/src/settingsUi/power.ts';
import type { GridImportCeiling } from '../../../contracts/src/capacitySettings.ts';
import { resolvePowerLimitSettings } from '../../../shared-domain/src/settings/powerLimits.ts';
import { isCapacityPeriodMinutes } from '../../../shared-domain/src/settings/capacityPeriod.ts';
import { resolveActiveCapacityTariffSelection } from '../../../shared-domain/src/settings/capacityTariff.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import { isFiniteNumber } from '../../../shared-domain/src/numberGuards.ts';

const GRID_IMPORT_CEILING_SOURCES: ReadonlySet<unknown> = new Set(['grid_import_limit', 'main_fuse', 'both']);

/** The runtime's whole-home grid import ceiling as it arrives over the API bridge (`GridImportCeiling`). */
export const isGridImportCeiling = (value: unknown): value is GridImportCeiling => (
  isUnknownRecord(value) && (value.kind === 'off' || (
    value.kind === 'on' && isFiniteNumber(value.limitKw) && value.limitKw > 0
    && GRID_IMPORT_CEILING_SOURCES.has(value.source)
  ))
);

/**
 * Classify the runtime's capacity block at the browser boundary. The producer
 * hands over its own resolved scalars, but they re-enter here over the Homey
 * API bridge, so this adapter validates them once — and anything that is not
 * the resolved shape is `unavailable`, never partly trusted.
 */
export const classifyCapacityScalarsRead = (value: unknown): SettingsUiCapacityScalarsRead => {
  if (!isUnknownRecord(value) || value.state !== 'resolved' || !isUnknownRecord(value.scalars)) {
    return { state: 'unavailable' };
  }
  const {
    limitKw, marginKw, periodMinutes, dryRun, capacityEnabled, gridImportLimitKw, gridImportCeiling, followMonthPeak,
  } = value.scalars;
  const capacityTariff = value.scalars.capacityTariff === undefined
    ? undefined : resolveActiveCapacityTariffSelection(value.scalars.capacityTariff);
  const controls = resolvePowerLimitSettings(capacityEnabled, gridImportLimitKw !== null, gridImportLimitKw);
  if (
    !isFiniteNumber(limitKw) || !isFiniteNumber(marginKw)
    || !isCapacityPeriodMinutes(periodMinutes)
    || typeof dryRun !== 'boolean' || typeof followMonthPeak !== 'boolean'
    || controls === null || capacityTariff === null || !isGridImportCeiling(gridImportCeiling)
  ) return { state: 'unavailable' };
  return {
    state: 'resolved',
    scalars: {
      limitKw, marginKw, periodMinutes, dryRun, followMonthPeak, ...controls, gridImportCeiling,
      ...(capacityTariff && { capacityTariff }),
    },
  };
};
