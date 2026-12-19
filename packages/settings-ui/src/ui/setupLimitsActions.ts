import type { SettingsUiHubMarketRead } from '../../../contracts/src/settingsUi/webApp.ts';
import { autoSaveSettingsLimits } from './capacity.ts';
import {
  getShownCapacityTariffStatus, hasBlockingTariffDraft, isCapacityTariffStatusFresh,
} from './capacityTariffControls.ts';
import { settingsCapacityEnabledInput, settingsCapacityLimitInput } from './dom.ts';
import { turnOnMainFuse } from './mainFuseControls.ts';
import { formatHardCapKw } from './monthPeakHoldCopy.ts';
import type { SetupJourneyStep } from './setupJourneyState.ts';
import { readUnchosenSetupHardCap } from './setupPathFacts.ts';
import { isMainFuseMarket, type SetupPath, type SetupStep } from './setupPathModel.ts';
import type { SetupHardCapChoice } from './views/SetupJourney.tsx';

export const offersPeakHoursSetup = (path: SetupPath | null): boolean => (
  path?.offersPeakHours === true && settingsCapacityEnabledInput?.selected === false && isCapacityTariffStatusFresh()
);

const canKeepHardCap = (limitKw: number): boolean => {
  const value = settingsCapacityLimitInput?.value.trim();
  return Boolean(value) && Number(value) === limitKw;
};

/** The optional Main fuse visit's action: the fuse on, its size field in view. */
export const openMainFuseEntry = (): void => turnOnMainFuse(autoSaveSettingsLimits);

const focusHardCap = (): void => {
  settingsCapacityLimitInput?.scrollIntoView({ block: 'center' });
  settingsCapacityLimitInput?.focus({ preventScroll: true });
};

export const resolveHardCapHeaderChoice = (
  step: SetupJourneyStep, fact: SetupStep | undefined, market: SettingsUiHubMarketRead,
): SetupHardCapChoice | null => {
  if (step !== 'hardCap' || (fact?.status !== 'next' && fact?.status !== 'later') || isMainFuseMarket(market)) {
    return null;
  }
  const hardCap = readUnchosenSetupHardCap();
  if (hardCap === null) return null;
  const { runningLimitKw, periodMinutes } = hardCap;
  const label = formatHardCapKw(runningLimitKw);
  const period = periodMinutes === 15 ? '15-minute' : 'hourly';
  const peakHours = hasBlockingTariffDraft() || getShownCapacityTariffStatus()?.kind === 'peakHours';
  return {
    label,
    detail: peakHours ? `The outside peak hours target is ${label} until you set yours.`
      : `PELS uses ${label} as the peak demand target for your ${period} average grid import.`,
    canKeep: canKeepHardCap(runningLimitKw),
    onKeep: () => {
      if (canKeepHardCap(runningLimitKw)) void autoSaveSettingsLimits();
    },
    onChange: focusHardCap,
  };
};
