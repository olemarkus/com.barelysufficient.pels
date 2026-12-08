import type { SetupPath, SetupStep } from './setupPathModel.ts';
import type { SetupJourneyStep } from './setupJourneyState.ts';

let limitsShown = false;
let swedishPricesShown = false;

/** Optional setup pages are offered once when the relevant choices become available. */
export const markOptionalSetupVisit = (step: SetupJourneyStep, path: SetupPath | null): void => {
  if (step === 'hardCap' && path !== null) limitsShown = true;
  if (step === 'prices' && path?.offersSwedishPrices) swedishPricesShown = true;
};

export const optionalSwedishPricesComeNext = (path: SetupPath | null, next: SetupStep | undefined): boolean => (
  !swedishPricesShown && path?.offersSwedishPrices === true && (!next || next.id === 'hardCap')
);

export const peakHoursComeNext = (path: SetupPath | null): boolean => !limitsShown && path?.offersPeakHours === true;

export const optionalLimitsComeNext = (path: SetupPath, step: SetupJourneyStep | null): boolean => (
  !limitsShown && (path.offersPeakHours === true || (swedishPricesShown && path.offersSwedishPrices === true)
    || (path.offersMainFuse && (step === 'power' || step === 'devices')))
);

export const optionalSwedishPricesContinueLabel = (
  step: SetupJourneyStep | null, path: SetupPath | null, next: SetupStep | undefined,
): string | null => (
  step === 'prices' && path?.offersSwedishPrices && !path.offersPeakHours && next?.id !== 'prices'
    ? 'Continue with ordinary target' : null
);

export const setupContinueLabel = (
  path: SetupPath | null, next: SetupStep | undefined, step: SetupJourneyStep | null, hasOtherOptions: boolean,
): string => optionalSwedishPricesContinueLabel(step, path, next) ?? (
  path && !next && !optionalSwedishPricesComeNext(path, next) && !optionalLimitsComeNext(path, step)
    && !hasOtherOptions ? 'Review setup' : 'Continue'
);
