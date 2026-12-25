import type {
  DeferredObjectivePlanHistoryRecord,
  ResolvedDeferredObjectivePlanHistoryEntry,
} from '../../packages/contracts/src/deferredObjectivePlanHistory';
import type { DeferredObjectiveSettingsKind } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { TaskDeliveryExplanation } from '../../packages/contracts/src/taskDelivery';
import { toResolvedPlanHistoryEntry } from '../../lib/objectives/deferredObjectives/deferredPlanHistoryResolvedView';

const HOUR_MS = 60 * 60 * 1000;
const LEGACY_UNRECORDED: TaskDeliveryExplanation = { kind: 'legacy_unrecorded' };

/**
 * A met one-hour heating run as a compact record, with no task kind and its
 * delivery evidence marked unrecorded: the sparsest shape the store reads.
 */
export const compactPlanHistoryRow = (
  overrides: Partial<DeferredObjectivePlanHistoryRecord> = {},
): DeferredObjectivePlanHistoryRecord => ({
  id: 'history-1',
  deviceId: 'dev',
  targetValue: 65,
  deadlineAtMs: HOUR_MS,
  startedAtMs: 0,
  finalizedAtMs: HOUR_MS,
  startProgressValue: 50,
  finalProgressValue: 65,
  outcome: 'met',
  metAtMs: HOUR_MS - 1,
  usedDeadlineReserve: false,
  observedIntervals: [{ fromMs: 0, toMs: HOUR_MS }],
  discoveredFrom: 'observation',
  originalPlan: null,
  finalPlan: null,
  deliveryExplanation: LEGACY_UNRECORDED,
  ...overrides,
});

/** A self-describing fixture row: a compact record that names its own device. */
export type PlanHistoryFixture = Omit<DeferredObjectivePlanHistoryRecord, 'objectiveKind' | 'deliveryExplanation'> & {
  deliveryExplanation?: TaskDeliveryExplanation;
  deviceName: string;
  objectiveKind: DeferredObjectiveSettingsKind;
};

/**
 * Resolves a self-describing fixture row, taking the device name and
 * objective kind from the row itself. A row without delivery evidence reads as
 * `legacy_unrecorded`. Production resolves with current device data through `toResolvedPlanHistoryEntry`.
 */
export const resolvedPlanHistoryEntry = ({
  deviceName,
  objectiveKind,
  deliveryExplanation = LEGACY_UNRECORDED,
  ...record
}: PlanHistoryFixture): ResolvedDeferredObjectivePlanHistoryEntry => toResolvedPlanHistoryEntry(
  { ...record, objectiveKind, deliveryExplanation },
  { name: deviceName, objectiveKind },
);
