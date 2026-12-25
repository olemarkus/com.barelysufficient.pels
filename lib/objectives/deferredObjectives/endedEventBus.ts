import type {
  DeferredObjectivePlanOutcome,
  ResolvedDeferredObjectivePlanHistoryEntry,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';

// Public outcomes exposed to Flow automations. Maps from the broader internal
// outcome set (`planHistory.ts`):
//   met       → succeeded
//   missed    → missed
//   device_idle → device_idle
//   abandoned → abandoned
//   replaced  → suppressed (the task continues under a new deadline; firing
//               an "ended" trigger here would surprise users)
//   unknown   → suppressed (no actionable signal)
export type DeferredObjectivePublicOutcome = 'succeeded' | 'missed' | 'device_idle' | 'abandoned';

export type DeferredObjectiveEndedEvent = {
  /** The run's Smart task history entry (`ResolvedDeferredObjectivePlanHistoryEntry.id`). */
  historyId: string;
  /** When the run was finalized. */
  endedAtMs: number;
  deviceId: string;
  // The name the recorder last saw, or the device id when it never saw one
  // (`finalizeRecord`).
  deviceName: string;
  outcome: DeferredObjectivePublicOutcome;
  // Unit-agnostic deadline target (°C for temperature, % for EV SoC), read from
  // the entry's compact value so consumers never branch on kind to pick it.
  targetValue: number | null;
  // Unit-agnostic final progress reading (same unit rule as `targetValue`).
  finalProgressValue: number | null;
};

type Listener = (event: DeferredObjectiveEndedEvent) => void;

export type DeferredObjectiveEndedBus = {
  publish: (event: DeferredObjectiveEndedEvent) => void;
  onEnded: (listener: Listener) => () => void;
};

export const createDeferredObjectiveEndedBus = (): DeferredObjectiveEndedBus => {
  const listeners = new Set<Listener>();
  return {
    publish: (event) => {
      for (const listener of listeners) listener(event);
    },
    onEnded: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
};

// Maps an internal outcome to its public Flow-trigger value, or `null` when
// the outcome should not fire the trigger (`replaced`, `unknown`).
export const toPublicOutcome = (
  outcome: DeferredObjectivePlanOutcome,
): DeferredObjectivePublicOutcome | null => {
  switch (outcome) {
    case 'met': return 'succeeded';
    case 'missed': return 'missed';
    case 'device_idle': return 'device_idle';
    case 'abandoned': return 'abandoned';
    case 'replaced':
    case 'recorded_before_upgrade':
    case 'unknown':
      return null;
    default: {
      // Exhaustiveness guard: a new DeferredObjectivePlanOutcome member must
      // decide here whether it fires the public "ended" trigger. Suppresses
      // (null) any out-of-schema persisted outcome rather than throwing.
      const exhaustive: never = outcome;
      void exhaustive;
      return null;
    }
  }
};

export const buildEndedEventFromEntry = (
  entry: ResolvedDeferredObjectivePlanHistoryEntry,
): DeferredObjectiveEndedEvent | null => {
  // Only observed user tasks announce an ending through the public Flow.
  if (entry.preparation !== undefined || entry.discoveredFrom === 'backfill') return null;
  const publicOutcome = toPublicOutcome(entry.outcome);
  if (publicOutcome === null) return null;
  return {
    historyId: entry.id,
    endedAtMs: entry.finalizedAtMs,
    deviceId: entry.deviceId,
    deviceName: entry.deviceName,
    outcome: publicOutcome,
    targetValue: entry.targetValue,
    finalProgressValue: entry.finalProgressValue,
  };
};
