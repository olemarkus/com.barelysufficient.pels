import type { MainPowerTracker } from '../../lib/power/homeTrackerPersistence';
import { SampledMeterIdentity } from '../../lib/power/sampledMeterIdentity';

/** Bind sample provenance to the current tracker stamp, including restored samples. */
export function createSampledMeterIdentity(mainTracker: MainPowerTracker): SampledMeterIdentity {
  return new SampledMeterIdentity({
    getRestoredSampleAtMs: () => mainTracker.getState().lastTimestamp,
  });
}
