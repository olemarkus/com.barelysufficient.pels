import {
  resolveSustainableHeatingPowerKw,
  SustainableHeatingPowerLearner,
  type HeatingDemandObservation,
} from '../../lib/objectives/sustainableHeatingPower';
import { updateDeviceObjectiveProfile } from '../../lib/objectives/profiles';
import { isPlausiblePowerTrackerState } from '../../lib/power/trackerStateGuards';
import type { PowerTrackerState } from '../../lib/power/trackerTypes';

const MINUTE_MS = 60_000;
const START_MS = Date.UTC(2026, 0, 1);
const DEVICE_ID = 'heating-device';

const initialState: PowerTrackerState = {
  objectiveProfiles: {
    [DEVICE_ID]: {
      updatedAtMs: START_MS,
      lastSample: { observedAtMs: START_MS, value: 18 },
      acceptedSamples: 0,
      rejectedSamples: 0,
    },
  },
};

const windows = (state: PowerTrackerState) => (
  state.objectiveProfiles?.[DEVICE_ID]?.sustainableHeatingPowerSamples
);

const observe = (cumulativeEnergyKWh: number, targetC = 21, coveredSinceMs = START_MS) => (
  new Map<string, HeatingDemandObservation>([[DEVICE_ID, { cumulativeEnergyKWh, targetC, coveredSinceMs }]])
);

