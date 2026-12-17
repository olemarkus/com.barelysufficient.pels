import type { ObjectiveProfiles } from './profileLadder';
import type {
  DeviceObjectiveProfile, SustainableHeatingPowerSample,
} from '../../packages/contracts/src/objectiveProfileTypes';
import { getDebugEmitter } from '../logging/logger';
import type { HeatingDemandObservation } from '../ports/heatingDemandObservation';
import { SUSTAINABLE_HEATING_POWER_SAMPLE_LIMIT, type PowerTrackerState } from '../power/trackerTypes';
import { addPerfDuration } from '../utils/perfCounters';
import { OBJECTIVE_PROFILE_SAMPLE_HORIZON_MS } from './bands';

const WINDOW_MS = 30 * 60_000;
const MAX_SAMPLING_GAP_MS = 2 * 60_000;
const MIN_WINDOWS = 4;
const HOUR_MS = 60 * 60_000;

const emitProfileDebug = getDebugEmitter('objective_profiles', 'objective_profiles');

export type { HeatingDemandObservation } from '../ports/heatingDemandObservation';

type OpenWindow = {
  startedAtMs: number;
  observedAtMs: number;
  targetC: number;
  cumulativeAtStartKWh: number;
  cumulativeAtLastTickKWh: number;
};

const isRecent = (sample: SustainableHeatingPowerSample, nowMs: number): boolean => (
  sample.endedAtMs <= nowMs && sample.endedAtMs >= nowMs - OBJECTIVE_PROFILE_SAMPLE_HORIZON_MS
);

/** Resolve a planning delivery rate from completed demand windows. */
export function resolveSustainableHeatingPowerKw(
  tracker: ObjectiveProfiles,
  deviceId: string,
  nowMs: number,
): number | null {
  const samples = tracker.objectiveProfiles?.[deviceId]?.sustainableHeatingPowerSamples;
  if (!samples || samples.length < MIN_WINDOWS) return null;
  const powers = samples.filter((sample) => isRecent(sample, nowMs))
    .map((sample) => sample.averagePowerKw)
    .sort((left, right) => left - right);
  const middle = Math.floor(powers.length / 2);
  const upper = powers[middle];
  const lower = powers[middle - 1];
  if (powers.length < MIN_WINDOWS || upper === undefined || lower === undefined) return null;
  return powers.length % 2 === 0 ? lower + (upper - lower) / 2 : upper;
}

function continuesWindow(window: OpenWindow, observation: HeatingDemandObservation): boolean {
  return window.targetC === observation.targetC
    && observation.coveredSinceMs <= window.observedAtMs
    && observation.cumulativeEnergyKWh >= window.cumulativeAtLastTickKWh;
}

function recordWindow(
  profile: DeviceObjectiveProfile, deviceId: string, completed: SustainableHeatingPowerSample,
): DeviceObjectiveProfile {
  const retained = (profile.sustainableHeatingPowerSamples ?? [])
    .filter((sample) => sample.endedAtMs < completed.endedAtMs && isRecent(sample, completed.endedAtMs))
    .slice(1 - SUSTAINABLE_HEATING_POWER_SAMPLE_LIMIT);
  emitProfileDebug({
    event: 'sustainable_heating_power_sample_recorded',
    deviceId,
    averagePowerKw: completed.averagePowerKw,
    sampleCount: retained.length + 1,
  });
  return { ...profile, sustainableHeatingPowerSamples: [...retained, completed] };
}

/** One learner per home. Open windows are transient and bound by the profile roster. */
export class SustainableHeatingPowerLearner {
  private readonly windows = new Map<string, OpenWindow>();
  private lastSampleAtMs = Number.NEGATIVE_INFINITY;

  sample(
    state: PowerTrackerState,
    observations: ReadonlyMap<string, HeatingDemandObservation>,
    nowMs: number,
  ): PowerTrackerState {
    if (nowMs < this.lastSampleAtMs) this.windows.clear();
    this.lastSampleAtMs = nowMs;
    if (this.windows.size === 0 && observations.size === 0) return state;
    const startedAt = performance.now();
    const profiles = state.objectiveProfiles;
    let updated: Map<string, DeviceObjectiveProfile> | undefined;
    for (const [deviceId, window] of this.windows) {
      // A skipped read can resume if the next observation proves coverage over the gap.
      if (!profiles?.[deviceId] || nowMs - window.observedAtMs > MAX_SAMPLING_GAP_MS) this.windows.delete(deviceId);
    }
    for (const [deviceId, observation] of observations) {
      const profile = profiles?.[deviceId];
      if (!profile) continue;
      const completed = this.observe(deviceId, observation, nowMs);
      if (!completed) continue;
      updated ??= new Map();
      updated.set(deviceId, recordWindow(profile, deviceId, completed));
    }
    addPerfDuration('sample_sustainable_heating_power_ms', performance.now() - startedAt);
    return updated ? { ...state, objectiveProfiles: { ...profiles, ...Object.fromEntries(updated) } } : state;
  }

  private observe(
    deviceId: string,
    observation: HeatingDemandObservation,
    nowMs: number,
  ): SustainableHeatingPowerSample | undefined {
    const previous = this.windows.get(deviceId);
    const window = previous && continuesWindow(previous, observation) ? previous : undefined;
    if (window && nowMs - window.startedAtMs < WINDOW_MS) {
      window.observedAtMs = nowMs;
      window.cumulativeAtLastTickKWh = observation.cumulativeEnergyKWh;
      return undefined;
    }
    this.windows.set(deviceId, {
      startedAtMs: nowMs,
      observedAtMs: nowMs,
      targetC: observation.targetC,
      cumulativeAtStartKWh: observation.cumulativeEnergyKWh,
      cumulativeAtLastTickKWh: observation.cumulativeEnergyKWh,
    });
    if (!window) return undefined;
    // Settle at the tick so the measured energy and elapsed demand have the same bounds.
    const elapsedHours = (nowMs - window.startedAtMs) / HOUR_MS;
    const averagePowerKw = (observation.cumulativeEnergyKWh - window.cumulativeAtStartKWh) / elapsedHours;
    return Number.isFinite(averagePowerKw) && averagePowerKw > 0 ? { endedAtMs: nowMs, averagePowerKw } : undefined;
  }
}
