import type { ObjectiveSampleDevice } from './samples';
import type {
  DeviceObjectiveProfile,
  DeviceObjectiveProfileSample,
  ObjectiveProgressDirection,
} from './types';
import type { PowerTrackerState } from '../power/trackerTypes';
import { shouldEmitRejectedProfileSample } from './rejectionLogging';
import { countRefusal, tallyPowerlessReset, tallyUnpoweredProgress } from './rejectionTally';
import {
  isWithinEnergyPerUnitBand,
  resolveEnergyPerUnitBand,
  type EnergyPerUnitBand,
} from './energyBand';
import { applyBandedConfidence, resolveProfileConfidence, updateProfileStat } from './stats';
import { appendSampleToBuffer, fitBandsFromSamples, resolveKwhPerUnitStat } from './bands';
import { buildObjectiveProfileSample } from './samples';
import { emitObjectiveProfileNoPowerSourceIfNeeded } from './noPowerSourceDiagnostic';
import { getDebugEmitter } from '../logging/logger';
import {
  CLEARED_ENERGY_ACCUMULATOR,
  calculateWindowEnergyKwh,
  resolveSubIntervalLeftEdge,
  subIntervalEnergyKwh,
} from './energyAccumulator';
import {
  pruneCarObjectiveProfiles,
  withCarProfileUpdates,
  type ActiveCarProfileKey,
  type CarObjectiveProfiles,
} from './carProfiles';

export type {
  DeviceObjectiveProfile,
  DeviceObjectiveProfileSample,
} from './types';

export const OBJECTIVE_PROFILE_MAX_DEVICES = 64;
export const OBJECTIVE_PROFILE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const OBJECTIVE_PROFILE_MIN_INTERVAL_MS = 5 * 60 * 1000;
export const OBJECTIVE_PROFILE_MAX_INTERVAL_MS = 6 * 60 * 60 * 1000;
// One progress floor and one rate ceiling, on the value's own scale — this layer has
// no unit to pick between. The energy side has no constant here at all: what a
// window may cost per unit is the device's own learned band (`energyBand.ts`),
// because one fleet-wide number cannot tell a tank's ordinary heating from its
// refill and calls both plausible.
const MIN_VALUE_PROGRESS = 0.2;
const MAX_UNIT_PER_HOUR = 100;

const emitProfileDebug = getDebugEmitter('objective_profiles', 'objective_profiles');

/**
 * What a refusal does to the open baseline→sample window.
 *
 * `void` — the window itself is unusable, so the baseline moves to this sample
 *   and the partial energy sum is dropped. Anything less carries the refused
 *   energy forward: the sums are cumulative from `lastSample`, so keeping the
 *   baseline does not discard a bad window, it *defers* it into the next one. A
 *   refill of 2 kWh across 0.8 units, refused, followed by an ordinary 2 kWh
 *   across 4 units, arrives as 4 kWh across 4.8 units — 0.83 for a device whose
 *   rate is 0.5, comfortably inside its band and accepted. The contamination
 *   the band had just refused gets in through the following window.
 * `keep` — the refusal is about this SAMPLE, not the window: the window is still
 *   open and honest, and the next sample continues it across a longer interval.
 *   An interval too short to bill is the case that needs this — voiding there
 *   would restart the window on every 10 s poll and no window would ever reach
 *   the minimum interval. A non-monotonic sample needs it too, for a different
 *   reason: moving the baseline onto an out-of-order sample walks it backwards
 *   in time.
 */
type RejectedWindowDisposition = 'void' | 'keep';

/**
 * A refused candidate window: the reason code, what becomes of the open window,
 * and — for the energy verdict — the figure and the band it missed, so the
 * structured log says *what* was out of range and against *which* bound rather
 * than only that something was.
 *
 * The disposition travels with the reason because it is decided by the same
 * judgement. It used to be a list of reason strings read back at the far end,
 * which is a second place to remember a thing, and the energy verdict was
 * missing from that list.
 */
