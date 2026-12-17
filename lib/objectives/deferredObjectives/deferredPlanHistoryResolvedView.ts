// Producer that resolves a persisted plan-history entry's kind-split (°C/%)
// value pairs into the unit-agnostic `Resolved…` view consumers receive. This
// is the ONE place the raw columns are read on the consumer path — everything
// downstream (UI payload, widget payload, shared-domain formatters) takes the
// resolved view, so a raw-column read is a compile error there. See
// `ResolvedDeferredObjectivePlanHistoryEntry`.

import type {
  DeferredObjectivePlanHistoryEntry,
  DeferredObjectivePlanHistoryRecord,
  ResolvedDeferredObjectivePlanHistoryEntry,
  ResolvedDeferredObjectivePlanHistoryProgressSample,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import {
  resolveFinalProgressValue,
  resolveSampleValue,
  resolveStartProgressValue,
  resolveTargetValue,
} from '../../../packages/shared-domain/src/deferredObjectiveValues';
import type { DeferredObjectiveSettingsKind } from '../../../packages/contracts/src/deferredObjectiveSettings';

const isCompactHistoryRecord = (
  entry: DeferredObjectivePlanHistoryEntry | DeferredObjectivePlanHistoryRecord,
): entry is DeferredObjectivePlanHistoryRecord => (
  'targetValue' in entry
    && 'startProgressValue' in entry
    && 'finalProgressValue' in entry
);

export const toPlanHistoryRecord = (
  entry: DeferredObjectivePlanHistoryEntry | DeferredObjectivePlanHistoryRecord,
): DeferredObjectivePlanHistoryRecord => {
  if (isCompactHistoryRecord(entry)) {
    return {
      ...entry,
      progressSamples: Array.isArray(entry.progressSamples)
        ? entry.progressSamples.map((sample) => ({ ...sample }))
        : undefined,
    };
  }
  const {
    deviceName: _deviceName,
    targetTemperatureC: _targetTemperatureC,
    targetPercent: _targetPercent,
    startProgressC: _startProgressC,
    startProgressPercent: _startProgressPercent,
    finalProgressC: _finalProgressC,
    finalProgressPercent: _finalProgressPercent,
    progressSamples,
    ...rest
  } = entry;
  const samples = Array.isArray(progressSamples)
    ? progressSamples.map((sample): ResolvedDeferredObjectivePlanHistoryProgressSample => ({
      atMs: sample.atMs,
      value: resolveSampleValue(sample),
    }))
    : undefined;
  return {
    ...rest,
    deliveryExplanation: { kind: 'legacy_unrecorded' },
    outcome: entry.outcome === 'unknown' ? 'abandoned' : entry.outcome,
    targetValue: resolveTargetValue(entry),
    startProgressValue: resolveStartProgressValue(entry),
    finalProgressValue: resolveFinalProgressValue(entry),
    ...(samples ? { progressSamples: samples } : {}),
  };
};

export const toResolvedPlanHistoryEntry = (
  entry: DeferredObjectivePlanHistoryEntry | DeferredObjectivePlanHistoryRecord,
  device: { name: string; objectiveKind: DeferredObjectiveSettingsKind },
): ResolvedDeferredObjectivePlanHistoryEntry => {
  const record = toPlanHistoryRecord(entry);
  return {
    ...record,
    deviceName: device.name,
    objectiveKind: record.objectiveKind ?? device.objectiveKind,
    progressDirection: record.progressDirection ?? 'increasing',
  };
};
