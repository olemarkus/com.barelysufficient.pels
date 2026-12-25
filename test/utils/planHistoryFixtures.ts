import type {
  DeferredObjectivePlanHistoryRecord,
  ResolvedDeferredObjectivePlanHistoryEntry,
} from '../../packages/contracts/src/deferredObjectivePlanHistory';
import type { DeferredObjectiveSettingsKind } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { TaskDeliveryExplanation } from '../../packages/contracts/src/taskDelivery';
import { toResolvedPlanHistoryEntry } from '../../lib/objectives/deferredObjectives/deferredPlanHistoryResolvedView';

/**
 * A compact history row as an unversioned (v5) userdata row holds it: no
 * delivery evidence, and the task kind only when the writer retained it.
 */
export type CompactPlanHistoryRow = Omit<DeferredObjectivePlanHistoryRecord, 'deliveryExplanation'>
  & Partial<Pick<DeferredObjectivePlanHistoryRecord, 'deliveryExplanation'>>;

const HOUR_MS = 60 * 60 * 1000;

/**
 * A met one-hour heating run as a compact row, with no task kind and no
 * delivery evidence: the oldest compact shape the store still reads.
 */
export const compactPlanHistoryRow = (
  overrides: Partial<CompactPlanHistoryRow> = {},
): CompactPlanHistoryRow => ({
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
  ...overrides,
});

/** A self-describing fixture row: a compact record that names its own device. */
export type PlanHistoryFixture = Omit<CompactPlanHistoryRow, 'objectiveKind'> & {
  deviceName: string;
  objectiveKind: DeferredObjectiveSettingsKind;
};

const LEGACY_UNRECORDED: TaskDeliveryExplanation = { kind: 'legacy_unrecorded' };

/**
 * Resolves a self-describing fixture row, taking the device name and
 * objective kind from the row itself. A row without delivery evidence reads as
 * `legacy_unrecorded`, as the store reads an unversioned row. Production
 * resolves with current device data through `toResolvedPlanHistoryEntry`.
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