type ProfileSampleRejection = {
  reason: string;
  openWindow: RejectedWindowDisposition;
  energy?: { kwhPerUnit: number; band: EnergyPerUnitBand };
};

/**
 * Feeds this cycle's samples into the learned profiles. Which profile a sample
 * feeds is the observed quantity's `carId`, resolved by the producer: a level
 * PELS read off an associated car feeds that car's profile on this charger
 * (`carObjectiveProfiles`); everything else feeds the device's own profile
 * (`objectiveProfiles`). A car-sourced sample never feeds the charger's own
 * profile, which is what keeps two cars, or a guest, from blending into one
 * rate. The lookup that reads them back is `profileLadder.ts`.
 */
export function updateObjectiveProfilesFromSnapshot(
  state: PowerTrackerState,
  devices: ObjectiveSampleDevice[],
  nowMs: number,
  outdoorTemperatureC: number | undefined,
): PowerTrackerState {
  const deviceProfiles = updateDeviceKeyedProfiles(state, devices, nowMs, outdoorTemperatureC);
  const carProfiles = updateCarKeyedProfiles(state, devices, nowMs, outdoorTemperatureC);
  if (deviceProfiles === state.objectiveProfiles && carProfiles === state.carObjectiveProfiles) return state;
  return {
    ...state,
    ...(deviceProfiles === undefined ? {} : { objectiveProfiles: deviceProfiles }),
    ...(carProfiles === undefined ? {} : { carObjectiveProfiles: carProfiles }),
  };
}

// Devices whose own profile the age prune keeps: every device reporting a
// reading now, and every charger a car profile still names.
const keptDeviceIds = (state: PowerTrackerState, devices: ObjectiveSampleDevice[]): Set<string> => new Set([
  ...devices.map((device) => device.id),
  ...Object.values(state.carObjectiveProfiles ?? {}).flatMap((byCharger) => Object.keys(byCharger)),
]);

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
function updateDeviceKeyedProfiles(
  state: PowerTrackerState,
  devices: ObjectiveSampleDevice[],
  nowMs: number,
  outdoorTemperatureC: number | undefined,
): PowerTrackerState['objectiveProfiles'] {
  const previousProfiles = state.objectiveProfiles ?? {};
  let nextProfiles: Record<string, DeviceObjectiveProfile> = previousProfiles;
  let changed = false;

  const ensureMutable = (): Record<string, DeviceObjectiveProfile> => {
    if (!changed) {
      nextProfiles = { ...previousProfiles };
      changed = true;
    }
    return nextProfiles;
  };

  for (const device of devices) {
    if (device.observedQuantity.carId !== null) continue;
    const sample = buildObjectiveProfileSample(device, nowMs);

    const previous = previousProfiles[device.id];
    const next = updateDeviceObjectiveProfile(
      previous,
      sample,
      device.id, device.name,
      outdoorTemperatureC, device.drawCoveredSinceMs,
    );
    if (next !== previous) {
      ensureMutable()[device.id] = next;
    }
  }

  if (
    changed
    || hasTooManyObjectiveProfiles(previousProfiles)
    || hasExpiredObjectiveProfiles(previousProfiles, nowMs)
  ) {
    // Every device with a reading keeps its own profile, car-sourced ones
    // included: a charger whose level now comes from the car keeps the rate it
    // learned before as the fallback for a session whose car is not known. That
    // profile no longer updates once car samples take over, so a charger that
    // still holds a car profile keeps it while idle too, for as long as the
    // car profile lasts.
    const pruned = pruneObjectiveProfiles(nextProfiles, keptDeviceIds(state, devices), nowMs);
    if (pruned !== nextProfiles) {
      nextProfiles = pruned;
      changed = true;
      emitProfileDebug({
        event: 'objective_profile_pruned',
        retainedDeviceCount: Object.keys(nextProfiles).length,
      });
    }
  }

  return changed ? nextProfiles : state.objectiveProfiles;
}

