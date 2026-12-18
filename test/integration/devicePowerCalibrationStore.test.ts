import { describe, expect, it, vi } from 'vitest';
import {
  PowerCalibrationStore,
  createPowerCalibrationRepository,
} from '../../lib/device/devicePowerCalibrationStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import type {
  MeasuredPowerObservedProbe,
  ReportedStepObservedProbe,
  SteppedLoadDescriptorProbe,
  SteppedLoadProfile,
  TargetDeviceSnapshot,
} from '../../packages/contracts/src/types';
import { captureLogger } from '../utils/loggerCapture';

const CONNECTED_300_PROFILE: SteppedLoadProfile = {
  steps: [
    { id: 'off', planningPowerW: 0 },
    { id: 'low', planningPowerW: 1250 },
    { id: 'medium', planningPowerW: 1750 },
    { id: 'max', planningPowerW: 3000 },
  ],
};

const baseDeviceSnapshot = (
  overrides: Partial<
    TargetDeviceSnapshot & MeasuredPowerObservedProbe
    & SteppedLoadDescriptorProbe & ReportedStepObservedProbe
  > = {},
): TargetDeviceSnapshot & MeasuredPowerObservedProbe
  & SteppedLoadDescriptorProbe & ReportedStepObservedProbe => ({
  id: 'hoiax-1',
  name: 'Hoiax',
  targets: [],
  controlModel: 'stepped_load',
  steppedLoadProfile: CONNECTED_300_PROFILE,
  reportedStepId: 'max',
  measuredPowerKw: 2.75,
  binaryControl: { on: true },
  lastFreshDataMs: 0,
  ...overrides,
}) as TargetDeviceSnapshot;

const memoryStore = (db: UserdataDatabase = openUserdataDatabase(IN_MEMORY_DATABASE)): PowerCalibrationStore => (
  new PowerCalibrationStore(createPowerCalibrationRepository(db))
);

const rowCount = (db: UserdataDatabase): number => (
  (db.prepare('SELECT COUNT(*) AS n FROM power_calibration_devices').get() as { n: number }).n
);
const totalChanges = (db: UserdataDatabase): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

const step = (observedKw: number, nameplateAtSampleKw: number, lastSampleMs = 1_000): Record<string, unknown> => ({
  observedKw,
  nameplateAtSampleKw,
  samples: 100,
  sustainedSeconds: 6_000,
  lastSampleMs,
});

describe('PowerCalibrationStore.ingestDeviceSnapshot', () => {
  it('records a sample for a confirmed stepped-load snapshot', () => {
    const store = memoryStore();
    const outcome = store.ingestDeviceSnapshot(baseDeviceSnapshot({ lastFreshDataMs: 0 }), 0);
    expect(outcome?.accepted).toBe(true);
    expect(store.getSnapshot().devices['hoiax-1'].steps.max.observedKw).toBeCloseTo(2.75);
  });

  it('returns null when there is no reported step (assumed-step fallback only)', () => {
    // Sampling on an assumed step would attribute measured power to a step the
    // device may never have visited. The producer only sets `reportedStepId`
    // from real native/flow telemetry, so its absence is the eligibility gate.
    const store = memoryStore();
    const outcome = store.ingestDeviceSnapshot(baseDeviceSnapshot({ reportedStepId: undefined }), 0);
    expect(outcome).toBeNull();
  });

  // The former pending-step-command ingest guard was removed in the snapshot
  // decomposition: the step command status is app-layer decoration the raw
  // `getSnapshot()` ingest path never carried, so the guard was an
  // always-false no-op in production. A real pending signal will be wired in a
  // later slice (see the note in `lib/device/devicePowerCalibrationStore.ts`).

  it('returns null for off-step reports (planning 0W)', () => {
    const store = memoryStore();
    const outcome = store.ingestDeviceSnapshot(baseDeviceSnapshot({
      reportedStepId: 'off',
      measuredPowerKw: 0,
    }), 0);
    expect(outcome).toBeNull();
  });

  it('rejects samples above the reported step configured power', () => {
    const store = memoryStore();
    const outcome = store.ingestDeviceSnapshot(baseDeviceSnapshot({
      reportedStepId: 'low',
      measuredPowerKw: 1.81,
    }), 0);
    expect(outcome?.accepted).toBe(false);
    if (outcome && !outcome.accepted) expect(outcome.reason).toBe('above_step_ceiling');
    expect(store.getSnapshot().devices['hoiax-1']).toBeUndefined();
  });

  it('rejects samples at or below the configured power for the step underneath', () => {
    const store = memoryStore();
    const outcome = store.ingestDeviceSnapshot(baseDeviceSnapshot({
      reportedStepId: 'medium',
      measuredPowerKw: 1.25,
    }), 0);
    expect(outcome?.accepted).toBe(false);
    if (outcome && !outcome.accepted) expect(outcome.reason).toBe('below_lower_step');
    expect(store.getSnapshot().devices['hoiax-1']).toBeUndefined();
  });

  it('records samples inside the reported step power band', () => {
    const store = memoryStore();
    const outcome = store.ingestDeviceSnapshot(baseDeviceSnapshot({
      reportedStepId: 'medium',
      measuredPowerKw: 1.5,
    }), 0);
    expect(outcome?.accepted).toBe(true);
    expect(store.getSnapshot().devices['hoiax-1'].steps.medium.observedKw).toBeCloseTo(1.5);
  });

  it('returns null for snapshots without a stepped-load profile', () => {
    const store = memoryStore();
    const outcome = store.ingestDeviceSnapshot({
      id: 'binary-1',
      name: 'Lamp',
      targets: [],
      binaryControl: { on: true },
      measuredPowerKw: 0.05,
    } as unknown as TargetDeviceSnapshot, 0);
    expect(outcome).toBeNull();
  });

  it('returns null without a finite lastFreshDataMs', () => {
    // Without freshness, the per-sample freshness gate inside `recordSample`
    // would short-circuit; the eligibility predicate must filter these out.
    const store = memoryStore();
    const outcome = store.ingestDeviceSnapshot(
      baseDeviceSnapshot({ lastFreshDataMs: undefined }),
      0,
    );
    expect(outcome).toBeNull();
  });
});

