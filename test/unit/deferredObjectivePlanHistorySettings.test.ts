import type { DeferredObjectivePlanHistoryEntry } from '../../packages/contracts/src/deferredObjectivePlanHistory';
import { toPlanHistoryRecord } from '../../lib/objectives/deferredObjectives/deferredPlanHistoryResolvedView';
import {
  DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION,
  normalizeDeferredObjectivePlanHistory,
  parseDeferredObjectivePlanHistory,
} from '../../lib/objectives/deferredObjectives/planHistorySettings';

const HOUR_MS = 60 * 60 * 1000;

// The fields every persisted schema from v3 onward shares. Named for what it
// is rather than for a version: v1/v2 are no longer readable (no released
// build ever wrote them), so this is simply the common base the v3/v4/v5
// fixtures below extend.
const baseEntry: Omit<DeferredObjectivePlanHistoryEntry, 'id' | 'originalPlan' | 'finalPlan'> = {
  deviceId: 'dev',
  deviceName: 'Water Heater',
  objectiveKind: 'temperature',
  targetTemperatureC: 65,
  targetPercent: null,
  deadlineAtMs: HOUR_MS,
  startedAtMs: 0,
  finalizedAtMs: HOUR_MS,
  startProgressC: 50,
  startProgressPercent: null,
  finalProgressC: 65,
  finalProgressPercent: null,
  outcome: 'met',
  metAtMs: HOUR_MS - 1,
  usedDeadlineReserve: false,
  observedIntervals: [{ fromMs: 0, toMs: HOUR_MS }],
  discoveredFrom: 'observation',
};

describe('normalizeDeferredObjectivePlanHistory pre-v3 payloads', () => {
  it('drops a v1/v2 payload entirely — no released build ever wrote one', () => {
    // v1, v2 and v3 all landed inside the v2.7.0 development window, so no
    // published release ever persisted a v1 or v2 envelope. The upgrade path
    // for them is gone; an envelope claiming those versions is treated as
    // unreadable rather than silently re-imported with synthesized ids.
    const v2Payload = { version: 2, entries: [baseEntry] };
    const normalized = normalizeDeferredObjectivePlanHistory(v2Payload);
    expect(normalized.entries).toHaveLength(0);
    // The empty envelope is stamped at the CURRENT version, not echoed back at
    // the rejected one — a caller persisting this must not re-write `2`.
    expect(normalized.version).toBe(DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION);
    expect(parseDeferredObjectivePlanHistory(v2Payload)).toEqual({ state: 'unavailable' });
    expect(parseDeferredObjectivePlanHistory({ version: 1, entries: [] }))
      .toEqual({ state: 'unavailable' });
  });

  it('rejects v3 entries that are missing the id field', () => {
    const result = normalizeDeferredObjectivePlanHistory({
      version: 3,
      entries: [{ ...baseEntry, originalPlan: null, finalPlan: null }],
    });
    // Entry without `id` is dropped by the v3 validator.
    expect(result.entries).toHaveLength(0);
  });

  it('accepts well-formed v3 entries unchanged', () => {
    const v3Entry = {
      ...baseEntry,
      id: 'fixed-id-1',
      originalPlan: null,
      finalPlan: null,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 3,
      entries: [v3Entry],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.id).toBe('fixed-id-1');
  });

  describe('the retired initialEnergyNeededKWh', () => {
    const v3Entry = { ...baseEntry, id: 'need-1', originalPlan: null, finalPlan: null };
    const savedEntries = [
      ['v3', 3, v3Entry],
      ['v7', DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION, toPlanHistoryRecord(v3Entry)],
    ] as const;

    it.each(savedEntries)('loads a %s entry an older build saved with it, and drops it', (_label, version, entry) => {
      const result = parseDeferredObjectivePlanHistory({
        version, entries: [{ ...entry, initialEnergyNeededKWh: 22.5 }],
      });
      expect(result.state).toBe('resolved');
      if (result.state !== 'resolved') return;
      expect(result.snapshot.entries).toHaveLength(1);
      expect(result.snapshot.entries[0]).not.toHaveProperty('initialEnergyNeededKWh');
    });

    it.each(savedEntries)('loads a %s entry saved without it', (_label, version, entry) => {
      const result = parseDeferredObjectivePlanHistory({ version, entries: [entry] });
      expect(result.state).toBe('resolved');
      if (result.state !== 'resolved') return;
      expect(result.snapshot.entries).toMatchObject([{ id: 'need-1' }]);
    });
  });

  it('loads a legacy entry that still carries the removed `usedPolicyAvoid` field', () => {
    // `usedPolicyAvoid` was dropped from the schema and its validator check.
    // Entries persisted before that removal still carry the field; the validator
    // must tolerate the extra key (never reject/drop the entry) so pre-refactor
    // history keeps loading. Locks in the forward-compat guarantee.
    const legacyEntry = {
      ...baseEntry,
      id: 'legacy-with-policy-avoid',
      originalPlan: null,
      finalPlan: null,
      usedPolicyAvoid: true,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 3,
      entries: [legacyEntry],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.id).toBe('legacy-with-policy-avoid');
  });
});