function updateCarKeyedProfiles(
  state: PowerTrackerState,
  devices: ObjectiveSampleDevice[],
  nowMs: number,
  outdoorTemperatureC: number | undefined,
): PowerTrackerState['carObjectiveProfiles'] {
  const previousProfiles: CarObjectiveProfiles = state.carObjectiveProfiles ?? {};
  const active: ActiveCarProfileKey[] = [];
  const updates: Array<ActiveCarProfileKey & { profile: DeviceObjectiveProfile }> = [];

  for (const device of devices) {
    const { carId } = device.observedQuantity;
    if (carId === null) continue;
    active.push({ carId, deviceId: device.id });
    const sample = buildObjectiveProfileSample(device, nowMs);
    const previous = previousProfiles[carId]?.[device.id];
    const next = updateDeviceObjectiveProfile(
      previous,
      sample,
      device.id, device.name,
      outdoorTemperatureC, device.drawCoveredSinceMs,
    );
    if (next !== previous) updates.push({ carId, deviceId: device.id, profile: next });
  }

  let changed = updates.length > 0;
  let nextProfiles = changed ? withCarProfileUpdates(previousProfiles, updates) : previousProfiles;
  const pruned = pruneCarObjectiveProfiles(nextProfiles, active, nowMs);
  if (pruned !== nextProfiles) {
    nextProfiles = pruned;
    changed = true;
    emitProfileDebug({
      event: 'objective_car_profile_pruned',
      retainedCarCount: Object.keys(nextProfiles).length,
    });
  }
  return changed ? nextProfiles : state.carObjectiveProfiles;
}
/* eslint-enable functional/immutable-data */

export function updateDeviceObjectiveProfile(
  previous: DeviceObjectiveProfile | undefined,
  sample: DeviceObjectiveProfileSample,
  deviceId: string,
  deviceName: string,
  outdoorTemperatureC: number | undefined,
  drawCoveredSinceMs?: number,
): DeviceObjectiveProfile {
  if (!previous) return buildInitialProfile(sample);

  const previousSample = previous.lastSample;
  if ((drawCoveredSinceMs !== undefined && previousSample.observedAtMs < drawCoveredSinceMs)
    || resolveSampleProgressDirection(previousSample) !== resolveSampleProgressDirection(sample)) {
    // A gap in direct draw or a change in thermal direction starts a new billing window.
    return {
      ...previous,
      updatedAtMs: sample.observedAtMs,
      lastSample: sample,
      ...CLEARED_ENERGY_ACCUMULATOR,
      baselineMidStep: undefined,
    };
  }
  // The quantity is a level that holds until it changes, so a sample with the
  // same value is not an observation to judge. It only moves the energy window
  // onto a changed draw; an unchanged draw bills the same either way, so the
  // profile stays as it is.
  if (sample.value === previousSample.value) {
    return sample.crediblePowerW === resolveSubIntervalLeftEdge(previous).powerW
      ? previous
      : accrueSubInterval({ previous, sample });
  }
  const intervalMs = getProfileIntervalMs(previousSample, sample);
  const valueDelta = getProfileValueDelta(previousSample, sample);

  // A mid-step baseline cannot open a window (`baselineMidStep`): the first
  // change after it is where one can start, not a progress step to bill. Ahead of the
  // interval checks on purpose — a change that lands too soon to bill is still
  // the step edge, and holding the baseline past it until the minimum interval
  // re-anchors a later, mid-step moment instead.
  if (previous.baselineMidStep === true && intervalMs > 0) {
    const rejection: ProfileSampleRejection = { reason: 'objective_profile_baseline_mid_step', openWindow: 'void' };
    emitRejectedProfileSample(deviceId, deviceName, intervalMs, valueDelta, rejection);
    return buildRejectedProfileSample(previous, sample, rejection);
  }

  // Timing checks (non-monotonic time, too-short/too-long intervals) run first:
  // a stale or out-of-order sample has no window to bill energy across, so it
  // must never reach the value or energy verdicts, let alone reset the baseline.
  const intervalRejection = resolveProfileIntervalRejection(previousSample, sample, intervalMs);
  if (intervalRejection) {
    emitRejectedProfileSample(deviceId, deviceName, intervalMs, valueDelta, intervalRejection);
    return buildRejectedProfileSample(previous, sample, intervalRejection);
  }

  // Energy across the open baseline→sample window, accumulated per sub-interval
  // at each one's own left-edge power. Computed once and threaded into both the
  // energy-range rejection check and the accepted-sample builder so the verdict
  // and the recorded value rest on the same figure.
  const windowEnergyKwh = calculateWindowEnergyKwh(previous, sample);

  const progressDirection = resolveSampleProgressDirection(sample);
  const rejection = resolveProfileValueOrEnergyRejection(
    previous,
    sample.observedAtMs,
    intervalMs,
    valueDelta,
    windowEnergyKwh,
    progressDirection,
  );
  // `progress_too_small` is the documented poisoning vector: a still-powered
  // sample whose value barely moved. Instead of discarding it, close its
  // sub-interval into the accumulator and keep the baseline so the next real
  // progress step integrates the true
  // per-step power profile.
  if (rejection?.reason === 'objective_profile_progress_too_small') {
    emitRejectedProfileSample(deviceId, deviceName, intervalMs, valueDelta, rejection);
    const accrued = accrueSubInterval({ previous, sample });
    return { ...accrued, ...countRefusal(accrued, rejection.reason) };
  }
  if (rejection) {
    emitRejectedProfileSample(deviceId, deviceName, intervalMs, valueDelta, rejection);
    return buildRejectedProfileSample(previous, sample, rejection);
  }

  return buildAcceptedProfileSample(
    previous, sample, deviceId, deviceName, windowEnergyKwh, outdoorTemperatureC,
  );
}