describe('PowerCalibrationStore persistence', () => {
  it('writes an accepted sample through, one row per device, and reads it back on the next boot', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = memoryStore(db);
    expect(store.getSnapshot().devices).toEqual({});
    store.ingestDeviceSnapshot(baseDeviceSnapshot(), 0);
    store.ingestDeviceSnapshot(baseDeviceSnapshot({ id: 'hoiax-2' }), 0);
    expect(rowCount(db)).toBe(2);
    expect(memoryStore(db).getSnapshot()).toEqual(store.getSnapshot());
  });

  it('rewrites only the device the sample changed', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = memoryStore(db);
    store.ingestDeviceSnapshot(baseDeviceSnapshot(), 0);
    store.ingestDeviceSnapshot(baseDeviceSnapshot({ id: 'hoiax-2' }), 0);
    const before = totalChanges(db);
    store.ingestDeviceSnapshot(baseDeviceSnapshot({ measuredPowerKw: 2.8, lastFreshDataMs: 30_000 }), 30_000);
    expect(totalChanges(db) - before).toBe(1);
  });

  it('a rejected sample writes nothing', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = memoryStore(db);
    const before = totalChanges(db);
    store.ingestDeviceSnapshot(baseDeviceSnapshot({ reportedStepId: 'low', measuredPowerKw: 1.81 }), 0);
    expect(totalChanges(db) - before).toBe(0);
  });

  it('prunes devices untouched past the retention, on disk too', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = memoryStore(db);
    store.ingestDeviceSnapshot(baseDeviceSnapshot(), 0);
    store.ingestDeviceSnapshot(baseDeviceSnapshot({ id: 'hoiax-2', lastFreshDataMs: 50_000 }), 50_000);
    store.prune(80_000, 60_000);
    expect(Object.keys(store.getSnapshot().devices)).toEqual(['hoiax-2']);
    expect(Object.keys(memoryStore(db).getSnapshot().devices)).toEqual(['hoiax-2']);
  });

  it('deletes a row that does not read as a device, and keeps the steps that read in one that does', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    memoryStore(db).ingestDeviceSnapshot(baseDeviceSnapshot(), 0);
    const insert = db.prepare('INSERT INTO power_calibration_devices (device_id, calibration_json) VALUES (?, ?)');
    insert.run('broken', '{not json');
    insert.run('no-steps', JSON.stringify({ lastTouchedMs: 1 }));
    insert.run('partial', JSON.stringify({ lastTouchedMs: 1, steps: { ok: step(1, 2), bad: { observedKw: 'x' } } }));
    const capture = captureLogger();
    try {
      const devices = memoryStore(db).getSnapshot().devices;
      expect(Object.keys(devices).sort()).toEqual(['hoiax-1', 'partial']);
      expect(Object.keys(devices.partial.steps)).toEqual(['ok']);
      expect(capture.findEvents('userdata_row_quarantined')).toHaveLength(2);
    } finally {
      capture.restore();
    }
    expect(rowCount(db)).toBe(2);
  });

  it('keeps a sample whose write failed, and writes it with the next one', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = memoryStore(db);
    const capture = captureLogger();
    const stringify = vi.spyOn(JSON, 'stringify').mockImplementationOnce(() => { throw new Error('disk full'); });
    try {
      expect(store.ingestDeviceSnapshot(baseDeviceSnapshot(), 0)?.accepted).toBe(true);
      expect(capture.findEvent('power_calibration_persist_failed')).toBeDefined();
    } finally {
      stringify.mockRestore();
      capture.restore();
    }
    expect(store.getSnapshot().devices['hoiax-1'].steps.max.observedKw).toBeCloseTo(2.75);
    expect(rowCount(db)).toBe(0);
    store.ingestDeviceSnapshot(baseDeviceSnapshot({ id: 'hoiax-2' }), 0);
    expect(memoryStore(db).getSnapshot()).toEqual(store.getSnapshot());
  });
});
