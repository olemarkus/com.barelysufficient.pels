import type { PowerTrackerState } from '../../power/tracker';
import { BOOTSTRAP_EV_SOC_KWH_PER_PERCENT } from '../../../packages/shared-domain/src/objectiveProfileBootstrap';
import type {
  DeviceObjectiveProfile,
  ObjectiveProfileBand,
  ObjectiveProfileConfidence,
  ObjectiveProfileStat,
  ObjectiveProgressDirection,
} from '../../objectives/types';
import type { DeferredObjectiveEnforcement, DeferredObjectiveKind } from './types';
import { fitBandsFromSamples, resolveKwhPerUnitStat } from '../bands';
import { applyBandedConfidence } from '../stats';
import {
  listObjectiveRateProfileCandidates,
  type ObjectiveProfileRung,
  type ObjectiveProfileSubject,
  type ObjectiveRateProfile,
  type ObjectiveRateProfileCandidate,
} from '../profileLadder';

// `exact`: the task's unit IS energy (an energy task), so a kWh of progress is a
// kWh fed. Nothing is learned, estimated or buffered.
export type DeferredObjectiveKwhPerUnitSource = 'learned' | 'bootstrap' | 'exact' | 'configured';

/**
 * Which rung of the profile ladder (`profileLadder.ts`) sized an EV battery
 * task, or `bootstrap` when none had learned a rate. Resolved where the ladder
 * picks the rate; `null` for every other task kind and when no rate was
 * consulted. Diagnostic only: nothing decides on it.
 */
export type EvRateRung = ObjectiveProfileRung | 'bootstrap';

export type DeferredObjectiveEnergyResolution = {
  // Planned energy the horizon planner books hours against. This is the
  // *buffered* figure (`mean + k·σ` per integrated band), so a device whose
  // energy-per-unit varies a lot reserves more time automatically. Equals
  // `energyExpectedKWh` when there is no usable variance (cold-start, bootstrap,
  // or a perfectly steady device).
  energyNeededKWh: number;
  // Mean-based estimate (no buffer). The honest "expected" figure; PR-2 UI
  // renders `energyExpectedKWh…energyNeededKWh` as a range. Kept distinct from
  // `energyNeededKWh` so the planner can be conservative while the displayed
  // learned rate (`kWhPerUnit`) and the low end of the range stay at the mean.
  energyExpectedKWh: number;
  kWhPerUnit: number | null;
  // Buffered per-unit rate: `energyNeededKWh / remainingUnits` (the BUFFERED
  // planned total over the remaining units). The buffered-currency analog of
  // `kWhPerUnit` (which is the mean `energyExpectedKWh / remainingUnits`). Used
  // by the unit-milestone stamp so converting buffered planned energy back to
  // units lands the cumulative milestone exactly on target instead of
  // overshooting by the buffer ratio. Equals `kWhPerUnit` when there is no
  // buffer (bootstrap / steady device). Null when no rate is resolved.
  kWhPerUnitBuffered: number | null;
  // Sample-driven global learned mean (kWh per unit), independent of how much
  // progress remains. Unlike `kWhPerUnit` — which is the banded average over
  // the *remaining* interval and therefore shifts as the task crosses bands
  // even with no new samples — this only moves when accepted samples move it,
  // i.e. on genuine rate drift. It is the stable statistic the
  // `measured_deviation` detector compares across time; `kWhPerUnit` stays the
  // display value. Null on the bootstrap fallback (no learned mean yet).
  kWhPerUnitMean: number | null;
  rateConfidence: string | null;
  // Band-aware confidence for the smart-task chip. Aggregated from the bands
  // actually integrated for this resolution: if every qualifying band that
  // overlaps `[current, target]` is medium+ and they cover the range, this is
  // `min(band.confidence)`. Otherwise falls back to the global
  // `kwhPerUnit.confidence`. Honest about whether the *model in use* is well
  // supported, not just about per-sample variance — which on thermal devices
  // stays above CV 0.75 effectively forever.
  displayConfidence: ObjectiveProfileConfidence | null;
  // null when the resolution did not consult a profile, e.g. when the target
  // is already satisfied and we short-circuit `energyNeededKWh` to zero.
  kwhPerUnitSource: DeferredObjectiveKwhPerUnitSource | null;
  evRateRung: EvRateRung | null;
  reasonCode: null;
} | {
  energyNeededKWh: null;
  energyExpectedKWh: null;
  kWhPerUnit: null;
  kWhPerUnitBuffered: null;
  kWhPerUnitMean: null;
  rateConfidence: null;
  displayConfidence: null;
  kwhPerUnitSource: null;
  evRateRung: null;
  reasonCode: 'objective_missing_capacity';
};