// Close the open sub-interval at its left-edge power into `pendingEnergyKWh`,
// advance the sub-interval pointer to this sample, and keep the baseline
// (`lastSample`) so the value delta still measures the full progress. Runs for
// a draw change at an unchanged value, and for a `progress_too_small` skip.
// A sub-interval whose left-edge power is absent or non-positive is thermally
// contaminated (the device coasted, not heated electrically) — discard the
// partial window and reset the baseline to this sample instead of averaging
// coast drift into the energy estimate. After a pause part-way through a step
// the reset lands mid-step (`resolvePausedMidProgress`).
function accrueSubInterval(params: {
  previous: DeviceObjectiveProfile;
  sample: DeviceObjectiveProfileSample;
}): DeviceObjectiveProfile {
  const { previous, sample } = params;
  const { fromMs, powerW } = resolveSubIntervalLeftEdge(previous);
  if (typeof powerW !== 'number' || powerW <= 0) {
    return {
      ...previous,
      ...tallyPowerlessReset(previous),
      updatedAtMs: sample.observedAtMs,
      lastSample: sample,
      ...CLEARED_ENERGY_ACCUMULATOR,
      baselineMidStep: resolvePausedMidProgress(previous, sample),
    };
  }
  return {
    ...previous,
    updatedAtMs: sample.observedAtMs,
    pendingEnergyKWh: (previous.pendingEnergyKWh ?? 0)
      + subIntervalEnergyKwh(powerW, fromMs, sample.observedAtMs),
    subIntervalStartMs: sample.observedAtMs,
    subIntervalPowerW: sample.crediblePowerW,
  };
}

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
// `windowEnergyKwh` is the figure the energy verdict already judged, so the
// recorded value rests on the same number; the interval and the progress across
// the window follow from the baseline and the sample themselves.
function buildAcceptedProfileSample(
  previous: DeviceObjectiveProfile,
  sample: DeviceObjectiveProfileSample,
  deviceId: string,
  deviceName: string,
  windowEnergyKwh: number | undefined,
  outdoorTemperatureC: number | undefined,
): DeviceObjectiveProfile {
  const previousSample = previous.lastSample;
  const intervalMs = getProfileIntervalMs(previousSample, sample);
  const valueDelta = getProfileValueDelta(previousSample, sample);
  const unitPerHour = calculateUnitPerHour({ intervalMs, valueDelta });
  const energyKwh = windowEnergyKwh;
  const kwhPerUnit = energyKwh !== undefined ? calculateKwhPerUnit({ energyKwh, valueDelta }) : undefined;
  const learnedRateUpdate = resolveLearnedRateUpdate(
    previous,
    previousSample,
    sample,
    kwhPerUnit,
    outdoorTemperatureC,
  );
  const nextProfile = {
    ...previous,
    updatedAtMs: sample.observedAtMs,
    lastSample: sample,
    acceptedSamples: previous.acceptedSamples + 1,
    ...(windowEnergyKwh === undefined ? tallyUnpoweredProgress(previous) : {}),
    unitPerHour: updateProfileStat(previous.unitPerHour, unitPerHour, sample.observedAtMs),
    // `kwhPerUnit` arrives inside the update, derived from the same buffer the
    // bands are fitted from, rather than accumulated separately here.
    ...learnedRateUpdate,
    // The accepted progress closes the window; the next sample starts a fresh one
    // measured from this baseline.
    ...CLEARED_ENERGY_ACCUMULATOR,
    baselineMidStep: undefined,
  };
  // Snapshot the raw-CV (global) confidence *before* `applyBandedConfidence`
  // overrides `kwhPerUnit.confidence`, so `globalEnergyConfidence` below
  // stays comparable with pre-Step-2 log dumps for the same device.
  const globalEnergyConfidence = nextProfile.kwhPerUnit
    ? resolveProfileConfidence(
      nextProfile.kwhPerUnit.sampleCount, nextProfile.kwhPerUnit.mean, nextProfile.kwhPerUnit.m2,
    )
    : null;
  // Once the bands are merged in, re-resolve the overall kWh/unit confidence
  // against the pooled within-band residual (Step 2 of the banded-confidence
  // fix). The plain `updateProfileStat` above used the global `m2`,
  // which on multi-step devices is inflated by between-step spread and pins
  // confidence at `low` even when each step's rate has converged tightly.
  // Per-band confidences are unchanged.
  nextProfile.kwhPerUnit = applyBandedConfidence(nextProfile.kwhPerUnit, nextProfile.bands);
  // `energyConfidence` reflects banded data when bands have fit (best-available
  // signal); `globalEnergyConfidence` always carries the raw-CV value so
  // old/new log dumps stay directly comparable across the Step-2 cutover.
  emitProfileDebug({
    event: 'objective_profile_sample_recorded',
    deviceId,
    ...(deviceName ? { deviceName } : {}),
    intervalMs,
    valueDelta,
    unitPerHour,
    kwhPerUnit: kwhPerUnit ?? null,
    energyKwh: energyKwh ?? null,
    acceptedSamples: nextProfile.acceptedSamples,
    rateConfidence: nextProfile.unitPerHour.confidence,
    energyConfidence: nextProfile.kwhPerUnit?.confidence ?? null,
    globalEnergyConfidence,
    // Also `kwhPerUnit.sampleCount` now, since the stat is derived from this
    // same buffer — one number, logged once.
    bufferedSamples: nextProfile.samples?.length ?? 0,
    bandsCount: nextProfile.bands?.length ?? 0,
  });
  emitObjectiveProfileNoPowerSourceIfNeeded(deviceId, deviceName, nextProfile.acceptedSamples, sample);
  return nextProfile;
}
/* eslint-enable functional/immutable-data */

