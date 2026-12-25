import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { CapacitySettingsStore } from '../../lib/power/capacitySettingsStore';
import { MainCapacity } from '../../lib/power/homeCapacity';
import type { MeterMonthlyPeak } from '../../lib/power/meterMonthlyPeak';
import type { NorwayCapacityChoice } from '../../lib/power/norwayCapacityChoice';
import type { PowerTrackerState } from '../../lib/power/trackerTypes';

/** A Norwegian monthly choice that has accepted nothing: every purpose reads the configured scalars. */
export const NO_NORWAY_CAPACITY_CHOICE: Pick<NorwayCapacityChoice, 'applyTo' | 'forPlanning'> = {
  applyTo: (scalars) => scalars,
  forPlanning: (scalars) => scalars,
};

/** A store with no tariff calendar and the main fuse off. */
export const NO_TARIFF_STORE: Pick<CapacitySettingsStore, 'tariffSchedule' | 'mainFuse'> = {
  tariffSchedule: () => undefined,
  mainFuse: () => ({ kind: 'off' }),
};

/**
 * A real Main capacity owner for a spec, with `scalars` installed. The tracker,
 * store, Norwegian choice and meter peak default to "nothing configured"; pass
 * the collaborator a spec exercises.
 */
export function createTestMainCapacity(
  scalars: CapacityScalarSettings,
  readTracker: () => PowerTrackerState = () => ({}),
  store: Pick<CapacitySettingsStore, 'tariffSchedule' | 'mainFuse'> = NO_TARIFF_STORE,
  norwayCapacityChoice: Pick<NorwayCapacityChoice, 'applyTo' | 'forPlanning'> = NO_NORWAY_CAPACITY_CHOICE,
  readMeterPeak: () => MeterMonthlyPeak | null = () => null,
  timeZone = 'Europe/Oslo',
): MainCapacity {
  const capacity = new MainCapacity(store, norwayCapacityChoice, readTracker, readMeterPeak, () => timeZone);
  capacity.install(scalars);
  return capacity;
}