// Bands with fewer than this many samples lean on the global mean for their
// portion of the integration — keeps a freshly-split low-data band from
// dominating the estimate before it has enough evidence.
const MIN_BAND_SAMPLES_FOR_INTEGRATION = 4;

// Variance buffer: the planner books hours against `mean + k·SE` rather than the
// bare mean, so while the learned rate is still uncertain the objective reserves
// more time automatically instead of producing a hard `cannot_meet` off an
// optimistic, under-sampled estimate.
//
// SE is the *standard error of the mean* (σ/√n), not the per-sample σ. This is a
// deliberate choice: σ on a thermal device stays high effectively forever (CV
// > 0.75), so a σ-based buffer would be permanent *and* would jitter the booked
// hours as σ wobbles during early learning, churning replans. SE instead hedges
// uncertainty about the *mean*, so the buffer is largest while learning and
// fades smoothly toward zero as samples accumulate — a well-learned device
// plans at the mean. The per-cycle replan is the steady-state safety net: a
// worse-than-mean hour leaves more `remainingUnits`, so the next cycle books
// more hours while slack remains.
//
// `k` depends on enforcement: a hard deadline reserves a wider margin (~95% CI
// on the mean at k=2); a soft objective biases gently. Temperature objectives
// are always soft (only EV SoC may be hard). These are deliberately
// conservative, reversible tuning constants — see PR description.
const BUFFER_K_HARD = 2;
const BUFFER_K_SOFT = 1;
// Below this sample count even the standard error is untrustworthy, so we plan
// at the mean (range collapses to a single figure — the honest cold-start
// behaviour). EV cold-start is handled separately by the bootstrap path.
const MIN_SAMPLES_FOR_BUFFER = 4;
// Hard cap so a pathological estimate cannot explode the booked energy.
const MAX_BUFFER_MULTIPLIER = 2;

const resolveBufferK = (enforcement: DeferredObjectiveEnforcement): number => (
  enforcement === 'hard' ? BUFFER_K_HARD : BUFFER_K_SOFT
);

// Welford sample standard deviation. Shared by the global stat and per-band
// stats — both carry `m2` + `sampleCount`.
const sampleStdDev = (stat: { m2: number; sampleCount: number }): number => (
  stat.sampleCount > 1 ? Math.sqrt(Math.max(0, stat.m2 / (stat.sampleCount - 1))) : 0
);

const bufferedRate = (mean: number, sigma: number, sampleCount: number, k: number): number => {
  if (sampleCount < MIN_SAMPLES_FOR_BUFFER || sigma <= 0) return mean;
  // Standard error of the mean: shrinks as √n grows, so the buffer fades with
  // learning rather than persisting (and jittering) on a high-σ device.
  const standardError = sigma / Math.sqrt(sampleCount);
  return Math.min(mean + k * standardError, mean * MAX_BUFFER_MULTIPLIER);
};

const CONFIGURED_EV_AC_EFFICIENCY = 0.90;