function buildRejectedProfileSample(
  previous: DeviceObjectiveProfile,
  sample: DeviceObjectiveProfileSample,
  rejection: ProfileSampleRejection,
): DeviceObjectiveProfile {
  if (rejection.openWindow === 'void') {
    return {
      ...previous,
      updatedAtMs: sample.observedAtMs,
      lastSample: sample,
      ...countRefusal(
        previous, rejection.reason, calculateWindowEnergyKwh(previous, sample) ?? previous.pendingEnergyKWh,
      ),
      // Baseline reset → the open energy window is void; drop the partial sum.
      // Both halves are required: keeping either the baseline or the partial sum
      // carries the refused window into the next one.
      ...CLEARED_ENERGY_ACCUMULATOR,
      baselineMidStep: undefined,
    };
  }
  return { ...previous, ...countRefusal(previous, rejection.reason) };
}

function emitRejectedProfileSample(
  deviceId: string,
  deviceName: string,
  intervalMs: number,
  valueDelta: number,
  rejection: ProfileSampleRejection,
): void {
  const rejectionReason = rejection.reason;
  if (!shouldEmitRejectedProfileSample({ deviceId, rejectionReason })) return;
  emitProfileDebug({
    event: 'objective_profile_sample_rejected',
    reasonCode: rejectionReason,
    deviceId,
    ...(deviceName ? { deviceName } : {}),
    intervalMs,
    valueDelta,
    // An energy verdict is uninterpretable without the band it missed: the same
    // reason code means "above a fleet-wide bootstrap bound" on a young profile
    // and "outside what this device has ever needed" on a grown one.
    ...(rejection.energy
      ? {
        kwhPerUnit: rejection.energy.kwhPerUnit,
        bandBasis: rejection.energy.band.basis,
        bandLowerKwhPerUnit: rejection.energy.band.lowerKwhPerUnit,
        bandUpperKwhPerUnit: rejection.energy.band.upperKwhPerUnit,
      }
      : {}),
  });
}

