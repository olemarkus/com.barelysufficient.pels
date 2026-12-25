// Producer that enriches a persisted plan-history record with the device
// identity consumers receive. Everything downstream (UI payload, widget
// payload, shared-domain formatters) takes the resolved view. See
// `ResolvedDeferredObjectivePlanHistoryEntry`.

import type {
  DeferredObjectivePlanHistoryRecord,
  ResolvedDeferredObjectivePlanHistoryEntry,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import type { DeferredObjectiveSettingsKind } from '../../../packages/contracts/src/deferredObjectiveSettings';

export const toResolvedPlanHistoryEntry = (
  record: DeferredObjectivePlanHistoryRecord,
  device: { name: string; objectiveKind: DeferredObjectiveSettingsKind },
): ResolvedDeferredObjectivePlanHistoryEntry => ({
  ...record,
  ...(record.progressSamples ? { progressSamples: record.progressSamples.map((sample) => ({ ...sample })) } : {}),
  deviceName: device.name,
  objectiveKind: record.objectiveKind ?? device.objectiveKind,
  progressDirection: record.progressDirection ?? 'increasing',
});
