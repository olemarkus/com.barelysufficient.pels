import { describe, expect, it } from 'vitest';

import type { DeferredObjectivePlanHistoryRecord } from '../../packages/contracts/src/deferredObjectivePlanHistory';
import { toResolvedPlanHistoryEntry } from '../../lib/objectives/deferredObjectives/deferredPlanHistoryResolvedView';
import { compactPlanHistoryRow } from '../utils/planHistoryFixtures';

const HOUR_MS = 60 * 60 * 1000;
const DEADLINE_MS = Date.UTC(2026, 4, 16, 7, 0, 0);

const buildRecord = (
  overrides: Partial<DeferredObjectivePlanHistoryRecord> = {},
): DeferredObjectivePlanHistoryRecord => ({
  ...compactPlanHistoryRow({
    id: 'entry-1',
    deviceId: 'dev-1',
    deadlineAtMs: DEADLINE_MS,
    startedAtMs: DEADLINE_MS - 8 * HOUR_MS,
    finalizedAtMs: DEADLINE_MS - HOUR_MS,
    finalProgressValue: 64,
    metReason: 'stalled',
    metAtMs: DEADLINE_MS - 18 * 60 * 1000,
    observedIntervals: [],
    revisionCount: 3,
    costDisplay: { unit: 'kr', divisor: 100 },
  }),
  objectiveKind: 'temperature',
  deliveryExplanation: { kind: 'legacy_unrecorded' },
  ...overrides,
});

const resolve = (record: DeferredObjectivePlanHistoryRecord) => toResolvedPlanHistoryEntry(record, {
  name: 'Connected 300',
  objectiveKind: 'temperature',
});

describe('toResolvedPlanHistoryEntry', () => {
  it('uses the recorded task kind when a charger runs an energy task', () => {
    const record = buildRecord({
      objectiveKind: 'energy', targetValue: 20, startProgressValue: 0, finalProgressValue: 20,
    });
    const resolved = toResolvedPlanHistoryEntry(record, { name: 'Charger', objectiveKind: 'ev_soc' });
    expect(resolved).toMatchObject({ objectiveKind: 'energy', targetValue: 20, finalProgressValue: 20 });
  });

  it('keeps legacy compact history readable using the device default', () => {
    const { objectiveKind: _kind, ...legacy } = buildRecord();
    expect(toResolvedPlanHistoryEntry(legacy, { name: 'Charger', objectiveKind: 'ev_soc' }).objectiveKind)
      .toBe('ev_soc');
  });

  it('names the device and reads a missing direction as increasing', () => {
    const resolved = resolve(buildRecord());
    expect(resolved.deviceName).toBe('Connected 300');
    expect(resolved.progressDirection).toBe('increasing');
    expect(resolve(buildRecord({ progressDirection: 'decreasing' })).progressDirection).toBe('decreasing');
  });

  it('preserves every recorded field (including optionals)', () => {
    const resolved = resolve(buildRecord());
    expect(resolved.id).toBe('entry-1');
    expect(resolved.objectiveKind).toBe('temperature');
    expect(resolved.outcome).toBe('met');
    expect(resolved.metReason).toBe('stalled');
    expect(resolved.metAtMs).toBe(DEADLINE_MS - 18 * 60 * 1000);
    expect(resolved.revisionCount).toBe(3);
    expect(resolved.costDisplay).toEqual({ unit: 'kr', divisor: 100 });
    expect(resolved.targetValue).toBe(65);
    expect(resolved.startProgressValue).toBe(50);
    expect(resolved.finalProgressValue).toBe(64);
  });

  it('copies progress samples and keeps them absent when unset', () => {
    expect(resolve(buildRecord())).not.toHaveProperty('progressSamples');

    const samples = [
      { atMs: DEADLINE_MS - 8 * HOUR_MS, value: 50 },
      { atMs: DEADLINE_MS - 7 * HOUR_MS, value: 56 },
    ];
    const withSamples = resolve(buildRecord({ progressSamples: samples }));
    expect(withSamples.progressSamples).toEqual(samples);
    expect(withSamples.progressSamples?.[0]).not.toBe(samples[0]);
  });
});
