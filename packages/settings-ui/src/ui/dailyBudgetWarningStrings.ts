import type { PowerLimitAxis } from '../../../contracts/src/capacitySettings';
import { POWER_LIMIT_NAME } from '../../../shared-domain/src/powerLimitNames.ts';

// Name the limit that sets the day's planning ceiling. Lowering the daily
// budget lets PELS reserve power earlier on future days.

const BUDGET_REMEDY = 'Lower the daily budget so PELS can shift usage to cheaper hours.';

export const DAILY_BUDGET_ALLOCATION_WARNING_TITLE_BY_LIMIT: Record<PowerLimitAxis, string> = {
  capacity: 'Daily budget is too high for your peak demand target',
  grid: 'Daily budget exceeds what your grid import limit can deliver',
  main_fuse: 'Daily budget exceeds what your main fuse can deliver',
};

export const formatDailyBudgetAllocationWarningBody = (
  limit: PowerLimitAxis,
  configuredKWhText: string,
  ceilingKWhText: string | null,
): string => {
  const limitName = POWER_LIMIT_NAME[limit];
  if (ceilingKWhText !== null) {
    return (
      `You've set ${configuredKWhText}, but at most ${ceilingKWhText} fits within your `
      + `${limitName}. Lower the daily budget to that or below so PELS can shift usage `
      + 'to cheaper hours.'
    );
  }
  return (
    `You've set a daily budget of ${configuredKWhText}, which PELS cannot plan within your ${limitName} `
    + `in a day. ${BUDGET_REMEDY}`
  );
};

// The daily budget field's recommended maximum: the planning ceiling over a day,
// named by the limit that sets it. The hard cap keeps its established
// "safe pace × [day length]" gloss (the Limits page shows that period-start pace); the grid
// import limit and the main fuse are not a safe pace, so each is named outright. With no
// power limit enabled there is no ceiling and no recommendation.
export const formatRecommendedMaxHint = (
  limit: PowerLimitAxis, maxKWhText: string, dayHours: number,
): string => (
  limit === 'capacity'
    ? ` Recommended up to ${maxKWhText} (safe pace × ${dayHours}h).`
    : ` Recommended up to ${maxKWhText}, what your ${POWER_LIMIT_NAME[limit]} allows in a day.`
);
