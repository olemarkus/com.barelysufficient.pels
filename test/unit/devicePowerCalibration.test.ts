import { describe, expect, it } from 'vitest';
import {
  createEmptyPowerCalibrationSnapshot,
  getStepPowerKw,
  hasRecentDrawAt,
  isStepCalibrationConfident,
  POWER_CALIBRATION_VERSION,
  pruneStale,
  recordSample,
  type RecordSampleInput,
} from '../../lib/device/devicePowerCalibration';
import type { PowerCalibrationSnapshot } from '../../packages/contracts/src/powerCalibration';

const baseSample = (overrides: Partial<RecordSampleInput> = {}): RecordSampleInput => ({
  deviceId: 'dev1',
  stepId: 'high',
  measuredPowerKw: 2.75,
  nameplateKw: 3,
  // Default to undefined so the freshness gate is opt-in per test.
  dataObservedAtMs: undefined,
  nowMs: 0,
  ...overrides,
});

// A confident `dev1`/`high` step as persistence hands it over, so a test can
// start from a learned power without replaying the samples that built it.
const persistedConfidentStep = (observedKw: number, nameplateAtSampleKw: number): PowerCalibrationSnapshot => ({
  version: POWER_CALIBRATION_VERSION,
  devices: {
    dev1: {
      steps: {
        high: { observedKw, nameplateAtSampleKw, samples: 10, sustainedSeconds: 600, lastSampleMs: 0 },
      },
      lastTouchedMs: 0,
    },
  },
});

