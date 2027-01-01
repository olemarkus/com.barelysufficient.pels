import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power.ts';
import type { MeasuredPlanMetaSnapshot, PlanDeviceSnapshot } from './planTypes.ts';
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
  dryRun: boolean;
  /** Present only for a Dutch Main home without a limit. */
  dutchSetupNextStep?: DutchSetupNextStep;
  /** The tariff target in force and when it changes, for a peak-hours tariff. */
  peakHoursTarget?: string;
  jobs: MainHomeJobs;
};

/**
 * Everything the Overview hero reads. `meta` is the MEASURED variant: a cycle
 * without a reading draws no hero (`notes/overview-hero-spec.md`), so nothing
 * inward of this type has a "maybe there is no power" case.
 */
export type OverviewHeroInput = {
  meta: MeasuredPlanMetaSnapshot;
  devices: readonly PlanDeviceSnapshot[];
  phaseLoad: SettingsUiPhaseLoad;
  context: HeroContext;
  solarNow: SolarNow | null;
  /** The cheapest hour ahead as `02:00, 0.18 kr/kWh`; `null` without fresh prices. */
  cheapestHour: string | null;
};
