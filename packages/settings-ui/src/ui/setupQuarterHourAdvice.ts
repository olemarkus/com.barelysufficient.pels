import { readActiveRecommendation, dismissSetupRecommendation } from './recommendations.ts';
import type { SetupJourneyStep } from './setupJourneyState.ts';
import type { SetupJourneyHeaderProps } from './views/SetupJourney.tsx';

export const readSetupQuarterHourAdvice = (step: SetupJourneyStep, repaint: () => void): Pick<
  SetupJourneyHeaderProps, 'quarterHourAdvice' | 'onDismissQuarterHour'
> => {
  if (step !== 'hardCap') return { quarterHourAdvice: null, onDismissQuarterHour: null };
  // The peak goal names no period, so only the home's market suggests one.
  const advice = readActiveRecommendation('market:flanders-capacity-period');
  return {
    quarterHourAdvice: advice?.body ?? null,
    onDismissQuarterHour: advice ? () => { void dismissSetupRecommendation(advice).then(repaint); } : null,
  };
};
