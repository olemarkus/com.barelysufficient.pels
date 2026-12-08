import type { SettingsUiCapacityScalarsRead } from '../../../contracts/src/settingsUi/power.ts';
import { resolvePowerLimitSettings } from '../../../shared-domain/src/settings/powerLimits.ts';
import { isCapacityPeriodMinutes } from '../../../shared-domain/src/settings/capacityPeriod.ts';
import { resolveCapacityTariffSelection } from '../../../shared-domain/src/settings/capacityTariff.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';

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
    limitKw, marginKw, periodMinutes, dryRun, capacityEnabled, gridImportLimitKw, followMonthPeak,
  } = value.scalars;
  const capacityTariff = value.scalars.capacityTariff === undefined
    ? { kind: 'none' } as const : resolveCapacityTariffSelection(value.scalars.capacityTariff);
  const controls = resolvePowerLimitSettings(capacityEnabled, gridImportLimitKw !== null, gridImportLimitKw);
  if (
    typeof limitKw !== 'number' || !Number.isFinite(limitKw)
    || typeof marginKw !== 'number' || !Number.isFinite(marginKw)
    || !isCapacityPeriodMinutes(periodMinutes)
    || typeof dryRun !== 'boolean' || typeof followMonthPeak !== 'boolean'
    || controls === null || capacityTariff === null
  ) return { state: 'unavailable' };
  return {
    state: 'resolved',
    scalars: {
      limitKw, marginKw, periodMinutes, dryRun, followMonthPeak, ...controls,
      ...(capacityTariff.kind === 'peakHours' && { capacityTariff }),
    },
  };
};