export const resolveProfileEnergy = (
  powerTracker: PowerTrackerState,
  subject: ObjectiveProfileSubject,
  objectiveKind: DeferredObjectiveKind,
  enforcement: DeferredObjectiveEnforcement,
  remainingUnits: number,
  progressDirection: ObjectiveProgressDirection,
  currentValue?: number,
): DeferredObjectiveEnergyResolution => {
  // An energy task's remaining units are kWh. The device's learned profile is
  // a rate per °C or per % and has nothing to say about it — reading it here
  // would size a 6 kWh task as 6 × (kWh per °C) — so the exact rate short-
  // circuits before the profile is consulted, and there is no variance to
  // buffer: the energy still owed is the energy still owed.
  if (objectiveKind === 'energy') {
    return {
      energyNeededKWh: remainingUnits,
      energyExpectedKWh: remainingUnits,
      kWhPerUnit: 1,
      kWhPerUnitBuffered: 1,
      // Not a learned mean: the deviation detector has no drift to watch.
      kWhPerUnitMean: null,
      rateConfidence: null,
      displayConfidence: 'high',
      kwhPerUnitSource: 'exact',
      evRateRung: null,
      reasonCode: null,
    };
  }
  const { usableEvBatteryKWh } = subject;
  if (objectiveKind === 'ev_soc' && usableEvBatteryKWh !== undefined) {
    const kWhPerUnit = usableEvBatteryKWh / (100 * CONFIGURED_EV_AC_EFFICIENCY);
    const energyNeededKWh = remainingUnits * kWhPerUnit;
    return {
      energyNeededKWh,
      energyExpectedKWh: energyNeededKWh,
      kWhPerUnit,
      kWhPerUnitBuffered: kWhPerUnit,
      kWhPerUnitMean: null,
      rateConfidence: null,
      displayConfidence: null,
      kwhPerUnitSource: 'configured',
      evRateRung: null,
      reasonCode: null,
    };
  }
  const learned = selectLearnedRate(powerTracker, subject, progressDirection);
  if (learned !== undefined) {
    return {
      ...buildLearnedResolution(
        learned.directionProfile,
        learned.kwhPerUnit,
        remainingUnits,
        currentValue,
        progressDirection,
        resolveBufferK(enforcement),
      ),
      evRateRung: objectiveKind === 'ev_soc' ? learned.candidate.rung : null,
    };
  }
  // Bootstrap fallback for EV SoC objectives: SoC reporting depends on a
  // plugged-in charge session, so a learned `kwhPerUnit` often isn't available
  // when the user first sets a deadline. Use a conservative-high default so
  // the planner can produce a useful allocation immediately; the very next
  // accepted profile sample takes over and an automatic `rate_refined`
  // revision is written when the allocation shifts.
  if (objectiveKind === 'ev_soc') {
    const bootstrapEnergyKWh = remainingUnits * BOOTSTRAP_EV_SOC_KWH_PER_PERCENT;
    return {
      // No learned σ yet, so the planned and expected figures coincide — the
      // bootstrap constant is already conservative-high.
      energyNeededKWh: bootstrapEnergyKWh,
      energyExpectedKWh: bootstrapEnergyKWh,
      kWhPerUnit: BOOTSTRAP_EV_SOC_KWH_PER_PERCENT,
      // No learned σ yet, so buffered == mean == the bootstrap constant.
      kWhPerUnitBuffered: BOOTSTRAP_EV_SOC_KWH_PER_PERCENT,
      // No learned mean yet — bootstrap constant is not a measurement, so the
      // deviation detector must stay silent until real samples land.
      kWhPerUnitMean: null,
      rateConfidence: null,
      displayConfidence: null,
      kwhPerUnitSource: 'bootstrap',
      evRateRung: 'bootstrap',
      reasonCode: null,
    };
  }
  return {
    energyNeededKWh: null,
    energyExpectedKWh: null,
    kWhPerUnit: null,
    kWhPerUnitBuffered: null,
    kWhPerUnitMean: null,
    rateConfidence: null,
    displayConfidence: null,
    kwhPerUnitSource: null,
    evRateRung: null,
    reasonCode: 'objective_missing_capacity',
  };
};

type LearnedRate = {
  candidate: ObjectiveRateProfileCandidate;
  directionProfile: Pick<DeviceObjectiveProfile, 'kwhPerUnit' | 'bands'>;
  kwhPerUnit: ObjectiveProfileStat;
};

/**
 * Observations a car's rate needs before it outranks the charger's own learned
 * rate. One window is enough to beat the bootstrap constant, which is a guess,
 * but not a charger profile with weeks of history behind it: right after the
 * upgrade every car-linked charger has exactly that profile (learned before
 * per-car learning, so possibly a blend) and a car rung of one window, and a
 * single mis-billed window would otherwise resize every task at once.
 */
