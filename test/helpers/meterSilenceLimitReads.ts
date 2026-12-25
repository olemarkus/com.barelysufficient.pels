import type { MeterSilenceMonitorDeps } from '../../lib/power/meterSilence';
import type { PowerTrackerState } from '../../lib/power/trackerTypes';

/**
 * A meter-silence monitor's capacity and limit reads for a test: the given
 * tracker, Capacity limit on while `capacityOn()` says so, every other limit off.
 */
export const meterSilenceLimitReads = (
  readTracker: () => PowerTrackerState,
  capacityOn: () => boolean,
): Pick<MeterSilenceMonitorDeps, 'capacity' | 'getDailyBudgetSnapshot'> => ({
  capacity: {
    tracker: readTracker,
    heldLimits: () => ({
      limitKw: 10, marginKw: 0.2, periodMinutes: 60, capacityEnabled: capacityOn(), gridImportLimitKw: null,
      gridImportCeiling: { kind: 'off' }, hardCapSource: 'configured', configuredLimitKw: 10,
    }),
    mainFuse: () => ({ kind: 'off' }),
  },
  getDailyBudgetSnapshot: () => null,
});