function resolveProfileValueOrEnergyRejection(
  previous: DeviceObjectiveProfile,
  observedAtMs: number,
  intervalMs: number,
  valueDelta: number,
  windowEnergyKwh: number | undefined,
  progressDirection: ObjectiveProgressDirection,
): ProfileSampleRejection | null {
  return resolveProfileValueRejection(intervalMs, valueDelta)
    ?? resolveProfileEnergyRejection(previous, observedAtMs, valueDelta, windowEnergyKwh, progressDirection);
}

function resolveProfileIntervalRejection(
  previousSample: DeviceObjectiveProfileSample,
  sample: DeviceObjectiveProfileSample,
  intervalMs: number,
): ProfileSampleRejection | null {
  // Out of order: the baseline must not follow this sample backwards in time.
  if (sample.observedAtMs <= previousSample.observedAtMs) {
    return { reason: 'objective_profile_non_monotonic_time', openWindow: 'keep' };
  }
  // Too soon to bill, but the window is honest and still open — it just needs
  // longer. Voiding here would restart it on every poll.
  if (intervalMs < OBJECTIVE_PROFILE_MIN_INTERVAL_MS) {
    return { reason: 'objective_profile_interval_too_short', openWindow: 'keep' };
  }
  if (intervalMs > OBJECTIVE_PROFILE_MAX_INTERVAL_MS) {
    return { reason: 'objective_profile_interval_too_long', openWindow: 'void' };
  }
  return null;
}

function resolveProfileValueRejection(
  intervalMs: number,
  valueDelta: number,
): ProfileSampleRejection | null {
  if (valueDelta < MIN_VALUE_PROGRESS) {
    // A small positive move keeps the window: the caller banks its sub-interval
    // into the accumulator. A move against the resolved direction voids it, so
    // the next accepted sample starts from the new baseline.
    return valueDelta >= 0
      ? { reason: 'objective_profile_progress_too_small', openWindow: 'keep' }
      : { reason: 'objective_profile_value_moved_against_direction', openWindow: 'void' };
  }
  const unitPerHour = calculateUnitPerHour({ intervalMs, valueDelta });
  if (!Number.isFinite(unitPerHour) || unitPerHour <= 0 || unitPerHour > MAX_UNIT_PER_HOUR) {
    // A value that moved faster than anything physical is junk, and carrying the
    // window forward keeps that jump in every later delta until the interval cap
    // finally resets it.
    return { reason: 'objective_profile_rate_out_of_range', openWindow: 'void' };
  }
  return null;
}