describe('sustainable heating power', () => {
  it('learns from energy delivered between ticks even when each tick falls at the start of an on-cycle', () => {
    const learner = new SustainableHeatingPowerLearner();
    let state = initialState;
    for (let halfMinute = 0; halfMinute <= 8 * 30; halfMinute += 1) {
      // A 1 kW element delivers heat for 16.5 seconds between each 30-second tick.
      const deliveredKWh = halfMinute * 16.5 / 3600;
      const atMs = START_MS + halfMinute * MINUTE_MS / 2;
      state = learner.sample(state, observe(2 + deliveredKWh), atMs);
      if (halfMinute === 6 * 30) {
        expect(windows(state)).toHaveLength(3);
        expect(resolveSustainableHeatingPowerKw(state, DEVICE_ID, atMs)).toBeNull();
      }
    }
    expect(windows(state)).toHaveLength(4);
    expect(resolveSustainableHeatingPowerKw(state, DEVICE_ID, START_MS + 120 * MINUTE_MS)).toBeCloseTo(0.55);
    expect(state.objectiveProfiles?.[DEVICE_ID]?.lastSample).toBe(initialState.objectiveProfiles?.[DEVICE_ID]?.lastSample);
  });

  it('skips entirely unpowered windows and replaces older windows when the heater improves', () => {
    const learner = new SustainableHeatingPowerLearner();
    let state = initialState;
    for (let minute = 0; minute <= 13 * 30; minute += 1) {
      const deliveredKWh = (Math.min(minute, 4 * 30) * 0.55 + Math.max(0, minute - 5 * 30) * 0.9) / 60;
      state = learner.sample(state, observe(deliveredKWh), START_MS + minute * MINUTE_MS);
      if (minute === 5 * 30) {
        expect(windows(state)).toHaveLength(4);
        expect(resolveSustainableHeatingPowerKw(state, DEVICE_ID, START_MS + minute * MINUTE_MS)).toBeCloseTo(0.55);
      }
    }
    expect(windows(state)).toHaveLength(8);
    expect(resolveSustainableHeatingPowerKw(state, DEVICE_ID, START_MS + 13 * 30 * MINUTE_MS)).toBeCloseTo(0.9);
  });

  it('does not learn when the observed energy stays unchanged throughout multiple windows', () => {
    const learner = new SustainableHeatingPowerLearner();
    let state = initialState;
    for (let minute = 0; minute <= 120; minute += 1) {
      state = learner.sample(state, observe(2), START_MS + minute * MINUTE_MS);
    }
    expect(state).toBe(initialState);
    expect(resolveSustainableHeatingPowerKw(state, DEVICE_ID, START_MS + 120 * MINUTE_MS)).toBeNull();
  });

  it.each([
    'missing reads over two minutes', 'interrupted coverage', 'changed target', 'sampling gap', 'restart', 'clock rollback',
    'decreasing energy',
  ])(
    'drops partially accumulated evidence after %s',
    (interruption) => {
      let learner = new SustainableHeatingPowerLearner();
      let state = initialState;
      for (let minute = 0; minute < 25; minute += 1) {
        state = learner.sample(state, observe(minute / 60), START_MS + minute * MINUTE_MS);
      }
      const interruptionAtMs = START_MS + 25 * MINUTE_MS;
      if (interruption === 'restart') learner = new SustainableHeatingPowerLearner();
      if (interruption === 'missing reads over two minutes') {
        for (let missingMinute = 25; missingMinute <= 27; missingMinute += 1) {
          state = learner.sample(state, new Map(), START_MS + missingMinute * MINUTE_MS);
        }
      }
      let resumeMinute = 26;
      if (interruption === 'sampling gap' || interruption === 'missing reads over two minutes') resumeMinute = 28;
      if (interruption === 'clock rollback') resumeMinute = 20;
      const targetC = interruption === 'changed target' ? 22 : 21;
      const coveredSinceMs = interruption === 'interrupted coverage' ? interruptionAtMs : START_MS;
      const baselineKWh = interruption === 'decreasing energy' ? 0 : resumeMinute / 60;
      for (let elapsedMinutes = 0; elapsedMinutes < 30; elapsedMinutes += 1) {
        const atMs = START_MS + (resumeMinute + elapsedMinutes) * MINUTE_MS;
        state = learner.sample(state, observe(baselineKWh + elapsedMinutes * 0.5 / 60, targetC, coveredSinceMs), atMs);
      }
      expect(state).toBe(initialState);
      state = learner.sample(
        state, observe(baselineKWh + 0.25, targetC, coveredSinceMs), START_MS + (resumeMinute + 30) * MINUTE_MS,
      );
      expect(windows(state)).toHaveLength(1);
      expect(windows(state)?.[0]?.averagePowerKw).toBeCloseTo(0.5);
    },
  );

  it('keeps a window across a skipped read when the next observation proves continuous delivery', () => {
    const learner = new SustainableHeatingPowerLearner();
    let state = initialState;
    for (let minute = 0; minute <= 30; minute += 1) {
      const demand = minute === 17 ? new Map() : observe(minute / 60);
      state = learner.sample(state, demand, START_MS + minute * MINUTE_MS);
    }
    expect(windows(state)).toEqual([{ endedAtMs: START_MS + 30 * MINUTE_MS, averagePowerKw: 1 }]);
  });

  it('divides by the measured elapsed time when a tick first crosses 30 minutes', () => {
    const learner = new SustainableHeatingPowerLearner();
    let state = learner.sample(initialState, observe(0), START_MS);
    for (let minute = 1; minute <= 31; minute += 2) {
      state = learner.sample(state, observe(minute / 60), START_MS + minute * MINUTE_MS);
    }
    expect(windows(state)).toHaveLength(1);
    expect(windows(state)?.[0]?.averagePowerKw).toBeCloseTo(1);
  });

  it('retains completed observations across restart and expires them individually', () => {
    const learner = new SustainableHeatingPowerLearner();
    let state = initialState;
    for (let minute = 0; minute <= 120; minute += 1) {
      state = learner.sample(state, observe(minute * 0.75 / 60), START_MS + minute * MINUTE_MS);
    }
    const restored: unknown = JSON.parse(JSON.stringify(state));
    if (!isPlausiblePowerTrackerState(restored)) throw new Error('Failed to read saved heating samples');
    const twoWeeksMs = 14 * 24 * 60 * MINUTE_MS;
    expect(resolveSustainableHeatingPowerKw(restored, DEVICE_ID, START_MS + twoWeeksMs)).toBeCloseTo(0.75);
    expect(resolveSustainableHeatingPowerKw(restored, DEVICE_ID, START_MS + twoWeeksMs + 31 * MINUTE_MS)).toBeNull();
    expect(isPlausiblePowerTrackerState(initialState)).toBe(true);

    const previousProfile = restored.objectiveProfiles?.[DEVICE_ID];
    const nextProfile = updateDeviceObjectiveProfile(
      previousProfile, { observedAtMs: START_MS + 121 * MINUTE_MS, value: 18.5, crediblePowerW: 750 },
      DEVICE_ID, 'Heater', undefined,
    );
    expect(nextProfile.sustainableHeatingPowerSamples).toBe(previousProfile?.sustainableHeatingPowerSamples);
  });

  it('rejects an oversized, out-of-order or unpowered persisted sample buffer', () => {
    const earlier = { endedAtMs: START_MS, averagePowerKw: 0.5 };
    const later = { endedAtMs: START_MS + MINUTE_MS, averagePowerKw: 0.6 };
    for (const samples of [
      Array.from({ length: 9 }, (_, index) => ({ ...earlier, endedAtMs: START_MS + index * MINUTE_MS })),
      [later, earlier],
      [{ ...earlier, averagePowerKw: 0 }],
    ]) {
      const state = {
        objectiveProfiles: {
          [DEVICE_ID]: {
            ...initialState.objectiveProfiles?.[DEVICE_ID],
            sustainableHeatingPowerSamples: samples,
          },
        },
      };
      expect(isPlausiblePowerTrackerState(state)).toBe(false);
    }
  });
});
