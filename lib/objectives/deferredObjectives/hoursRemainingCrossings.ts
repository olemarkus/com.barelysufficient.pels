import type { DeferredObjectiveDiagnostic } from './diagnosticsBridge';
import type { DeferredObjectiveHoursRemainingBus } from './hoursRemainingBus';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';

const HOUR_MS = 60 * 60 * 1000;

type CrossingLatchEntry = {
  deadlineAtMs: number;
  lastEmittedHoursRemaining: number;
};

export const HOURS_REMAINING_LATCH_VERSION = 2 as const;

export type PersistedHoursRemainingLatch = {
  version: 2;
  entriesByGoalId: Record<string, CrossingLatchEntry>;
};

export type DeferredObjectiveHoursRemainingTracker = {
  observe: (
    diagnostics: DeferredObjectiveDiagnostic[],
    nowMs: number,
    bus: DeferredObjectiveHoursRemainingBus,
  ) => void;
  forgetDevice: (deviceId: string, goalId?: string) => void;
};

export type DeferredObjectiveHoursRemainingTrackerDeps = {
  load?: () => unknown;
  save?: (latch: PersistedHoursRemainingLatch) => void;
};

type Latches = Map<string, CrossingLatchEntry>;

function readEntries(raw: unknown): Latches {
  const entries: Latches = new Map();
  if (!isUnknownRecord(raw)) return entries;
  for (const [id, value] of Object.entries(raw)) {
    if (!id || !isUnknownRecord(value)) continue;
    const { deadlineAtMs, lastEmittedHoursRemaining } = value;
    if (isFiniteNumber(deadlineAtMs) && deadlineAtMs > 0
      && isFiniteNumber(lastEmittedHoursRemaining) && lastEmittedHoursRemaining >= 0) {
      entries.set(id, { deadlineAtMs, lastEmittedHoursRemaining });
    }
  }
  return entries;
}

function restoreLatches(load: DeferredObjectiveHoursRemainingTrackerDeps['load']) {
  let raw: unknown;
  try { raw = load?.(); } catch { raw = undefined; }
  return {
    legacy: readEntries(isUnknownRecord(raw) && raw.version === 1 && raw.entriesByDeviceId),
    goals: readEntries(isUnknownRecord(raw) && raw.version === HOURS_REMAINING_LATCH_VERSION && raw.entriesByGoalId),
  };
}

// A device latch only proves the crossing for a single user task with that deadline.
// An ambiguous migration seeds the current boundary silently.
function observeCrossing(
  diagnostic: DeferredObjectiveDiagnostic, nowMs: number,
  state: ReturnType<typeof restoreLatches>, bus: DeferredObjectiveHoursRemainingBus,
): boolean {
  const { deviceId, evaluation: { deadlineAtMs }, run } = diagnostic;
  const goalId = run?.goalId ?? deviceId;
  const hoursRemaining = Math.max(0, Math.ceil((deadlineAtMs - nowMs) / HOUR_MS));
  const legacy = state.legacy.get(deviceId);
  const prior = state.goals.get(goalId) ?? legacy;
  const previous = prior?.deadlineAtMs === deadlineAtMs ? prior.lastEmittedHoursRemaining : null;
  if (!legacy && previous === hoursRemaining) return false;
  state.goals.set(goalId, { deadlineAtMs, lastEmittedHoursRemaining: hoursRemaining });
  if (hoursRemaining === 0 || (previous !== null && hoursRemaining >= previous)) return true;
  if (legacy && previous === null) return true;
  bus.publish({
    deviceId, deviceName: diagnostic.deviceName ?? null, hoursRemaining, previousHoursRemaining: previous,
    ...(run && { goalId: run.goalId }),
  });
  return true;
}

export function createDeferredObjectiveHoursRemainingTracker(
  deps: DeferredObjectiveHoursRemainingTrackerDeps = {},
): DeferredObjectiveHoursRemainingTracker {
  const state = restoreLatches(deps.load);
  const persist = (): void => {
    try {
      deps.save?.({ version: HOURS_REMAINING_LATCH_VERSION, entriesByGoalId: Object.fromEntries(state.goals) });
    } catch {
      // Preserve the live latch and retry on the next change.
    }
  };
  return {
    forgetDevice(deviceId, goalId = deviceId) {
      const removed = state.legacy.delete(deviceId);
      if (state.goals.delete(goalId) || removed) persist();
    },
    observe(diagnostics, nowMs, bus) {
      const seen = new Set<string>();
      let changed = state.legacy.size > 0;
      for (const diagnostic of diagnostics) {
        if (diagnostic.preparation) continue;
        seen.add(diagnostic.run?.goalId ?? diagnostic.deviceId);
        if (observeCrossing(diagnostic, nowMs, state, bus)) changed = true;
      }
      state.legacy.clear();
      for (const id of state.goals.keys()) {
        if (seen.has(id)) continue;
        state.goals.delete(id);
        changed = true;
      }
      if (changed) persist();
    },
  };
}