export const MIN_CAR_RATE_SAMPLES_OVER_CHARGER = 3;

/**
 * The most specific rung of the profile ladder (`profileLadder.ts`) that has a
 * usable rate in this direction. A rung that exists but has learned nothing in
 * it yet falls through, so a car's first session on a new charger is sized from
 * that car's rate elsewhere rather than from the bootstrap. A car rung still
 * thin on evidence yields to the charger's learned rate, and wins only when
 * nothing below it has learned anything.
 */
export const selectLearnedRate = (
  powerTracker: PowerTrackerState,
  subject: ObjectiveProfileSubject,
  progressDirection: ObjectiveProgressDirection,
): LearnedRate | undefined => {
  const usable = listObjectiveRateProfileCandidates(powerTracker, subject).flatMap((candidate) => {
    const directionProfile = resolveDirectionProfile(candidate.profile, progressDirection);
    const kwhPerUnit = directionProfile?.kwhPerUnit;
    return kwhPerUnit && Number.isFinite(kwhPerUnit.mean) && kwhPerUnit.mean > 0
      ? [{ candidate, directionProfile, kwhPerUnit }]
      : [];
  });
  return usable.find((rate) => (
    rate.candidate.rung === 'charger' || rate.kwhPerUnit.sampleCount >= MIN_CAR_RATE_SAMPLES_OVER_CHARGER
  )) ?? usable[0];
};

const resolveDirectionProfile = (
  profile: ObjectiveRateProfile | undefined,
  progressDirection: ObjectiveProgressDirection,
): Pick<DeviceObjectiveProfile, 'kwhPerUnit' | 'bands'> | undefined => {
  if (profile === undefined) return undefined;
  const samples = (profile.samples ?? []).filter((sample) => (
    (sample.progressDirection ?? 'increasing') === progressDirection
  ));
  if (samples.length > 0) {
    const bands = fitBandsFromSamples({ samples });
    const kwhPerUnit = resolveKwhPerUnitStat(samples, profile.updatedAtMs);
    return {
      kwhPerUnit: applyBandedConfidence(kwhPerUnit, bands),
      bands,
    };
  }
  // A pre-direction profile contains heating-only rates and no tagged sample
  // buffer. Keep that history usable for increasing objectives; never reuse it
  // to size a cooling objective.
  if (progressDirection === 'increasing' && (profile.samples === undefined || profile.samples.length === 0)) {
    return { kwhPerUnit: profile.kwhPerUnit, bands: profile.bands };
  }
  return undefined;
};

/** Freeze one learned heating curve while comparing multiple cumulative targets. */
export const resolveLearnedHeatingEnergy = (
  powerTracker: PowerTrackerState,
  subject: ObjectiveProfileSubject,
  temperatureC: number,
): ((targetC: number) => Pick<Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }>,
  'energyNeededKWh' | 'energyExpectedKWh'>) | null => {
  const rate = selectLearnedRate(powerTracker, subject, 'increasing');
  if (!rate) return null;
  return (targetC) => {
    const remainingUnits = targetC - temperatureC;
    if (remainingUnits <= 0) return { energyNeededKWh: 0, energyExpectedKWh: 0 };
    return buildLearnedResolution(
      rate.directionProfile, rate.kwhPerUnit, remainingUnits, temperatureC, 'increasing', BUFFER_K_SOFT,
    );
  };
};