describe('recordSample acceptance gates', () => {
  it('rejects invalid input', () => {
    const snapshot = createEmptyPowerCalibrationSnapshot();
    const outcome = recordSample(snapshot, baseSample({ deviceId: '' }));
    expect(outcome.accepted).toBe(false);
    if (!outcome.accepted) expect(outcome.reason).toBe('invalid_input');
  });

  it('rejects when nameplate is zero or negative', () => {
    const snapshot = createEmptyPowerCalibrationSnapshot();
    const outcome = recordSample(snapshot, baseSample({ nameplateKw: 0 }));
    expect(outcome.accepted).toBe(false);
    if (!outcome.accepted) expect(outcome.reason).toBe('no_nameplate');
  });

  it('rejects when measured is below the active floor', () => {
    const snapshot = createEmptyPowerCalibrationSnapshot();
    // 3 kW nameplate ⇒ floor = max(0.05, 0.3) = 0.3 kW
    const outcome = recordSample(snapshot, baseSample({ measuredPowerKw: 0.2 }));
    expect(outcome.accepted).toBe(false);
    if (!outcome.accepted) expect(outcome.reason).toBe('below_floor');
  });

  it('rejects when measured is at or below the step underneath', () => {
    const snapshot = createEmptyPowerCalibrationSnapshot();
    const equalToLower = recordSample(snapshot, baseSample({
      measuredPowerKw: 1.25,
      nameplateKw: 1.75,
      lowerStepCeilingKw: 1.25,
    }));
    expect(equalToLower.accepted).toBe(false);
    if (!equalToLower.accepted) expect(equalToLower.reason).toBe('below_lower_step');

    const belowLower = recordSample(snapshot, baseSample({
      measuredPowerKw: 1.1,
      nameplateKw: 1.75,
      lowerStepCeilingKw: 1.25,
    }));
    expect(belowLower.accepted).toBe(false);
    if (!belowLower.accepted) expect(belowLower.reason).toBe('below_lower_step');
  });

  it('rejects when measured is above the configured step ceiling', () => {
    const snapshot = createEmptyPowerCalibrationSnapshot();
    const outcome = recordSample(snapshot, baseSample({
      measuredPowerKw: 1.81,
      nameplateKw: 1.25,
    }));
    expect(outcome.accepted).toBe(false);
    if (!outcome.accepted) expect(outcome.reason).toBe('above_step_ceiling');
  });

  it('rejects stale observations', () => {
    const snapshot = createEmptyPowerCalibrationSnapshot();
    const outcome = recordSample(snapshot, baseSample({
      nowMs: 120_000,
      dataObservedAtMs: 0,
    }));
    expect(outcome.accepted).toBe(false);
    if (!outcome.accepted) expect(outcome.reason).toBe('stale_observation');
  });

  it('rejects a lowest-rung draw below 30 % of the step nameplate', () => {
    // Production's single-phase 6 A charger rung (6 A x 230 V = 1.38 kW) has no
    // rung beneath, and trickle/paused draws like these cleared the 10 % active
    // floor (0.138 kW), so version 1 learned them. The step floor is 0.414 kW.
    const snapshot = createEmptyPowerCalibrationSnapshot();
    for (const measuredPowerKw of [0.149, 0.2, 0.4]) {
      const outcome = recordSample(snapshot, baseSample({ stepId: '6a', measuredPowerKw, nameplateKw: 1.38 }));
      expect(outcome.accepted).toBe(false);
      if (!outcome.accepted) expect(outcome.reason).toBe('below_step_floor');
    }
  });

  it('learns a single-phase car on a lowest rung configured three-phase', () => {
    // 6 A x 690 W/A = 4.14 kW configured; a single-phase car draws 1.38 kW, a
    // third of nameplate, and must stay learnable.
    const outcome = recordSample(createEmptyPowerCalibrationSnapshot(), baseSample({
      stepId: '6a',
      measuredPowerKw: 1.38,
      nameplateKw: 4.14,
    }));
    expect(outcome.accepted).toBe(true);
    if (outcome.accepted) expect(outcome.snapshot.devices.dev1.steps['6a'].observedKw).toBeCloseTo(1.38);
  });

  it('keeps the rung-beneath reason where that guard is the stricter one', () => {
    // 10 A rung (2.3 kW) above an 8 A rung (1.84 kW): 0.5 kW is under both the
    // step floor (0.69 kW) and the rung beneath, and the rung beneath answers.
    const outcome = recordSample(createEmptyPowerCalibrationSnapshot(), baseSample({
      stepId: '10a',
      measuredPowerKw: 0.5,
      nameplateKw: 2.3,
      lowerStepCeilingKw: 1.84,
    }));
    expect(outcome.accepted).toBe(false);
    if (!outcome.accepted) expect(outcome.reason).toBe('below_lower_step');
  });

  it('accepts any in-band sample for a confident step: the band is the only bound', () => {
    // 1.3 kW learned against a 1.38 kW nameplate. 0.42 kW is under a third of
    // the learned power but above the 0.414 kW step floor, so it is learned;
    // 0.40 kW is under the floor and rejected there.
    const snapshot = persistedConfidentStep(1.3, 1.38);
    const inBand = recordSample(snapshot, baseSample({ nowMs: 70_000, measuredPowerKw: 0.42, nameplateKw: 1.38 }));
    expect(inBand.accepted).toBe(true);
    const belowFloor = recordSample(snapshot, baseSample({ nowMs: 70_000, measuredPowerKw: 0.4, nameplateKw: 1.38 }));
    expect(belowFloor.accepted).toBe(false);
    if (!belowFloor.accepted) expect(belowFloor.reason).toBe('below_step_floor');
  });
});