/**
 * The one contamination test. A window that cost far more or far less energy per
 * unit than this device has ever needed did not measure ordinary operation — a
 * tank refilling with cold water, a charge report that stepped, or a thermostat
 * fighting an open door — and folding it in poisons every smart task sized
 * from the rate afterwards. The verdict is the device's own band; no cause is
 * diagnosed and none needs to be. `energyBand.ts` carries the reasoning.
 */
function resolveProfileEnergyRejection(
  previous: DeviceObjectiveProfile,
  observedAtMs: number,
  valueDelta: number,
  windowEnergyKwh: number | undefined,
  progressDirection: ObjectiveProgressDirection,
): ProfileSampleRejection | null {
  // No credible power across the window (device idle / coasting) → no energy
  // estimate to range-check; the sample can still be accepted on progress
  // and simply contributes no `kwhPerUnit`.
  if (windowEnergyKwh === undefined) return null;
  const kwhPerUnit = calculateKwhPerUnit({ energyKwh: windowEnergyKwh, valueDelta });
  const band = resolveEnergyPerUnitBand(previous, observedAtMs, progressDirection);
  if (
    !Number.isFinite(kwhPerUnit)
    || kwhPerUnit <= 0
    || !isWithinEnergyPerUnitBand(band, kwhPerUnit)
  ) {
    return {
      reason: 'objective_profile_energy_per_unit_out_of_range',
      // Void, and this is load-bearing: the energy and the value delta are both
      // cumulative from the baseline, so a refusal that keeps the window hands
      // the refused energy to the next sample rather than discarding it.
      openWindow: 'void',
      energy: { kwhPerUnit, band },
    };
  }
  return null;
}

function getProfileIntervalMs(prev: DeviceObjectiveProfileSample, s: DeviceObjectiveProfileSample): number {
  return s.observedAtMs - prev.observedAtMs;
}

function getProfileValueDelta(prev: DeviceObjectiveProfileSample, sample: DeviceObjectiveProfileSample): number {
  return resolveSampleProgressDirection(sample) === 'increasing'
    ? sample.value - prev.value
    : prev.value - sample.value;
}

const resolveSampleProgressDirection = (
  sample: DeviceObjectiveProfileSample,
): ObjectiveProgressDirection => sample.progressDirection ?? 'increasing';

function calculateUnitPerHour(params: { intervalMs: number; valueDelta: number }): number {
  return params.valueDelta / (params.intervalMs / 3_600_000);
}

function calculateKwhPerUnit(params: { energyKwh: number; valueDelta: number }): number {
  return params.energyKwh / params.valueDelta;
}

// Everything the profile knows about its kWh/unit rate, rebuilt from one
// buffer: the observation goes into the per-device ring buffer, and the band
// layout and the global statistic are both derived from what that buffer then
// holds. Deriving rather than accumulating is what lets the buffer's horizon
// reach the statistic — a running Welford pair cannot have an aged-out window
// taken back out of it, and `resolveProfileEnergy` sizes every smart task from
// that statistic. Returning a partial Pick lets the caller spread the update
// inline without branching twice on whether kWh/unit is known.
function resolveLearnedRateUpdate(
  previous: DeviceObjectiveProfile,
  previousSample: DeviceObjectiveProfileSample,
  sample: DeviceObjectiveProfileSample,
  kwhPerUnit: number | undefined,
  outdoorTemperatureC: number | undefined,
): Partial<Pick<DeviceObjectiveProfile, 'samples' | 'bands' | 'kwhPerUnit'>> {
  if (kwhPerUnit === undefined) return {};
  // Tag the sample by the midpoint of the change so the band layout reflects
  // where the energy was actually deposited, not just the end value.
  const inputValue = (previousSample.value + sample.value) / 2;
  const progressDirection = resolveSampleProgressDirection(sample);
  const samples = appendSampleToBuffer(previous.samples, {
    observedAtMs: sample.observedAtMs,
    inputValue,
    kwhPerUnit,
    progressDirection,
    ...(outdoorTemperatureC !== undefined ? { outdoorTemperatureC } : {}),
  });
  const samplesInDirection = samples.filter(
    (entry) => resolveObservationProgressDirection(entry) === progressDirection,
  );
  const bands = fitBandsFromSamples({ samples: samplesInDirection });
  // Explicit `bands: undefined` clears any prior layout if the fitter declines
  // to publish one (e.g., the buffer dipped under the split threshold). The
  // undefined key is dropped when the tracker store serialises the profiles.
  return {
    samples,
    bands,
    kwhPerUnit: resolveKwhPerUnitStat(samplesInDirection, sample.observedAtMs),
  };
}