const buildLearnedResolution = (
  profile: Pick<DeviceObjectiveProfile, 'bands'> | undefined,
  kWhPerUnit: ObjectiveProfileStat,
  remainingUnits: number,
  currentValue: number | undefined,
  progressDirection: ObjectiveProgressDirection,
  k: number,
): Omit<Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }>, 'evRateRung'> => {
  const globalMean = kWhPerUnit.mean;
  const globalSigma = sampleStdDev(kWhPerUnit);
  const globalSampleCount = kWhPerUnit.sampleCount;
  const banded = integrateBands(profile?.bands, kWhPerUnit, remainingUnits, currentValue, progressDirection, k);
  // `banded` is now null for exactly one reason — no usable `currentValue`, so
  // there is no interval to integrate over. It used to ALSO be null whenever the
  // profile had no bands, which made these `??`s look like a choice between two
  // estimators; they were the same arithmetic, and `integrateBands` now computes
  // the unbanded case itself through its uncovered-units tail.
  const energyExpectedKWh = banded?.energyExpectedKWh ?? remainingUnits * globalMean;
  const energyNeededKWh = banded?.energyPlannedKWh
    ?? remainingUnits * bufferedRate(globalMean, globalSigma, globalSampleCount, k);
  // Displayed learned rate stays at the *expected* mean (integrated total over
  // remainingUnits) so "Energy needed per °C" reflects what PELS measured, not
  // the planning buffer; for the unbanded fallback this collapses to globalMean.
  const effectiveKwhPerUnit = remainingUnits > 0 ? energyExpectedKWh / remainingUnits : globalMean;
  // Buffered-currency rate for the milestone stamp: the buffered planned total
  // over the same remaining units, so milestones built from buffered `plannedKWh`
  // land on target rather than overshooting by the buffer ratio.
  const bufferedKwhPerUnit = remainingUnits > 0 ? energyNeededKWh / remainingUnits : globalMean;
  return {
    energyNeededKWh,
    energyExpectedKWh,
    kWhPerUnit: effectiveKwhPerUnit,
    kWhPerUnitBuffered: bufferedKwhPerUnit,
    // Stable cross-time statistic for measured_deviation (see the type comment).
    kWhPerUnitMean: globalMean,
    rateConfidence: kWhPerUnit.confidence,
    displayConfidence: resolveDisplayConfidence(
      profile?.bands,
      kWhPerUnit.confidence,
      remainingUnits,
      currentValue,
      progressDirection,
    ),
    kwhPerUnitSource: 'learned',
    reasonCode: null,
  };
};

// Aggregates per-band confidence into a single value for the smart-task chip.
// Rules:
//   - No bands, or fewer than `MIN_BAND_SAMPLES_FOR_INTEGRATION` samples on
//     any band overlapping `[current, target]` → fall back to global.
//   - Bands cover the integration interval (within a small tolerance) AND
//     every overlapping band qualifies → `min(band.confidence)`.
//   - Otherwise (band gaps, or interval extends outside any band) → fall back
//     to global.
//
// Producer-side per `feedback_layering_resolution_in_producer.md`: the UI
// consumes the flat value and never branches on bands or per-band fields.
/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export const resolveDisplayConfidence = (
  bands: ObjectiveProfileBand[] | undefined,
  globalConfidence: ObjectiveProfileConfidence,
  remainingUnits: number,
  currentValue: number | undefined,
  progressDirection: ObjectiveProgressDirection,
): ObjectiveProfileConfidence => {
  if (!bands || bands.length === 0) return globalConfidence;
  if (typeof currentValue !== 'number' || !Number.isFinite(currentValue)) return globalConfidence;
  if (remainingUnits <= 0) return globalConfidence;
  const targetValue = currentValue + (progressDirection === 'increasing' ? remainingUnits : -remainingUnits);
  const intervalLow = Math.min(currentValue, targetValue);
  const intervalHigh = Math.max(currentValue, targetValue);
  let coveredUnits = 0;
  const overlappingConfidences: ObjectiveProfileConfidence[] = [];
  for (const band of bands) {
    const overlapLow = Math.max(band.lowerInclusive, intervalLow);
    const overlapHigh = Math.min(band.upperExclusive, intervalHigh);
    const overlap = Math.max(0, overlapHigh - overlapLow);
    if (overlap <= 0) continue;
    // Any underpopulated band that touches the interval forces the fallback —
    // we can't claim the model in use is well supported if even one slice of
    // it leans on the global mean.
    if (band.sampleCount < MIN_BAND_SAMPLES_FOR_INTEGRATION) return globalConfidence;
    overlappingConfidences.push(band.confidence);
    coveredUnits += overlap;
  }
  if (overlappingConfidences.length === 0) return globalConfidence;
  // Tolerance for "fully covered" — sub-unit jitter from float math shouldn't
  // flip the answer.
  const COVERAGE_TOLERANCE = 1e-6;
  if (coveredUnits + COVERAGE_TOLERANCE < remainingUnits) return globalConfidence;
  return minConfidence(overlappingConfidences);
};
/* eslint-enable functional/immutable-data */