describe('EMA updates and confidence gates', () => {
  it('initialises observedKw to the first sample value', () => {
    const snapshot = createEmptyPowerCalibrationSnapshot();
    const outcome = recordSample(snapshot, baseSample({ measuredPowerKw: 2.75 }));
    expect(outcome.accepted).toBe(true);
    if (!outcome.accepted) return;
    const step = outcome.snapshot.devices.dev1.steps.high;
    expect(step.observedKw).toBeCloseTo(2.75);
    expect(step.samples).toBe(1);
  });

  it('returns nameplate before confidence is reached', () => {
    let snapshot = createEmptyPowerCalibrationSnapshot();
    const outcome = recordSample(snapshot, baseSample({ measuredPowerKw: 2.5 }));
    if (outcome.accepted) snapshot = outcome.snapshot;
    expect(getStepPowerKw(snapshot, 'dev1', 'high', 3)).toBe(3);
  });

  it('once confident, the learned power can sit below the configured step ceiling', () => {
    let snapshot = createEmptyPowerCalibrationSnapshot();
    for (let i = 0; i < 6; i += 1) {
      const outcome = recordSample(snapshot, baseSample({
        nowMs: i * 70_000,
        measuredPowerKw: 2.5,
      }));
      if (outcome.accepted) snapshot = outcome.snapshot;
    }
    expect(getStepPowerKw(snapshot, 'dev1', 'high', 3)).toBeCloseTo(2.5, 1);
  });

  it('falls back to current nameplate when a confident entry was learned for different step watts', () => {
    let snapshot = createEmptyPowerCalibrationSnapshot();
    for (let i = 0; i < 6; i += 1) {
      const outcome = recordSample(snapshot, baseSample({
        nowMs: i * 70_000,
        measuredPowerKw: 1.7,
        nameplateKw: 2,
      }));
      if (outcome.accepted) snapshot = outcome.snapshot;
    }

    expect(getStepPowerKw(snapshot, 'dev1', 'high', 2)).toBeCloseTo(1.7, 1);
    expect(getStepPowerKw(snapshot, 'dev1', 'high', 3)).toBe(3);
    expect(isStepCalibrationConfident(snapshot, 'dev1', 'high', 3)).toBe(false);
  });

  it('does not learn above the configured step ceiling', () => {
    let snapshot = createEmptyPowerCalibrationSnapshot();
    for (let i = 0; i < 6; i += 1) {
      const outcome = recordSample(snapshot, baseSample({
        nowMs: i * 70_000,
        measuredPowerKw: 2.9,
        nameplateKw: 3,
      }));
      if (outcome.accepted) snapshot = outcome.snapshot;
    }
    expect(getStepPowerKw(snapshot, 'dev1', 'high', 3)).toBeCloseTo(2.9, 1);

    const overCeiling = recordSample(snapshot, baseSample({
      nowMs: 7 * 70_000,
      measuredPowerKw: 3.4,
      nameplateKw: 3,
    }));
    expect(overCeiling.accepted).toBe(false);
    if (!overCeiling.accepted) expect(overCeiling.reason).toBe('above_step_ceiling');
    expect(getStepPowerKw(snapshot, 'dev1', 'high', 3)).toBeCloseTo(2.9, 1);
  });
});

describe('nameplate-change reset', () => {
  it('clears existing observations when nameplate drifts beyond tolerance', () => {
    let snapshot = createEmptyPowerCalibrationSnapshot();
    for (let i = 0; i < 6; i += 1) {
      const outcome = recordSample(snapshot, baseSample({
        nowMs: i * 70_000,
        measuredPowerKw: 1.7,
        nameplateKw: 2,
      }));
      if (outcome.accepted) snapshot = outcome.snapshot;
    }
    expect(snapshot.devices.dev1.steps.high.samples).toBeGreaterThanOrEqual(5);

    const after = recordSample(snapshot, baseSample({
      nowMs: 10 * 70_000,
      measuredPowerKw: 2.6,
      nameplateKw: 3,
    }));
    expect(after.accepted).toBe(true);
    if (!after.accepted) return;
    expect(after.reset).toBe(true);
    expect(after.snapshot.devices.dev1.steps.high.samples).toBe(1);
    expect(after.snapshot.devices.dev1.steps.high.nameplateAtSampleKw).toBe(3);
  });

  it('keeps existing observations when nameplate moves within tolerance', () => {
    let snapshot = createEmptyPowerCalibrationSnapshot();
    for (let i = 0; i < 6; i += 1) {
      const outcome = recordSample(snapshot, baseSample({
        nowMs: i * 70_000,
        measuredPowerKw: 1.7,
        nameplateKw: 2,
      }));
      if (outcome.accepted) snapshot = outcome.snapshot;
    }
    const after = recordSample(snapshot, baseSample({
      nowMs: 10 * 70_000,
      measuredPowerKw: 1.75,
      nameplateKw: 2.005,
    }));
    expect(after.accepted).toBe(true);
    if (!after.accepted) return;
    expect(after.reset).toBe(false);
    expect(after.snapshot.devices.dev1.steps.high.samples).toBeGreaterThan(1);
  });
});