const resolveObservationProgressDirection = (
  sample: { progressDirection?: ObjectiveProgressDirection },
): ObjectiveProgressDirection => sample.progressDirection ?? 'increasing';

/**
 * Whether the draw returning at `sample` leaves the baseline mid-step: the
 * device was paused part-way through a step it had moved onto, and the pause
 * showed no change. Then the reset lands inside a reading the device had already
 * made progress through, and the first movement out of it would bill a whole step
 * for the part left. A battery holds its charge while paused, so this is the
 * progress made before every pause, lost each time: an EV paused and resumed 18
 * times in a day learned 0.108-0.28 kWh/% against a real ~1.4.
 *
 * Only that case. A reset after the value FELL, or after any baseline that was
 * not an accepted progress step, keeps learning as it always has: a thermostat's
 * first movement after power-on carries the energy it spends before the room
 * responds, and production thermostat windows starting there learned higher
 * rates, not lower (2026-09-15..26), so discarding them would size a task that
 * starts from a cold room too small. The baseline is accepted at a progress step
 * only when the newest buffered observation was recorded at it; a pause that repeats
 * before the next change stays mid-step.
 *
 * `undefined` rather than `false` for an anchored baseline, so the key drops
 * when the tracker store serialises the profile, like the accumulator fields.
 */
function resolvePausedMidProgress(
  previous: DeviceObjectiveProfile,
  sample: DeviceObjectiveProfileSample,
): true | undefined {
  if (sample.value !== previous.lastSample.value) return undefined;
  if (previous.baselineMidStep === true) return true;
  return previous.samples?.at(-1)?.observedAtMs === previous.lastSample.observedAtMs ? true : undefined;
}

function buildInitialProfile(sample: DeviceObjectiveProfileSample): DeviceObjectiveProfile {
  return {
    updatedAtMs: sample.observedAtMs,
    lastSample: sample,
    acceptedSamples: 0,
    rejectedSamples: 0,
  };
}


/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
function pruneObjectiveProfiles(
  profiles: Record<string, DeviceObjectiveProfile>,
  activeDeviceIds: Set<string>,
  nowMs: number,
): Record<string, DeviceObjectiveProfile> {
  const entries = Object.entries(profiles)
    .filter(([deviceId, profile]) => (
      activeDeviceIds.has(deviceId)
      || nowMs - profile.updatedAtMs <= OBJECTIVE_PROFILE_RETENTION_MS
    ));
  if (
    entries.length === Object.keys(profiles).length
    && entries.length <= OBJECTIVE_PROFILE_MAX_DEVICES
  ) {
    return profiles;
  }
  if (entries.length <= OBJECTIVE_PROFILE_MAX_DEVICES) {
    return Object.fromEntries(entries);
  }
  const sortedEntries = entries.sort((left, right) => right[1].updatedAtMs - left[1].updatedAtMs);
  return Object.fromEntries(sortedEntries.slice(0, OBJECTIVE_PROFILE_MAX_DEVICES));
}
/* eslint-enable functional/immutable-data */

function hasTooManyObjectiveProfiles(
  profiles: Record<string, DeviceObjectiveProfile>,
): boolean {
  return Object.keys(profiles).length > OBJECTIVE_PROFILE_MAX_DEVICES;
}

function hasExpiredObjectiveProfiles(
  profiles: Record<string, DeviceObjectiveProfile>,
  nowMs: number,
): boolean {
  return Object.values(profiles)
    .some((profile) => nowMs - profile.updatedAtMs > OBJECTIVE_PROFILE_RETENTION_MS);
}
