import type { DailyBudgetDayPayload, DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';
import type { PriceHorizonEntry } from '../../../packages/planner-types/src/priceHorizon';
import type { DeferredObjectiveHorizonBucket, DeferredObjectivePowerLimit } from './types';
import type { PowerLimitSettings } from '../../../packages/contracts/src/capacitySettings';
import { getZonedParts } from '../../../packages/shared-domain/src/utils/dateUtils';
import { gridImportTargetKw } from '../../../packages/shared-domain/src/settings/powerLimits';
import { resolvePlanningCeilingKw } from '../../power/capacityModel';
import { planningCeilingSchedule, type ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { PriorityReservationIndex } from './policyReservationIndex';

export type { PriceHorizonEntry };

export type DeferredObjectivePriorityReservation = {
  deviceId: string;
  // Stable claim identity used only to detect topology changes. Useful energy
  // and trimmed interval bounds may drift while the same source bucket remains
  // claimed, so neither belongs in the coordination signature.
  topologyKey: string;
  startsAtMs: number;
  admissionPowerKw: number;
  energySegments: Array<{ startMs: number; endMs: number; plannedKWh: number }>;
} & (
  | { admissionOnly?: never; plannedKWh: number; exemptFromBudget: boolean }
  | { admissionOnly: true; plannedKWh: 0; exemptFromBudget?: never }
);

export type DeferredObjectivePolicyHorizonUnavailableReason =
  | 'objective_price_feature_disabled'
  | 'objective_missing_price_horizon';

export type DeferredObjectivePolicyHorizonResult =
  | {
    buckets: DeferredObjectiveHorizonBucket[];
    horizonBucketCount: number;
    reasonCode: null;
  }
  | {
    buckets: [];
    horizonBucketCount: 0;
    reasonCode: DeferredObjectivePolicyHorizonUnavailableReason;
  };

// Per-bucket capacity starts from the household budget after forecast background
// use. The diagnostics coordinator visits smart tasks in priority order and
// subtracts the exact physical and energy claims already made by higher-priority
// tasks before this source bucket is handed to the allocator.
type PolicyBucketSource = {
  id: string;
  sourceBucketId: string;
  physicalSpanStartMs?: number;
  startMs: number;
  endMs: number;
  price: number;
  backgroundKWh: number | null;
  grossBackgroundKWh: number | null;
  // The hour's OWN share of the daily budget available to managed load, read
  // straight from the budget layer's `plannedControlledKWh`. `null` means the
  // snapshot had no matching bucket (no daily-budget cap for this hour).
  //
  // Deliberately NOT derived by differencing `allowedCumKWh`. That curve is
  // clamped at the day total (`buildAllowedCumKWh`), so differencing it returns
  // an hour's share only until the cumulative meets the cap and zero for every
  // hour after — which silently unbooks the tail of any day whose plan sums past
  // its budget. The soft daily budget does exactly that by design: an hour's
  // overspend must not penalise later hours, so the per-hour plan legitimately
  // sums above `dailyBudgetKWh`. See `notes/safe-pace-two-constraints.md` for
  // the axis this quantity lives on.
  controlledShareKWh: number | null;
};

const HOUR_MS = 60 * 60 * 1000;

// Last published period end, before deadline clipping. The recorder uses this
// watermark to distinguish newly available prices from an internal replan.
export const resolvePriceHorizonAvailableUpToMs = (
  priceHorizon: readonly PriceHorizonEntry[],
): number | null => {
  return priceHorizon.length === 0 ? null : Math.max(...priceHorizon.map((entry) => entry.endMs));
};

// What a smart task's policy horizon is built from: its window, the price and
// budget layers, the admissible rate, and the bookings ranked above it. The fresh
// path keeps it so the budget-exempt rescue can rebuild the same horizon with the
// cap lifted.
export type TariffBackgroundForecast = {
  timeZone: string;
  /** Undefined means this local hour has not been learned; zero is observed. */
  grossKwhByHour: readonly (number | undefined)[];
};

export type DeferredObjectivePolicyHorizonInputs = {
  nowMs: number;
  deadlineAtMs: number;
  priceOptimizationEnabled: boolean;
  // Price + grid source for the allocation horizon, sourced directly from the
  // price layer (`buildPriceHorizonFromPeriods`). The base buckets (id /
  // startMs / endMs / price) are built from this — NOT the daily-budget
  // snapshot, which is now only the budget overlay below.
  priceHorizon: PriceHorizonEntry[];
  // OPTIONAL hourly budget overlay. The source interval is split at allowance
  // boundaries and receives its overlap share of controlled/background energy.
  // When absent, the bucket runs with no daily-budget cap and the per-hour
  // planning ceiling becomes the only constraint.
  dailyBudgetSnapshot: DailyBudgetUiPayload | null;
  /** The tariff's physical background forecast, independent of Daily budget. */
  tariffBackground?: TariffBackgroundForecast;
  // When true (an at-risk smart task that was granted the "exempt from budget"
  // rescue permission), the per-bucket daily-budget cap is lifted so the planner
  // may schedule into otherwise budget-exhausted buckets. This relaxes only the
  // soft daily-budget throttle; physical capacity stays enforced downstream at
  // admission and the capacity guard.
  exemptFromBudget: boolean;
  // The power owner's ceiling schedule bounds each bucket's reserved headroom.
  // It applies the lower working rate of the enabled limits, or leaves the
  // bucket without a ceiling when both limits are off.
  powerLimits: ScheduledPowerLimits;
  // Whether the home has solar production (a role-detected PV device). Export can
  // lift live grid headroom past the grid import target, so a PV home's plan is
  // not cut at that target (`resolveDeferredObjectivePowerLimit`).
  hasSolarProduction: boolean;
  // Hourly claims already made by higher-priority smart tasks. Physical power
  // is always deducted; planned energy is deducted only for non-exempt tasks.
  higherPriorityReservations: readonly DeferredObjectivePriorityReservation[];
  // Maximum step power of higher-ranked devices running outside smart-task
  // control. They have no timed booking, so reserve their possible draw across
  // the horizon without inventing a useful-energy claim for them.
  higherPriorityUnbookedPowerKw: number;
};

/**
 * How the house's enabled power limits bound a smart task's horizon plan
 * (`DeferredObjectivePowerLimit`): unlimited with no power limit enabled, and
 * otherwise limited. The grid import target is the admission ceiling only while
 * Grid import limit is on in a home with no solar production: live admission
 * spends signed net headroom, so solar export lets a rung above the target run,
 * and with no per-hour solar forecast the plan keeps the whole ladder there and
 * leaves the rung to live admission. A capacity-only home is limited with no
 * admission ceiling, which plans exactly as before.
 */
export const resolveDeferredObjectivePowerLimit = (
  powerLimits: PowerLimitSettings,
  hasSolarProduction: boolean,
): DeferredObjectivePowerLimit => {
  if (resolvePlanningCeilingKw(powerLimits) === null) return { kind: 'unlimited' };
  const { gridImportLimitKw } = powerLimits;
  const admissionCeilingKw = gridImportLimitKw === null || hasSolarProduction
    ? null
    : gridImportTargetKw(gridImportLimitKw);
  return { kind: 'limited', admissionCeilingKw };
};

// A continuous prefix can be scheduled even when tomorrow's prices have not
// been published. A hole before another priced period stays a read gap.
export const resolveKnownPriceCoverageEnd = (
  inputs: Pick<DeferredObjectivePolicyHorizonInputs, 'nowMs' | 'deadlineAtMs' | 'priceHorizon'>,
): number | null => {
  let coveredUntilMs = inputs.nowMs;
  for (const entry of inputs.priceHorizon) {
    if (entry.endMs <= inputs.nowMs || entry.startMs >= inputs.deadlineAtMs) continue;
    // The builder sorts each entry's boundaries; equal bounds produce no piece.
    const startMs = Math.min(entry.startMs, entry.endMs);
    const endMs = Math.max(entry.startMs, entry.endMs);
    if (endMs === startMs) continue;
    if (startMs > coveredUntilMs) return null;
    if (endMs > coveredUntilMs) coveredUntilMs = endMs;
    if (coveredUntilMs >= inputs.deadlineAtMs) return coveredUntilMs;
  }
  return coveredUntilMs > inputs.nowMs ? coveredUntilMs : null;
};

export const resolveDeferredObjectivePolicyHorizonReason = (
  inputs: DeferredObjectivePolicyHorizonInputs,
): DeferredObjectivePolicyHorizonUnavailableReason | null => {
  if (!inputs.priceOptimizationEnabled) return 'objective_price_feature_disabled';
  return resolveKnownPriceCoverageEnd(inputs) === null ? 'objective_missing_price_horizon' : null;
};

export const resolveDeadlineAwarePolicyHorizonReason = (
  inputs: DeferredObjectivePolicyHorizonInputs,
): DeferredObjectivePolicyHorizonUnavailableReason | null => (
  inputs.deadlineAtMs <= inputs.nowMs ? null : resolveDeferredObjectivePolicyHorizonReason(inputs)
);

// Unknown frozen diagnostics report the source-piece count, before reservation
// splits. Count just those boundaries without materializing allocation buckets.
export const countDeferredObjectivePolicyHorizonBuckets = (
  inputs: DeferredObjectivePolicyHorizonInputs,
): number => {
  if (inputs.deadlineAtMs <= inputs.nowMs || resolveDeferredObjectivePolicyHorizonReason(inputs) !== null) return 0;
  const overlays = collectBudgetOverlays(inputs.dailyBudgetSnapshot);
  const ceiling = planningCeilingSchedule(inputs.powerLimits);
  let count = 0;
  for (const entry of inputs.priceHorizon) {
    if (entry.endMs <= inputs.nowMs || entry.startMs >= inputs.deadlineAtMs) continue;
    count += policyBucketBoundaries(entry, overlays, ceiling.transitions, inputs.tariffBackground).length - 1;
  }
  return count;
};

export const buildDeferredObjectivePolicyHorizon = (
  params: DeferredObjectivePolicyHorizonInputs,
): DeferredObjectivePolicyHorizonResult => {
  const {
    exemptFromBudget,
    powerLimits,
    higherPriorityReservations,
    higherPriorityUnbookedPowerKw,
  } = params;
  const reasonCode = resolveDeferredObjectivePolicyHorizonReason(params);
  if (reasonCode !== null) return unavailable(reasonCode);
  const ceiling = planningCeilingSchedule(powerLimits);
  const sourceBuckets = collectPriceBuckets(params, ceiling.transitions);
  const reservationIndex = new PriorityReservationIndex(higherPriorityReservations);
  return {
    buckets: mapPolicyBuckets(
      splitPolicyBucketsAtReservationBoundaries(sourceBuckets, reservationIndex),
      exemptFromBudget,
      ceiling,
      reservationIndex,
      higherPriorityUnbookedPowerKw,
    ),
    horizonBucketCount: sourceBuckets.length,
    reasonCode: null,
  };
};

// Import prices belong to the price owner; daily-budget prices are an hourly
// projection and cannot price an individual quarter's delivery.
export const buildDeferredObjectivePolicyBucketPrices = (
  priceHorizon: readonly PriceHorizonEntry[],
): Map<string, number> => new Map(priceHorizon.map((period) => [
  new Date(period.startMs).toISOString(), period.moneyPrice,
]));

export type DeferredObjectivePolicyWindowPrice = {
  startMs: number;
  endMs: number;
  price: number | null;
};

// Preserve explicit gaps and elapsed-time geometry, including non-hour grids.
export const buildDeferredObjectivePolicyWindowPrices = (
  priceHorizon: readonly PriceHorizonEntry[],
  nowMs: number,
  deadlineAtMs: number,
): DeferredObjectivePolicyWindowPrice[] => {
  // Append to a fresh result while walking the source timeline once.
  /* eslint-disable functional/immutable-data */
  const series: DeferredObjectivePolicyWindowPrice[] = [];
  let coveredUntilMs = nowMs;
  for (const entry of priceHorizon) {
    const startMs = Math.max(nowMs, entry.startMs);
    const endMs = Math.min(deadlineAtMs, entry.endMs);
    if (endMs <= startMs) continue;
    if (startMs > coveredUntilMs) series.push({ startMs: coveredUntilMs, endMs: startMs, price: null });
    series.push({ startMs, endMs, price: entry.price });
    coveredUntilMs = endMs;
  }
  if (series.length > 0 && coveredUntilMs < deadlineAtMs) {
    series.push({ startMs: coveredUntilMs, endMs: deadlineAtMs, price: null });
  }
  /* eslint-enable functional/immutable-data */
  return series;
};

const unavailable = (
  reasonCode: DeferredObjectivePolicyHorizonUnavailableReason,
): DeferredObjectivePolicyHorizonResult => ({
  buckets: [],
  horizonBucketCount: 0,
  reasonCode,
});

// Budget overlay fields for a single horizon hour, looked up from the
// daily-budget snapshot. `null` means there was no matching snapshot bucket.
type BudgetOverlay = {
  backgroundKWh: number | null;
  grossBackgroundKWh: number | null;
  controlledShareKWh: number | null;
};

// No matching snapshot bucket: no daily-budget cap and no house-load forecast.
// `controlledShareKWh = null` keeps `resolveMaxUsefulEnergyKWh` null (no daily-budget
// cap). The unknown house load leaves `reservedHeadroomKw` absent, so the bucket
// plans its lowest step and the planning ceiling bounds its energy
// (`capacityHeadroomKw`).
const NO_BUDGET_OVERLAY: BudgetOverlay = {
  backgroundKWh: 0,
  grossBackgroundKWh: null,
  controlledShareKWh: null,
};

// Build the allocation base buckets from the PRICE-LAYER horizon (price + grid)
// and overlay the OPTIONAL daily-budget snapshot for the budget fields only.
// Availability is resolved before building these source pieces.
const collectPriceBuckets = (
  inputs: DeferredObjectivePolicyHorizonInputs,
  transitions: ReturnType<typeof planningCeilingSchedule>['transitions'],
): PolicyBucketSource[] => {
  const { nowMs, deadlineAtMs, priceHorizon, dailyBudgetSnapshot, tariffBackground } = inputs;
  const overlays = collectBudgetOverlays(dailyBudgetSnapshot);
  const allBuckets = priceHorizon.flatMap((entry) => {
    if (entry.endMs <= nowMs || entry.startMs >= deadlineAtMs) return [];
    const boundaries = policyBucketBoundaries(entry, overlays, transitions, tariffBackground);
    return boundaries.slice(0, -1).flatMap((startMs, index): PolicyBucketSource[] => {
      const endMs = boundaries[index + 1];
      if (endMs === undefined) return [];
      const overlay = overlays.find((hour) => hour.startMs <= startMs && startMs < hour.startMs + HOUR_MS)
        ?? NO_BUDGET_OVERLAY;
      // The learned gross forecast excludes managed loads. Reservations are
      // subtracted separately, never folded into this hourly demand.
      const ordinaryGross = inputs.powerLimits.tariffSchedule ? null : overlay.grossBackgroundKWh;
      const grossBackgroundKWh = tariffBackground
        ? tariffBackground.grossKwhByHour[getZonedParts(new Date(startMs), tariffBackground.timeZone).hour] ?? null
        : ordinaryGross;
      const fraction = (endMs - startMs) / HOUR_MS;
      return [{
        id: new Date(startMs).toISOString(),
        sourceBucketId: new Date(entry.startMs).toISOString(),
        ...(inputs.powerLimits.tariffSchedule ? { physicalSpanStartMs: startMs } : {}),
        startMs, endMs, price: entry.price,
        backgroundKWh: inputs.powerLimits.tariffSchedule
          ? null : prorateNullableEnergy(overlay.backgroundKWh, fraction),
        grossBackgroundKWh: prorateNullableEnergy(grossBackgroundKWh, fraction),
        controlledShareKWh: overlay.controlledShareKWh === null ? null : overlay.controlledShareKWh * fraction,
      }];
    });
  });
  return allBuckets;
};

// Daily-budget learning stays hourly. Split each native price interval where an
// hourly allowance changes and distribute that allowance by elapsed duration.
const collectBudgetOverlays = (
  snapshot: DailyBudgetUiPayload | null,
): Array<BudgetOverlay & { startMs: number }> => {
  if (!snapshot) return [];
  const byStart = new Map<number, BudgetOverlay & { startMs: number }>();
  for (const dateKey of [snapshot.todayKey, snapshot.tomorrowKey]) {
    const day = dateKey ? snapshot.days[dateKey] : undefined;
    if (!day) continue;
    for (const overlay of collectDayBudgetOverlays(day)) {
      if (!byStart.has(overlay.startMs)) byStart.set(overlay.startMs, overlay);
    }
  }
  return [...byStart.values()];
};

/** The enabled hourly forecasts and allowances that can affect this allocation window. */
export const budgetHorizonSignature = (
  snapshot: DailyBudgetUiPayload | null,
  nowMs: number,
  deadlineAtMs: number,
): ReadonlyArray<readonly [number, number | null, number | null, number | null]> => (
  collectBudgetOverlays(snapshot)
    .filter(({ startMs }) => startMs < deadlineAtMs && startMs + HOUR_MS > nowMs)
    .map(({ startMs, backgroundKWh, grossBackgroundKWh, controlledShareKWh }) => (
      [startMs, backgroundKWh, grossBackgroundKWh, controlledShareKWh] as const
    ))
);

const collectDayBudgetOverlays = (
  day: DailyBudgetDayPayload,
): Array<BudgetOverlay & { startMs: number }> => {
  const starts = day.buckets.startUtc;
  if (!Array.isArray(starts)) return [];
  // A DISABLED daily budget imposes no soft cap. The disabled-state snapshot
  // still carries an all-zero `plannedControlledKWh` array, which would read as a
  // controlled share of 0 — clamping every smart task's allocation to zero useful
  // energy (`cannot_meet`) whenever the user has daily budget off. Only the
  // learned house-load forecast, which does not depend on the budget, is read,
  // so the per-hour planning ceiling less that load is the only constraint.
  if (!day.budget.enabled) {
    const houseLoadKWh = day.buckets.plannedGrossUncontrolledKWh;
    if (!Array.isArray(houseLoadKWh)) return [];
    return starts.flatMap((startIso, index) => {
      const startMs = new Date(startIso).getTime();
      if (!Number.isFinite(startMs)) return [];
      return [{
        startMs,
        backgroundKWh: 0,
        grossBackgroundKWh: finiteOrNull(houseLoadKWh[index]),
        controlledShareKWh: null,
      }];
    });
  }
  const plannedControlledKWh = Array.isArray(day.buckets.plannedControlledKWh)
    ? day.buckets.plannedControlledKWh
    : [];
  const plannedUncontrolledKWh = Array.isArray(day.buckets.plannedUncontrolledKWh)
    ? day.buckets.plannedUncontrolledKWh
    : [];
  const plannedGrossUncontrolledKWh = day.buckets.plannedGrossUncontrolledKWh;
  return starts.flatMap((startIso, index) => {
    const startMs = new Date(startIso).getTime();
    if (!Number.isFinite(startMs)) return [];
    const backgroundKWh = finiteOrNull(plannedUncontrolledKWh[index]);
    return [{
      startMs,
      backgroundKWh,
      grossBackgroundKWh: finiteOrNull(plannedGrossUncontrolledKWh?.[index]) ?? backgroundKWh,
      controlledShareKWh: nonNegativeOrNull(plannedControlledKWh[index]),
    }];
  });
};

const finiteOrNull = (value: number | undefined): number | null => (
  typeof value === 'number' && Number.isFinite(value) ? value : null
);

// A controlled share is an energy quantity: negative is malformed, not a valid
// "no room this hour" decision. Resolve it to `null` (no daily-budget cap for
// this bucket) rather than letting it read as a 0 cap, which would silently
// make the hour unbookable on junk data — the same failure this PR fixes, from
// a different direction. Mirrors `normalizeReservedHeadroomKw` in
// `bucketAllocation.ts`, which resolves a negative headroom forecast to
// "unavailable" at the same boundary. A genuine zero share is preserved: it is
// the budget layer's real answer that this hour has nothing for managed load.
const nonNegativeOrNull = (value: number | undefined): number | null => {
  const finite = finiteOrNull(value);
  return finite === null || finite < 0 ? null : finite;
};

// The gross forecast is an estimate per local clock hour. DST changes are
// elapsed hours, so repeated hours share the same learned hour-of-day.
const backgroundBoundaries = (entry: PriceHorizonEntry, timeZone: string): number[] => {
  const { minute, second } = getZonedParts(new Date(entry.startMs), timeZone);
  const elapsedMs = minute * 60_000 + second * 1000 + entry.startMs % 1000;
  const first = entry.startMs + HOUR_MS - elapsedMs;
  return Array.from({ length: Math.max(0, Math.ceil((entry.endMs - first) / HOUR_MS)) }, (_, index) => (
    first + index * HOUR_MS
  ));
};

const policyBucketBoundaries = (
  entry: PriceHorizonEntry,
  overlays: readonly (BudgetOverlay & { startMs: number })[],
  transitions: ReturnType<typeof planningCeilingSchedule>['transitions'],
  tariffBackground: TariffBackgroundForecast | undefined,
): number[] => [...new Set([
  entry.startMs, entry.endMs,
  ...transitions(entry.startMs, entry.endMs),
  ...(tariffBackground ? backgroundBoundaries(entry, tariffBackground.timeZone) : []),
  ...overlays.flatMap((overlay) => [overlay.startMs, overlay.startMs + HOUR_MS])
    .filter((boundary) => boundary > entry.startMs && boundary < entry.endMs),
])].sort((left, right) => left - right);

const mapPolicyBuckets = (
  buckets: PolicyBucketSource[],
  exemptFromBudget: boolean,
  ceiling: ReturnType<typeof planningCeilingSchedule>,
  reservationIndex: PriorityReservationIndex,
  higherPriorityUnbookedPowerKw: number,
): DeferredObjectiveHorizonBucket[] => {
  return buckets.map((bucket) => {
    const higher = resolveReservationsForBucket(bucket, reservationIndex);
    const higherPriorityAdmissionPowerKw = higherPriorityUnbookedPowerKw + (higher?.admissionPowerKw ?? 0);
    const cap = resolveMaxUsefulEnergyKWh(bucket, exemptFromBudget);
    const ceilingKw = ceiling.at(bucket.startMs);
    const reservedHeadroomKw = resolveReservedHeadroomKw(bucket, ceilingKw, higherPriorityAdmissionPowerKw);
    return {
      id: bucket.id,
      sourceBucketId: bucket.sourceBucketId,
      ...(bucket.physicalSpanStartMs === undefined ? {} : { physicalSpanStartMs: bucket.physicalSpanStartMs }),
      startMs: bucket.startMs,
      endMs: bucket.endMs,
      // Raw price is the sole price signal. The allocator fills hours
      // cheapest-first by comparing these relatively (currency-invariant band)
      // and the live deferral compares them by ratio. Every source bucket carries
      // the price the price owner resolved for it (`buildPriceHorizonFromPeriods`).
      price: bucket.price,
      ...(cap !== null ? { maxUsefulEnergyKWh: cap } : {}),
      ...(reservedHeadroomKw !== null ? { reservedHeadroomKw } : {}),
      // An unknown house load cannot certify a rate for step promotion, but the
      // planning ceiling still bounds energy and the other booked draws.
      ...(reservedHeadroomKw === null && ceilingKw !== null
        ? { capacityHeadroomKw: Math.max(0, ceilingKw - higherPriorityAdmissionPowerKw) } : {}),
      ...(higherPriorityAdmissionPowerKw > 0
        ? { higherPriorityAdmissionPowerKw }
        : {}),
      ...(higher && higher.energySegments.length > 0
        ? { higherPriorityEnergyReservations: higher.energySegments }
        : {}),
    };
  });
};

const prorateNullableEnergy = (
  value: number | null,
  fraction: number,
): number | null => value === null ? null : value * fraction;

// A source price hour is not necessarily a single physical-capacity interval:
// a higher-priority task may reserve different steps for different parts of
// that hour. Split at every exact claim boundary before deriving kW headroom so
// a lower-priority task can use the genuinely-free remainder instead of seeing
// the highest step flattened across the whole hour. Energy-valued forecast
// fields are prorated; price and the stable source identity remain unchanged.
// Consecutive boundaries pair up into `[start, end)` parts; the final boundary
// is an end only, so it opens nothing.
/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
const boundaryParts = (ordered: readonly number[]): Array<{ startMs: number; endMs: number }> => {
  const parts: Array<{ startMs: number; endMs: number }> = [];
  for (const [index, startMs] of ordered.entries()) {
    const endMs = ordered[index + 1];
    if (endMs === undefined) break;
    parts.push({ startMs, endMs });
  }
  return parts;
};
/* eslint-enable functional/immutable-data */

const splitPolicyBucketsAtReservationBoundaries = (
  buckets: readonly PolicyBucketSource[],
  reservationIndex: PriorityReservationIndex,
): PolicyBucketSource[] => buckets.flatMap((bucket) => {
  const boundaries = new Set<number>([bucket.startMs, bucket.endMs]);
  for (const { segment } of reservationIndex.overlapping(bucket)) {
    if (segment.startMs > bucket.startMs && segment.startMs < bucket.endMs) {
      boundaries.add(segment.startMs);
    }
    if (segment.endMs > bucket.startMs && segment.endMs < bucket.endMs) {
      boundaries.add(segment.endMs);
    }
  }
  const ordered = [...boundaries].sort((left, right) => left - right);
  if (ordered.length === 2) return [bucket];
  const originalDurationMs = bucket.endMs - bucket.startMs;
  return boundaryParts(ordered).map(({ startMs, endMs }) => {
    const fraction = (endMs - startMs) / originalDurationMs;
    return {
      ...bucket,
      id: `${bucket.id}:${startMs}-${endMs}`,
      startMs,
      endMs,
      backgroundKWh: prorateNullableEnergy(bucket.backgroundKWh, fraction),
      grossBackgroundKWh: prorateNullableEnergy(bucket.grossBackgroundKWh, fraction),
      controlledShareKWh: prorateNullableEnergy(bucket.controlledShareKWh, fraction),
    };
  });
});

type HourReservation = {
  admissionPowerKw: number;
  energySegments: Array<{ startMs: number; endMs: number; plannedKWh: number }>;
};

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
const resolveReservationsForBucket = (
  bucket: PolicyBucketSource,
  reservationIndex: PriorityReservationIndex,
): HourReservation | undefined => {
  const admissionByDeviceId = new Map<string, number>();
  const energySegments: HourReservation['energySegments'] = [];
  for (const { reservation, segment } of reservationIndex.overlapping(bucket)) {
    admissionByDeviceId.set(
      reservation.deviceId,
      Math.max(admissionByDeviceId.get(reservation.deviceId) ?? 0, reservation.admissionPowerKw),
    );
    if (!reservation.admissionOnly && !reservation.exemptFromBudget) {
      energySegments.push(segment);
    }
  }
  if (admissionByDeviceId.size === 0) return undefined;
  return {
    admissionPowerKw: [...admissionByDeviceId.values()].reduce((sum, powerKw) => sum + powerKw, 0),
    energySegments,
  };
};
/* eslint-enable functional/immutable-data */

// Residual physical room after gross background and every higher-priority
// smart-task step reservation. Clamped at zero; null means the house-load
// forecast is unavailable, or no power limit is enabled so no ceiling exists to
// reserve room under, and the planner falls back to its existing live guards.
const resolveReservedHeadroomKw = (
  bucket: PolicyBucketSource,
  planningCeilingKw: number | null,
  higherPriorityAdmissionPowerKw: number,
): number | null => {
  // No ceiling is genuine absence, not a large rate: the key is omitted, which
  // `resolveBucketStepCapacityKWh` and the step probes read as "no forecast".
  if (planningCeilingKw === null) return null;
  // A pace of zero is reachable and is REPORTED, not suppressed: `modeCards.ts`
  // validates a Flow-set hard cap as `> 0` without comparing it to the persisted
  // margin, so `limitKw` below `marginKw` floors the rate at 0. Returning `null`
  // there would omit the key, and `resolveBucketStepCapacityKWh` reads an omitted
  // headroom as `POSITIVE_INFINITY` — turning "the guard admits nothing" into
  // "unlimited", the fabricated stand-in the root AGENTS.md forbids. Zero is a
  // measurement; it travels as zero.
  const physicalBackgroundKWh = bucket.grossBackgroundKWh;
  if (physicalBackgroundKWh === null) return null;
  const durationHours = (bucket.endMs - bucket.startMs) / (60 * 60 * 1000);
  if (durationHours <= 0) return null;
  const uncontrolledKw = Math.max(0, physicalBackgroundKWh / durationHours);
  return Math.max(0, planningCeilingKw - uncontrolledKw - Math.max(0, higherPriorityAdmissionPowerKw));
};

const resolveMaxUsefulEnergyKWh = (
  bucket: PolicyBucketSource,
  exemptFromBudget: boolean,
): number | null => {
  // "Exempt from budget" lifts the per-bucket daily-budget cap entirely; the
  // bucket falls back to the device's step capacity in allocation, and physical
  // limits are enforced downstream (admission / capacity guard).
  if (exemptFromBudget) return null;
  // The hour's own controlled share, as the budget layer allocated it.
  //
  // Numerically this equals `plannedKWh - plannedUncontrolledKWh`: both
  // producers conserve the split exactly (`buildPlanBreakdown` derives
  // uncontrolled from a share then floors the remainder; `buildPlannedSplit`
  // returns `plannedUncontrolled = planned - plannedControlled`). We read the
  // field rather than re-subtract because the split is the budget layer's to
  // define — including the controlled floor and uncontrolled reserve that shape
  // it — and a consumer recomputing it would fork that definition the next time
  // it changes.
  return bucket.controlledShareKWh;
};
