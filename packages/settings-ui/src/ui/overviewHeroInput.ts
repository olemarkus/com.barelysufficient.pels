import type { PowerSituationInput } from '../../../shared-domain/src/powerSituation/situation.ts';
import type { SolarNow } from './solarNow.ts';

/**
 * What PELS does for the Main home besides holding a limit, which the no-limit
 * line names (`countMainHomeJobs`). `uncounted` while the device list, home
 * membership or Respond to prices is still being read or could not be: the line
 * then names no jobs rather than claim none.
 */
export type MainHomeJobs =
  | { state: 'setup'; name: string; description: string }
  | { state: 'counted'; priceFollowingCount: number; smartTaskDeviceCount: number }
  | { state: 'uncounted' };

export type DutchSetupNextStep = 'setup' | 'goals' | 'fuse' | 'none';

export type HeroContext = {
  /** Present only for a Dutch Main home without a limit. */
  dutchSetupNextStep?: DutchSetupNextStep;
  /** The tariff target in force and when it changes, for a peak-hours tariff. */
  peakHoursTarget?: string;
  jobs: MainHomeJobs;
};

/** Everything the Overview hero reads: the home's power situation, and what the page adds to it. */
export type OverviewHeroInput = PowerSituationInput & {
  context: HeroContext;
  solarNow: SolarNow | null;
  /** The cheapest hour ahead as `02:00, 0.18 kr/kWh`; `null` without fresh prices. */
  cheapestHour: string | null;
};