describe('hasRecentDrawAt', () => {
  it('returns false when there is no entry for the step', () => {
    const empty = createEmptyPowerCalibrationSnapshot();
    expect(hasRecentDrawAt({
      snapshot: empty, deviceId: 'dev1', stepId: 'high', windowMs: 10_000, nowMs: 0,
    })).toBe(false);
  });

  it('returns true within the window when observed value clears the floor', () => {
    const empty = createEmptyPowerCalibrationSnapshot();
    const first = recordSample(empty, baseSample({ nowMs: 0, measuredPowerKw: 2.75 }));
    if (!first.accepted) throw new Error('expected accepted sample');
    expect(hasRecentDrawAt({
      snapshot: first.snapshot, deviceId: 'dev1', stepId: 'high', windowMs: 60_000, nowMs: 30_000,
    })).toBe(true);
    expect(hasRecentDrawAt({
      snapshot: first.snapshot, deviceId: 'dev1', stepId: 'high', windowMs: 60_000, nowMs: 120_000,
    })).toBe(false);
  });

  it('returns false when the current step watts no longer match the learned nameplate', () => {
    const empty = createEmptyPowerCalibrationSnapshot();
    const first = recordSample(empty, baseSample({ nowMs: 0, measuredPowerKw: 2.75, nameplateKw: 3 }));
    if (!first.accepted) throw new Error('expected accepted sample');
    expect(hasRecentDrawAt({
      snapshot: first.snapshot,
      deviceId: 'dev1',
      stepId: 'high',
      windowMs: 60_000,
      nowMs: 30_000,
      nameplateKw: 4,
    })).toBe(false);
  });

  it('returns false when observed value is below the floor', () => {
    const empty = createEmptyPowerCalibrationSnapshot();
    const first = recordSample(empty, baseSample({ nowMs: 0, measuredPowerKw: 2.75 }));
    if (!first.accepted) throw new Error('expected accepted sample');
    expect(hasRecentDrawAt({
      snapshot: first.snapshot,
      deviceId: 'dev1',
      stepId: 'high',
      windowMs: 60_000,
      nowMs: 30_000,
      minKw: 5,
    })).toBe(false);
  });
});

describe('pruneStale', () => {
  it('removes device entries older than the threshold', () => {
    const empty = createEmptyPowerCalibrationSnapshot();
    const first = recordSample(empty, baseSample({ nowMs: 0 }));
    if (!first.accepted) throw new Error('expected accepted sample');
    const pruned = pruneStale(first.snapshot, 1_000, 60_000);
    expect(pruned.devices.dev1).toBeUndefined();
  });

  it('keeps fresh device entries', () => {
    const empty = createEmptyPowerCalibrationSnapshot();
    const first = recordSample(empty, baseSample({ nowMs: 0 }));
    if (!first.accepted) throw new Error('expected accepted sample');
    const pruned = pruneStale(first.snapshot, 60_000, 30_000);
    expect(pruned.devices.dev1).toBeDefined();
  });

  it('is a no-op when nothing changes', () => {
    const empty = createEmptyPowerCalibrationSnapshot();
    expect(pruneStale(empty, 60_000, 30_000)).toBe(empty);
  });
});