const CONFIDENCE_RANK: Record<ObjectiveProfileConfidence, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

const minConfidence = (values: ObjectiveProfileConfidence[]): ObjectiveProfileConfidence => {
  // Callers only reach here with at least one overlapping band; an empty list
  // has no evidence to lower the verdict below `low`.
  let lowest: ObjectiveProfileConfidence = values[0] ?? 'low';
  for (const value of values) {
    if (CONFIDENCE_RANK[value] < CONFIDENCE_RANK[lowest]) lowest = value;
  }
  return lowest;
};

// Integrates learned per-band rates across the directional interval between
// current and target, leaning on the global mean for any slice the bands can't
// support — an underpopulated band, and any part of the interval outside the
// observed range.
//
// There is deliberately NO empty-bands early return. With no bands the loop
// covers nothing, `uncoveredUnits` becomes the whole interval, and the tail
// below computes `remainingUnits × globalMean` — exactly what the caller's
// former `?? remainingUnits * globalMean` fallback computed. Those were the same
// arithmetic written twice, and having two spellings of one estimator is what
// made it look as though there were a choice to make here.
//
// `currentValue` absence is still a null return: without it there is no
// interval to integrate over, and fabricating one would put a plausible-looking
// energy figure on untrustworthy progress. That guard is doing three jobs at
// once (no band dimension for `generic_energy`, untrustworthy progress, missing
// measurement) and wants splitting into three distinct answers.
const integrateBands = (
  bands: ObjectiveProfileBand[] | undefined,
  // The global learned rate: the fallback for every slice the bands can't support.
  kWhPerUnit: ObjectiveProfileStat,
  remainingUnits: number,
  currentValue: number | undefined,
  progressDirection: ObjectiveProgressDirection,
  k: number,
): { energyExpectedKWh: number; energyPlannedKWh: number } | null => {
  const globalMean = kWhPerUnit.mean;
  const globalSigma = sampleStdDev(kWhPerUnit);
  const globalSampleCount = kWhPerUnit.sampleCount;
  if (typeof currentValue !== 'number' || !Number.isFinite(currentValue)) return null;
  if (remainingUnits <= 0) return { energyExpectedKWh: 0, energyPlannedKWh: 0 };
  const targetValue = currentValue + (progressDirection === 'increasing' ? remainingUnits : -remainingUnits);
  const intervalLow = Math.min(currentValue, targetValue);
  const intervalHigh = Math.max(currentValue, targetValue);
  let expected = 0;
  let planned = 0;
  let coveredUnits = 0;
  for (const band of bands ?? []) {
    const overlap = computeOverlap(band, intervalLow, intervalHigh);
    if (overlap <= 0) continue;
    // An underpopulated band leans on the global mean *and* the global buffer
    // for its slice — same fallback the expected estimate uses.
    const useBand = band.sampleCount >= MIN_BAND_SAMPLES_FOR_INTEGRATION;
    const mean = useBand ? band.mean : globalMean;
    const sigma = useBand ? sampleStdDev(band) : globalSigma;
    const sampleCount = useBand ? band.sampleCount : globalSampleCount;
    expected += overlap * mean;
    planned += overlap * bufferedRate(mean, sigma, sampleCount, k);
    coveredUnits += overlap;
  }
  // Bands may not cover the entire interval between current and target — any
  // portion outside the observed range gets the global mean (buffered for the plan).
  const uncoveredUnits = Math.max(0, remainingUnits - coveredUnits);
  expected += uncoveredUnits * globalMean;
  planned += uncoveredUnits * bufferedRate(globalMean, globalSigma, globalSampleCount, k);
  return { energyExpectedKWh: expected, energyPlannedKWh: planned };
};

const computeOverlap = (
  band: ObjectiveProfileBand,
  currentValue: number,
  targetValue: number,
): number => {
  const overlapLow = Math.max(band.lowerInclusive, currentValue);
  const overlapHigh = Math.min(band.upperExclusive, targetValue);
  return Math.max(0, overlapHigh - overlapLow);
};