describe('normalizeDeferredObjectivePlanHistory v3 → v4 migration', () => {
  const v3Entry = {
    ...baseEntry,
    id: 'v3-entry-1',
    originalPlan: null,
    finalPlan: null,
  };

  it('reads v3 entries with new v4 fields absent — graceful degrade', () => {
    const result = normalizeDeferredObjectivePlanHistory({
      version: 3,
      entries: [v3Entry],
    });
    // Schema is upgraded to v4 in-place; entry shape is preserved.
    expect(result.version).toBe(DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION);
    expect(result.version).toBe(7);
    expect(result.entries).toHaveLength(1);
    const migrated = result.entries[0]!;
    expect(migrated.id).toBe('v3-entry-1');
    // The four v4-only fields read undefined on legacy v3 entries.
    expect(migrated.progressSamples).toBeUndefined();
    expect(migrated.deliveredKWh).toBeUndefined();
    expect(migrated.totalCost).toBeUndefined();
    expect(migrated.revisions).toBeUndefined();
  });

  it('compacts well-formed legacy v4 entries on read', () => {
    const v4Entry = {
      ...v3Entry,
      id: 'v4-entry-1',
      progressSamples: [
        { atMs: 0, valueC: 50, valuePercent: null },
        { atMs: HOUR_MS, valueC: 60, valuePercent: null },
      ],
      deliveredKWh: 4.2,
      totalCost: 5.1,
      costDisplay: { unit: 'kr', divisor: 100 },
      revisions: [
        { atMs: HOUR_MS / 2, reasonId: 'prices_revised', hoursAdded: 1, hoursRemoved: 0 },
      ],
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [v4Entry],
    });
    expect(result.entries).toHaveLength(1);
    const round = result.entries[0]!;
    expect(round.progressSamples).toEqual([
      { atMs: 0, value: 50 },
      { atMs: HOUR_MS, value: 60 },
    ]);
    expect(round.deliveredKWh).toBeCloseTo(4.2);
    expect(round.totalCost).toBeCloseTo(5.1);
    expect(round.costDisplay).toEqual({ unit: 'kr', divisor: 100 });
    expect(round.revisions).toEqual(v4Entry.revisions);
  });

  it('rejects an invalid progress direction on a compact v5 record', () => {
    const validRecord = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [v3Entry],
    }).entries[0]!;
    expect(parseDeferredObjectivePlanHistory({
      version: 5,
      entries: [{ ...validRecord, progressDirection: 'sideways' }],
    }).state).toBe('unavailable');
  });

  it('prefers complete compact values over split fields and rejects malformed compact values', () => {
    const entry = { ...v3Entry, targetValue: 70, startProgressValue: 52, finalProgressValue: 70 };
    const result = normalizeDeferredObjectivePlanHistory({ version: 5, entries: [entry] });
    expect(result.entries[0]).toMatchObject({
      targetValue: 70,
      startProgressValue: 52,
      finalProgressValue: 70,
      deliveryExplanation: { kind: 'legacy_unrecorded' },
    });
    expect(parseDeferredObjectivePlanHistory({
      version: 5,
      entries: [{ ...entry, targetValue: 'invalid' }],
    }).state).toBe('unavailable');
  });

  it('loads mixed-cadence progressSamples without changing their cadence', () => {
    // Entries finalized before the 15-minute sampling change carry hourly
    // samples; entries finalized mid-upgrade can even mix both cadences in
    // one array. The validator is cadence-agnostic (it checks shape, not
    // spacing) so neither legacy nor mixed entries are mutated or dropped on
    // load — consumers sort by `atMs` and never assume a grid.
    const QUARTER_MS = 15 * 60 * 1000;
    const mixedEntry = {
      ...v3Entry,
      id: 'v4-mixed-cadence',
      progressSamples: [
        { atMs: 0, valueC: 50, valuePercent: null },
        { atMs: HOUR_MS, valueC: 53, valuePercent: null },
        { atMs: 2 * HOUR_MS, valueC: 56, valuePercent: null },
        { atMs: 2 * HOUR_MS + QUARTER_MS, valueC: 57, valuePercent: null },
        { atMs: 2 * HOUR_MS + 2 * QUARTER_MS, valueC: 57.8, valuePercent: null },
      ],
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [mixedEntry],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.progressSamples).toEqual(
      mixedEntry.progressSamples.map((sample) => ({ atMs: sample.atMs, value: sample.valueC })),
    );
  });

  it('loads a legacy v4 entry that has totalCost but no costDisplay (absent → fallback on read)', () => {
    const legacy = {
      ...v3Entry,
      id: 'v4-no-display',
      deliveredKWh: 1.5,
      totalCost: 150,
    };
    const result = normalizeDeferredObjectivePlanHistory({ version: 4, entries: [legacy] });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.totalCost).toBeCloseTo(150);
    // No costDisplay persisted — the archive formatter falls back to øre/kr.
    expect(result.entries[0]!.costDisplay).toBeUndefined();
  });

  it('round-trips recorded energy identity and rejects invalid recorded kinds', () => {
    const record = { ...toPlanHistoryRecord(v3Entry), objectiveKind: 'energy',
      targetValue: 20, startProgressValue: 0, finalProgressValue: 20 };
    expect(normalizeDeferredObjectivePlanHistory({ version: 6, entries: [record] }).entries).toEqual([record]);
    expect(normalizeDeferredObjectivePlanHistory({
      version: 6, entries: [{ ...record, objectiveKind: 'bogus' }],
    }).entries).toEqual([]);
  });

  it('normalizes legacy unknown outcomes and identity fields into the compact record', () => {
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, outcome: 'unknown' }],
    });
    expect(result.entries[0]).toMatchObject({
      deviceId: 'dev',
      targetValue: 65,
      outcome: 'abandoned',
    });
    expect(result.entries[0]).not.toHaveProperty('deviceName');
    expect(result.entries[0]).toHaveProperty('objectiveKind', 'temperature');
  });

  it('does not mistake a legacy row with a targetValue extension for a compact record', () => {
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, targetValue: 999 }],
    });
    expect(result.entries[0]).toMatchObject({
      targetValue: 65,
      startProgressValue: 50,
      finalProgressValue: 65,
    });
    expect(result.entries[0]).toHaveProperty('objectiveKind', 'temperature');
  });

  it('drops an entry whose costDisplay is malformed (non-string unit / zero divisor)', () => {
    // A zero divisor would divide-by-zero at scale time and a non-string unit
    // would mislabel the figure; reject both at the persistence boundary so the
    // archive can trust the recorded display. The dropped entry's siblings load.
    const goodDisplay = {
      ...v3Entry,
      id: 'v4-good-display',
      totalCost: 5,
      costDisplay: { unit: 'kr', divisor: 100 },
    };
    const zeroDivisor = {
      ...v3Entry,
      id: 'v4-zero-divisor',
      totalCost: 5,
      costDisplay: { unit: 'kr', divisor: 0 },
    };
    const nonStringUnit = {
      ...v3Entry,
      id: 'v4-bad-unit',
      totalCost: 5,
      costDisplay: { unit: 12, divisor: 1 },
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [goodDisplay, zeroDivisor, nonStringUnit],
    });
    expect(result.entries.map((e) => e.id)).toEqual(['v4-good-display']);
  });

  it('rejects a partially valid persistence snapshot instead of exposing the valid subset', () => {
    expect(parseDeferredObjectivePlanHistory({
      version: 4,
      entries: [v3Entry, { ...v3Entry, id: 'bad', finalizedAtMs: Number.NaN }],
    })).toEqual({ state: 'unavailable' });
  });

  it('drops entries with malformed v4 extensions but keeps siblings', () => {
    const goodEntry = {
      ...v3Entry,
      id: 'v4-good',
      deliveredKWh: 1.5,
      totalCost: 2.0,
    };
    const badProgressSamples = {
      ...v3Entry,
      id: 'v4-bad-samples',
      // Not an array — should drop.
      progressSamples: 'not-an-array',
    };
    const badRevision = {
      ...v3Entry,
      id: 'v4-bad-revisions',
      revisions: [{ atMs: 'not-a-number', reasonId: 'x', hoursAdded: 0, hoursRemoved: 0 }],
    };
    const badDelivered = {
      ...v3Entry,
      id: 'v4-bad-delivered',
      // Negative kWh — caught by `deliveredKWh < 0` check.
      deliveredKWh: -1,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [goodEntry, badProgressSamples, badRevision, badDelivered],
    });
    expect(result.entries.map((e) => e.id)).toEqual(['v4-good']);
  });

  it('accepts a revision snapshot with kwhPerUnitMean present', () => {
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'on_track',
      revisedAtMs: 0,
      kwhPerUnitMean: 0.59,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'kwh-1', originalPlan: snapshot, finalPlan: snapshot }],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.originalPlan?.kwhPerUnitMean).toBeCloseTo(0.59);
    expect(result.entries[0]!.finalPlan?.kwhPerUnitMean).toBeCloseTo(0.59);
  });

  it('drops a revision snapshot whose kwhPerUnitMean is non-positive', () => {
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'on_track',
      revisedAtMs: 0,
      kwhPerUnitMean: 0, // illegal — must be > 0 to be a real rate.
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'kwh-bad', originalPlan: snapshot, finalPlan: null }],
    });
    expect(result.entries).toHaveLength(0);
  });

  // `dailyBudgetExhaustedBucketCount` is retired: nothing writes or reads it,
  // but history an older build persisted still carries it. The validator
  // accepts the field on read, drops it on negative values, and accepts zero
  // (tools that round-trip persisted history might write zero).
  it('loads a revision snapshot still carrying the retired dailyBudgetExhaustedBucketCount', () => {
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'cannot_meet',
      revisedAtMs: 0,
      dailyBudgetExhaustedBucketCount: 3,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'budget-1', originalPlan: snapshot, finalPlan: snapshot }],
    });
    expect(result.entries).toHaveLength(1);
  });

  it('accepts a revision snapshot carrying a valid floorShortfallCause', () => {
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'at_risk',
      revisedAtMs: 0,
      floorShortfallCause: 'budget',
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'cause-1', originalPlan: snapshot, finalPlan: snapshot }],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.finalPlan?.floorShortfallCause).toBe('budget');
  });

  it('drops a revision snapshot whose floorShortfallCause is not a contract literal', () => {
    // The guard is a type predicate: letting an arbitrary string through would
    // assert a `DeferredObjectiveActivePlanFloorShortfallCause` that is not one,
    // and that value reaches the miss-attribution logic.
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'at_risk',
      revisedAtMs: 0,
      floorShortfallCause: 'budget_typo',
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'cause-bad', originalPlan: snapshot, finalPlan: null }],
    });
    expect(result.entries).toHaveLength(0);
  });

  it('drops a revision snapshot whose dailyBudgetExhaustedBucketCount is negative', () => {
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'cannot_meet',
      revisedAtMs: 0,
      dailyBudgetExhaustedBucketCount: -1,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'budget-bad', originalPlan: snapshot, finalPlan: null }],
    });
    expect(result.entries).toHaveLength(0);
  });

  // v2.7.4 added miss-attribution provenance on the snapshot: rateConfidence,
  // acceptedSamples, planningSpeedKw. The validator accepts the known
  // confidence bands + finite counts/power, and drops the snapshot when any is
  // malformed (so a corrupted persisted entry never feeds a wrong attribution).
  it('accepts a revision snapshot with miss-attribution provenance present', () => {
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'cannot_meet',
      revisedAtMs: 0,
      rateConfidence: 'low',
      acceptedSamples: 3,
      planningSpeedKw: 3.2,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'attr-1', originalPlan: snapshot, finalPlan: snapshot }],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.finalPlan?.rateConfidence).toBe('low');
    expect(result.entries[0]!.finalPlan?.acceptedSamples).toBe(3);
    expect(result.entries[0]!.finalPlan?.planningSpeedKw).toBeCloseTo(3.2);
  });

  it('drops a revision snapshot whose rateConfidence is not a known band', () => {
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'cannot_meet',
      revisedAtMs: 0,
      rateConfidence: 'maybe', // illegal band.
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'attr-bad-conf', originalPlan: snapshot, finalPlan: null }],
    });
    expect(result.entries).toHaveLength(0);
  });

  it('drops a revision snapshot whose planningSpeedKw is non-positive', () => {
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'cannot_meet',
      revisedAtMs: 0,
      planningSpeedKw: 0, // illegal — a real floor power is > 0.
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'attr-bad-speed', originalPlan: snapshot, finalPlan: null }],
    });
    expect(result.entries).toHaveLength(0);
  });

  it('drops a revision snapshot whose persisted energyExpectedKWh is non-positive', () => {
    // Defensive: the recorder only writes a finite positive mean (steady devices
    // omit the field, restart-recovered finalizes pass `null` and the producer
    // skips it). A non-positive or NaN value persisted in the snapshot would
    // silently disable the mean-aware miss-attribution comparison and signal
    // tampering or a downgraded build — drop the whole entry rather than load
    // it with a half-trustworthy snapshot.
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 1.5 }],
      energyNeededKWh: 1.5,
      planStatus: 'cannot_meet',
      revisedAtMs: 0,
      energyExpectedKWh: 0, // illegal — a real mean is > 0.
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'attr-bad-mean-zero', originalPlan: snapshot, finalPlan: null }],
    });
    expect(result.entries).toHaveLength(0);

    const nanSnapshot = { ...snapshot, energyExpectedKWh: Number.NaN };
    const nanResult = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'attr-bad-mean-nan', originalPlan: nanSnapshot, finalPlan: null }],
    });
    expect(nanResult.entries).toHaveLength(0);

    const negativeSnapshot = { ...snapshot, energyExpectedKWh: -1.5 };
    const negativeResult = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'attr-bad-mean-neg', originalPlan: negativeSnapshot, finalPlan: null }],
    });
    expect(negativeResult.entries).toHaveLength(0);
  });

  it('accepts a revision snapshot carrying a valid energyExpectedKWh', () => {
    // Round-trip the optional field so persistence stays byte-stable across
    // the v2.9 → v2.10 jump for entries the recorder writes after this PR.
    const snapshot = {
      hours: [{ startsAtMs: 0, endsAtMs: (0) + HOUR_MS, plannedKWh: 2.5 }],
      energyNeededKWh: 5.0,
      planStatus: 'cannot_meet',
      revisedAtMs: 0,
      energyExpectedKWh: 3.0,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [{ ...v3Entry, id: 'attr-mean-ok', originalPlan: snapshot, finalPlan: null }],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.originalPlan?.energyExpectedKWh).toBeCloseTo(3.0);
  });

  it('accepts metReason:"stalled" on met entries (optional field, byte-stable upgrade)', () => {
    const stalledEntry = {
      ...v3Entry,
      id: 'stalled-1',
      outcome: 'met',
      metReason: 'stalled',
      metAtMs: HOUR_MS,
      finalProgressC: 61.8,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [stalledEntry],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.metReason).toBe('stalled');
  });

  it('accepts metReason:"stalled_device_capped" on met entries (capped_idle promotion)', () => {
    // Connected 300 capped-internally regression: device parks at 58 °C
    // against a 65 °C target, classifier reports `capped_idle`, recorder
    // writes the distinct reason so the postmortem can name the device
    // cap as recourse.
    const cappedEntry = {
      ...v3Entry,
      id: 'capped-1',
      outcome: 'met',
      metReason: 'stalled_device_capped',
      metAtMs: HOUR_MS,
      finalProgressC: 58,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [cappedEntry],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.metReason).toBe('stalled_device_capped');
  });

  it('drops an entry with metReason:"stalled_device_capped" on a non-met outcome', () => {
    // Same contract guard as the `stalled` case — a hand-edited /
    // corrupted persisted payload that put the capped-idle reason on a
    // missed outcome must not surface as "stalled but missed" to the UI.
    const malformed = {
      ...v3Entry,
      id: 'malformed-3',
      outcome: 'missed',
      metReason: 'stalled_device_capped',
      metAtMs: null,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [malformed],
    });
    expect(result.entries).toHaveLength(0);
  });

  it('drops an entry with metReason on a non-met outcome (contract violation)', () => {
    // The recorder is responsible for not writing metReason on missed/
    // replaced/abandoned/unknown; the validator enforces it on read-back
    // so a hand-edited / corrupted persisted payload doesn't surface
    // "stalled but missed" to the UI.
    const malformed = {
      ...v3Entry,
      id: 'malformed-1',
      outcome: 'missed',
      metReason: 'stalled',
      metAtMs: null,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [malformed],
    });
    expect(result.entries).toHaveLength(0);
  });

  it('drops an entry whose metReason is an unknown string', () => {
    const malformed = {
      ...v3Entry,
      id: 'malformed-2',
      outcome: 'met',
      metReason: 'bogus',
      metAtMs: HOUR_MS,
    };
    const result = normalizeDeferredObjectivePlanHistory({
      version: 4,
      entries: [malformed],
    });
    expect(result.entries).toHaveLength(0);
  });

  // v2.9.0 closeout hardening — `hourlyContributions` is the per-hour
  // delivery strip the postmortem renders. The recorder writes finite
  // `atMs`/`deliveredKWh`/`priceValue` and a known `tone`, but the
  // validator previously accepted any shape on the persisted array. A
  // tampered or downgraded payload could feed NaN price into the totals
  // or an unknown tone string into the bar-colour mapper.
  describe('hourlyContributions validation (v2.9 hardening)', () => {
    const wellFormedContribution = {
      atMs: HOUR_MS,
      endsAtMs: 2 * HOUR_MS,
      deliveredKWh: 1.2,
      priceValue: 0.85,
      tone: 'cheap' as const,
    };

    // Top-level helper so the migration-safety sibling assertion below
    // doesn't hit the max-nested-callbacks cap (describe → describe → it →
    // arrow = 4).
    const getId = (entry: { id: string }): string => entry.id;

    it('accepts well-formed hourlyContributions (round-trip)', () => {
      const entry = {
        ...v3Entry,
        id: 'hourly-ok',
        hourlyContributions: [
          wellFormedContribution,
          { atMs: HOUR_MS * 2, endsAtMs: (HOUR_MS * 2) + HOUR_MS, deliveredKWh: 0.9, priceValue: 1.1, tone: 'normal' },
          { atMs: HOUR_MS * 3, endsAtMs: (HOUR_MS * 3) + HOUR_MS, deliveredKWh: 0.5, priceValue: 2.4, tone: 'expensive' },
        ],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]!.hourlyContributions).toEqual(entry.hourlyContributions);
    });

    it('accepts deliveredKWh = 0 (zero-delivery hour still bar-stripped)', () => {
      // The recorder can emit a contribution with `deliveredKWh: 0` when an
      // hour closes with no progress delta but the resolver still produced a
      // price. The validator must accept zero so the postmortem doesn't
      // silently lose those bars.
      const entry = {
        ...v3Entry,
        id: 'hourly-zero',
        hourlyContributions: [{ ...wellFormedContribution, deliveredKWh: 0 }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(1);
    });

    it('drops an entry whose hourlyContributions atMs is not finite', () => {
      const entry = {
        ...v3Entry,
        id: 'hourly-bad-ms',
        hourlyContributions: [{ ...wellFormedContribution, atMs: Number.NaN }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(0);
    });

    it('drops an entry whose hourlyContributions atMs is non-positive', () => {
      const entry = {
        ...v3Entry,
        id: 'hourly-bad-ms-zero',
        hourlyContributions: [{ ...wellFormedContribution, atMs: 0 }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(0);
    });

    it('drops an entry whose hourlyContributions deliveredKWh is negative', () => {
      const entry = {
        ...v3Entry,
        id: 'hourly-neg-kwh',
        hourlyContributions: [{ ...wellFormedContribution, deliveredKWh: -0.1 }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(0);
    });

    it('drops an entry whose hourlyContributions deliveredKWh is NaN', () => {
      const entry = {
        ...v3Entry,
        id: 'hourly-nan-kwh',
        hourlyContributions: [{ ...wellFormedContribution, deliveredKWh: Number.NaN }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(0);
    });

    it('drops an entry whose hourlyContributions priceValue is NaN', () => {
      const entry = {
        ...v3Entry,
        id: 'hourly-nan-price',
        hourlyContributions: [{ ...wellFormedContribution, priceValue: Number.NaN }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(0);
    });

    it('drops an entry whose hourlyContributions priceValue is null', () => {
      // The contract types `priceValue` as `number` (not nullable). Recorder
      // rejects non-finite values, and null would surface as a runtime
      // TypeError when the postmortem multiplies it for the strip totals.
      const entry = {
        ...v3Entry,
        id: 'hourly-null-price',
        hourlyContributions: [{ ...wellFormedContribution, priceValue: null }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(0);
    });

    it('drops an entry whose hourlyContributions tone is an unknown string', () => {
      const entry = {
        ...v3Entry,
        id: 'hourly-bad-tone',
        hourlyContributions: [{ ...wellFormedContribution, tone: 'bogus' }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(0);
    });

    it('drops an entry whose hourlyContributions is not an array', () => {
      const entry = {
        ...v3Entry,
        id: 'hourly-not-array',
        hourlyContributions: 'not-an-array',
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [entry],
      });
      expect(result.entries).toHaveLength(0);
    });

    it('drops the malformed entry but keeps siblings (migration safety)', () => {
      const goodEntry = {
        ...v3Entry,
        id: 'hourly-sibling-ok',
        hourlyContributions: [wellFormedContribution],
      };
      const badEntry = {
        ...v3Entry,
        id: 'hourly-sibling-bad',
        hourlyContributions: [{ ...wellFormedContribution, tone: 'bogus' }],
      };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [goodEntry, badEntry],
      });
      const ids = result.entries.map(getId);
      expect(ids).toEqual(['hourly-sibling-ok']);
    });

    it('round-trips hourStartBookings on a compact record, zero bookings included', () => {
      const record = {
        ...normalizeDeferredObjectivePlanHistory({ version: 4, entries: [v3Entry] }).entries[0]!,
        hourStartBookings: [{ atMs: 0, endsAtMs: (0) + HOUR_MS, bookedKWh: 2.5 }, { atMs: HOUR_MS, endsAtMs: (HOUR_MS) + HOUR_MS, bookedKWh: 0 }],
      };
      const parsed = parseDeferredObjectivePlanHistory({ version: DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION, entries: [record] });
      if (parsed.state !== 'resolved') throw new Error('expected resolved');
      expect(parsed.snapshot.entries[0]!.hourStartBookings).toEqual(record.hourStartBookings);
    });

    it.each<[string, Record<string, unknown>]>([
      ['a negative booking', { atMs: HOUR_MS, endsAtMs: (HOUR_MS) + HOUR_MS, bookedKWh: -1 }],
      ['a NaN booking', { atMs: HOUR_MS, endsAtMs: (HOUR_MS) + HOUR_MS, bookedKWh: Number.NaN }],
      ['a non-finite hour', { atMs: Number.POSITIVE_INFINITY, endsAtMs: (Number.POSITIVE_INFINITY) + HOUR_MS, bookedKWh: 1 }],
      ['a negative hour', { atMs: -HOUR_MS, endsAtMs: (-HOUR_MS) + HOUR_MS, bookedKWh: 1 }],
      ['a missing booking', { atMs: HOUR_MS }],
    ])('rejects a compact record whose hourStartBookings carry %s', (_label, booking) => {
      const record = {
        ...normalizeDeferredObjectivePlanHistory({ version: 4, entries: [v3Entry] }).entries[0]!,
        hourStartBookings: [booking],
      };
      expect(parseDeferredObjectivePlanHistory({
        version: DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION, entries: [record],
      }).state).toBe('unavailable');
    });

    it('accepts a v3 entry that lacks hourlyContributions entirely', () => {
      // Legacy v3 entries (and v4 entries written before the hourly-strip
      // feed shipped) persist without `hourlyContributions`. The optional
      // field must be absent-tolerant so a single tightened validator
      // doesn't drop the bulk of pre-v2.9 prod history.
      const legacy = { ...v3Entry, id: 'hourly-legacy' };
      const result = normalizeDeferredObjectivePlanHistory({
        version: 4,
        entries: [legacy],
      });
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]!.hourlyContributions).toBeUndefined();
      // Nor hourStartBookings: absence is the legacy shape the readers fall back on.
      expect(result.entries[0]!.hourStartBookings).toBeUndefined();
    });
  });
});

describe('history v7 interval migration', () => {
  const record = () => normalizeDeferredObjectivePlanHistory({
    version: 4,
    entries: [{ ...baseEntry, id: 'interval-migration', originalPlan: null, finalPlan: null }],
  }).entries[0]!;

  it('preserves archived cost and promotes legacy hours to explicit intervals', () => {
    const legacy = {
      ...record(),
      totalCost: 12.34,
      deliveredKWh: 3,
      originalPlan: {
        hours: [{ startsAtMs: HOUR_MS, coversFromMs: HOUR_MS + 60_000, plannedKWh: 3, plannedUnitMilestone: 65 }],
        energyNeededKWh: 3, planStatus: 'on_track', revisedAtMs: HOUR_MS,
      },
      hourlyContributions: [{ atMs: HOUR_MS, deliveredKWh: 3, priceValue: 12.34 / 3, tone: 'normal' }],
      hourStartBookings: [{ atMs: HOUR_MS, bookedKWh: 3 }],
    };
    const migrated = normalizeDeferredObjectivePlanHistory({ version: 6, entries: [legacy] });
    expect(migrated.version).toBe(7);
    expect(migrated.entries[0]).toMatchObject({
      totalCost: 12.34, deliveredKWh: 3,
      originalPlan: { hours: [{
        startsAtMs: HOUR_MS, endsAtMs: 2 * HOUR_MS, coversFromMs: HOUR_MS + 60_000, plannedUnitMilestone: 65,
      }] },
      hourlyContributions: [{ atMs: HOUR_MS, endsAtMs: 2 * HOUR_MS }],
      hourStartBookings: [{ atMs: HOUR_MS, endsAtMs: 2 * HOUR_MS }],
    });
  });

  it('requires endpoints in v7 and preserves quarter intervals on round-trip', () => {
    const current = {
      ...record(),
      hourlyContributions: [{
        atMs: HOUR_MS, endsAtMs: HOUR_MS * 1.25, deliveredKWh: 0.5, priceValue: 2, tone: 'normal',
      }],
      hourStartBookings: [{ atMs: HOUR_MS, endsAtMs: HOUR_MS * 1.25, bookedKWh: 0.5 }],
    };
    expect(normalizeDeferredObjectivePlanHistory({ version: 7, entries: [current] }).entries).toEqual([current]);
    expect(parseDeferredObjectivePlanHistory({
      version: 7, entries: [{ ...current, hourStartBookings: [{ atMs: HOUR_MS, bookedKWh: 0.5 }] }],
    }).state).toBe('unavailable');
  });
});

describe('archived device idle outcome', () => {
  it('round-trips incomplete metered energy and rejects a device-idle temperature entry', () => {
    const entry = {
      ...toPlanHistoryRecord({ ...baseEntry, id: 'idle-run', originalPlan: null, finalPlan: null }),
      objectiveKind: 'energy',
      outcome: 'device_idle',
      metAtMs: null,
      targetValue: 8,
      startProgressValue: 0,
      finalProgressValue: 3,
      deliveredKWh: 3,
      deliveryExplanation: {
        kind: 'recorded',
        primary: { kind: 'blocked', cause: 'device_not_accepting' },
        contributors: ['device_not_accepting'],
        intervals: [{ fromMs: 0, toMs: HOUR_MS, cause: 'device_not_accepting' }],
      },
    };
    const version = DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION;
    expect(parseDeferredObjectivePlanHistory({ version, entries: [entry] })).toMatchObject({
      state: 'resolved',
      snapshot: { entries: [entry] },
    });
    expect(parseDeferredObjectivePlanHistory({
      version, entries: [{ ...entry, objectiveKind: 'temperature' }],
    })).toEqual({ state: 'unavailable' });
  });
});
