import { truncateToUtcHour } from '../utils/hourBuckets';
import { addToHourlyBuckets } from './trackerBucketChanges';
import type { PowerTrackerState, PowerSampleReading, TaskExemptPowerWindow } from './trackerTypes';

export const calculateEnergyAcrossBoundaries = (params: {
  startTs: number;
  endTs: number;
  powerW: number;
  buckets: Map<string, number>;
  budgets: Map<string, number>;
  budgetKWh: number | null;
  hourBudgetKWhAt?: (hourStartMs: number) => number;
}) => {
  const { startTs, endTs, powerW, buckets, budgets, budgetKWh } = params;
  let currentTs = startTs;
  let remainingMs = endTs - startTs;

  while (remainingMs > 0) {
    const hourStart = truncateToUtcHour(currentTs);
    const hourEnd = hourStart + 60 * 60 * 1000;
    const segmentMs = Math.min(remainingMs, hourEnd - currentTs);
    const energyKWh = (powerW / 1000) * (segmentMs / 3600000);
    const bucketKey = new Date(hourStart).toISOString();

    buckets.set(bucketKey, (buckets.get(bucketKey) || 0) + energyKWh);
    if (budgetKWh !== null) {
      budgets.set(bucketKey, params.hourBudgetKWhAt?.(hourStart) ?? budgetKWh);
    }

    remainingMs -= segmentMs;
    currentTs += segmentMs;
  }
};

export function normalizeDevicePowerWById(
  devicePowerWById: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!devicePowerWById) return undefined;
  const entries = Object.entries(devicePowerWById).flatMap(([deviceId, powerW]) => (
    deviceId && typeof powerW === 'number' && Number.isFinite(powerW)
      ? [[deviceId, Math.max(0, powerW)] as const]
      : []
  ));
  return Object.fromEntries(entries);
}

type DeviceHours = Record<string, number>;
type PendingHour = { base: DeviceHours; hour: string; total: number };

// Readers see a flat history, but successive samples can replace the active
// hour without copying the entire history or retaining a chain of snapshots.
const pendingHours = new WeakMap<() => DeviceHours, PendingHour>();

function deviceHourReader(pending: PendingHour): () => DeviceHours {
  let history = pending.base;
  const read = () => {
    const update = pendingHours.get(read);
    if (update) {
      history = { ...history, [update.hour]: update.total };
      pendingHours.delete(read);
    }
    return history;
  };
  pendingHours.set(read, pending);
  return read;
}

function pendingDeviceHour(previous: Record<string, DeviceHours> | undefined, deviceId: string) {
  const descriptor = previous && Object.getOwnPropertyDescriptor(previous, deviceId);
  return descriptor?.get && pendingHours.get(descriptor.get);
}

function changedDeviceHours(
  previous: Record<string, DeviceHours> | undefined,
  deviceId: string,
  increments: Map<string, number>,
): PropertyDescriptor | undefined {
  if (increments.size === 1) {
    const [hour, increment] = increments.entries().next().value!;
    const pending = pendingDeviceHour(previous, deviceId);
    const current = pending?.hour === hour ? pending : undefined;
    const base = current?.base ?? previous?.[deviceId] ?? {};
    const before = current?.total ?? base[hour];
    const total = (before ?? 0) + increment;
    if (before === total) return undefined;
    return { enumerable: true, configurable: true, get: deviceHourReader({ base, hour, total }) };
  }
  // An interval spanning an hour boundary settles both hours together.
  const before = previous?.[deviceId];
  const value = addToHourlyBuckets(before, increments);
  return value === before ? undefined : { enumerable: true, configurable: true, writable: true, value };
}

export function serializeDeviceBuckets(
  previous: PowerTrackerState['deviceBuckets'],
  incrementsByDeviceId: Map<string, Map<string, number>>,
): PowerTrackerState['deviceBuckets'] {
  let descriptors: PropertyDescriptorMap | undefined;
  for (const [deviceId, increments] of incrementsByDeviceId) {
    if (increments.size === 0) continue;
    const change = changedDeviceHours(previous, deviceId, increments);
    if (!change) continue;
    // A spread would read every pending history, including idle devices.
    descriptors ??= Object.getOwnPropertyDescriptors(previous ?? {});
    // eslint-disable-next-line functional/immutable-data -- Private descriptor copy for this snapshot.
    descriptors[deviceId] = change;
  }
  if (descriptors) return Object.defineProperties({}, descriptors);
  return previous && Object.keys(previous).length > 0 ? previous : undefined;
}

export function pruneHourlyBucketsOnly(params: {
  buckets?: Record<string, number>;
  hourlyThreshold: number;
}): Map<string, number> | undefined {
  const { buckets, hourlyThreshold } = params;
  if (!buckets) return undefined;
  const nextBuckets = new Map<string, number>();
  for (const [isoKey, kWh] of Object.entries(buckets)) {
    const timestamp = new Date(isoKey).getTime();
    if (!Number.isNaN(timestamp) && timestamp >= hourlyThreshold) {
      nextBuckets.set(isoKey, kWh);
    }
  }
  return nextBuckets;
}

// Floor each aged hour before folding it into the per-day total: a legacy solar-export hour
// (persisted before the write-side clamp) carries negative kWh that a read-side
// `Math.max(0, dailyTotal)` can't repair once it has been summed into the day.
export function foldAgedHourIntoDay(
  dayHourBuckets: Map<string, Map<number, number>>,
  nextDailyTotals: Map<string, number>,
  dateKey: string,
  hourOfDay: number,
  kWh: number,
): void {
  const agedKWh = Math.max(0, kWh);
  const hours = dayHourBuckets.get(dateKey) ?? new Map<number, number>();
  hours.set(hourOfDay, Math.max(0, hours.get(hourOfDay) ?? 0) + agedKWh);
  dayHourBuckets.set(dateKey, hours);
  // Floor the existing per-day baseline too: an earlier prune may have stored a negative
  // daily total for a partially-aged solar-export day before the clamp landed.
  nextDailyTotals.set(dateKey, Math.max(0, nextDailyTotals.get(dateKey) || 0) + agedKWh);
}

function accumulatePowerIfAvailable(params: {
  previousPowerW?: number;
  nextPowerW?: number;
  startTs: number;
  endTs: number;
  buckets: Map<string, number>;
}): void {
  const { previousPowerW, nextPowerW, startTs, endTs, buckets } = params;
  if (typeof previousPowerW !== 'number' || typeof nextPowerW !== 'number') return;
  calculateEnergyAcrossBoundaries({
    startTs,
    endTs,
    powerW: previousPowerW,
    buckets,
    budgets: new Map(),
    budgetKWh: null,
  });
}

/**
 * Accrues the held sample's controlled / uncontrolled / exempt / per-device
 * energy over [startTs, endTs]. Each family integrates only when both the
 * previous and next reading exist (the same both-endpoints rule as the four
 * historical `accumulatePowerIfAvailable` calls this replaces in
 * `recordPowerSample`).
 */
export function accrueTrackedSampleFamilies(params: {
  previous: TrackedSample;
  next: TrackedSample;
  startTs: number;
  endTs: number;
  controlledBuckets: Map<string, number>;
  uncontrolledBuckets: Map<string, number>;
  exemptBuckets: Map<string, number>;
  uncontrolledExemptBuckets: Map<string, number>;
  deviceBuckets: Map<string, Map<string, number>>;
}): void {
  const { previous, next, startTs, endTs } = params;
  accumulatePowerIfAvailable({
    previousPowerW: previous.controlledPowerW,
    nextPowerW: next.controlledPowerW,
    startTs,
    endTs,
    buckets: params.controlledBuckets,
  });
  accumulatePowerIfAvailable({
    previousPowerW: previous.uncontrolledPowerW,
    nextPowerW: next.uncontrolledPowerW,
    startTs,
    endTs,
    buckets: params.uncontrolledBuckets,
  });
  accrueExemptEnergy(previous, next, params);
  accumulateDevicePowerIfAvailable({
    previousPowerWById: previous.devicePowerWById,
    nextPowerWById: next.devicePowerWById,
    startTs,
    endTs,
    bucketsByDeviceId: params.deviceBuckets,
  });
}

type ExemptAccrualInterval = {
  startTs: number;
  endTs: number;
  exemptBuckets: Map<string, number>;
  uncontrolledExemptBuckets: Map<string, number>;
};

function accrueExemptEnergy(previous: TrackedSample, next: TrackedSample, interval: ExemptAccrualInterval): void {
  if (previous.exemptPowerW === undefined || next.exemptPowerW === undefined) return;
  const { startTs, endTs } = interval;
  const windows = previous.taskExemptPowerWindows ?? [];
  const edges = windows.flatMap(({ startsAtMs, endsAtMs }) => (
    [startsAtMs, endsAtMs].filter((atMs) => startTs < atMs && atMs < endTs)
  ));
  const boundaries = [...new Set([startTs, endTs, ...edges])].sort((a, b) => a - b);
  for (const [index, from] of boundaries.entries()) {
    const to = boundaries[index + 1];
    if (to === undefined) break;
    const exempt = exemptPowerAt(previous, windows, from);
    accumulatePowerIfAvailable({
      previousPowerW: exempt.exemptPowerW, nextPowerW: next.exemptPowerW,
      startTs: from, endTs: to, buckets: interval.exemptBuckets,
    });
    accumulatePowerIfAvailable({
      previousPowerW: exempt.uncontrolledExemptPowerW ?? 0, nextPowerW: next.uncontrolledExemptPowerW ?? 0,
      startTs: from, endTs: to, buckets: interval.uncontrolledExemptBuckets,
    });
  }
}

function exemptPowerAt(
  sample: TrackedSample, windows: readonly TaskExemptPowerWindow[], atMs: number,
): Pick<TrackedSample, 'exemptPowerW' | 'uncontrolledExemptPowerW'> {
  const { controlledPowerW, uncontrolledPowerW } = sample;
  if (windows.length === 0 || controlledPowerW === undefined || uncontrolledPowerW === undefined) return sample;
  let taskW = 0;
  let uncontrolledTaskW = 0;
  for (const window of windows) {
    if (atMs < window.startsAtMs || atMs >= window.endsAtMs) continue;
    taskW += window.powerW;
    if (window.uncontrolled) uncontrolledTaskW += window.powerW;
  }
  return resolveExemptSample(
    controlledPowerW + uncontrolledPowerW, controlledPowerW, uncontrolledPowerW, (sample.exemptPowerW ?? 0) + taskW,
    (sample.uncontrolledExemptPowerW ?? 0) + uncontrolledTaskW,
  );
}

export function accumulateDevicePowerIfAvailable(params: {
  previousPowerWById?: Record<string, number>;
  nextPowerWById?: Record<string, number>;
  startTs: number;
  endTs: number;
  bucketsByDeviceId: Map<string, Map<string, number>>;
}): void {
  const { previousPowerWById, nextPowerWById, startTs, endTs, bucketsByDeviceId } = params;
  if (!previousPowerWById || !nextPowerWById) return;
  for (const [deviceId, previousPowerW] of Object.entries(previousPowerWById)) {
    if (typeof previousPowerW !== 'number' || !Number.isFinite(previousPowerW)) continue;
    if (!Object.prototype.hasOwnProperty.call(nextPowerWById, deviceId)) continue;
    let deviceBuckets = bucketsByDeviceId.get(deviceId);
    if (!deviceBuckets) {
      deviceBuckets = new Map<string, number>();
      bucketsByDeviceId.set(deviceId, deviceBuckets);
    }
    calculateEnergyAcrossBoundaries({
      startTs,
      endTs,
      powerW: Math.max(0, previousPowerW),
      buckets: deviceBuckets,
      budgets: new Map(),
      budgetKWh: null,
    });
  }
}

/** The measured attribution families held between two whole-home readings. */
type TrackedSample = {
  controlledPowerW?: number;
  uncontrolledPowerW?: number;
  exemptPowerW?: number;
  uncontrolledExemptPowerW?: number;
  taskExemptPowerWindows?: readonly TaskExemptPowerWindow[];
  devicePowerWById?: Record<string, number>;
};

/**
 * Attribution is bounded by gross consumption, independently of net import.
 * A solar-fed appliance's exempt draw belongs to its own managed/background side.
 */
export function resolveTrackedSample(sample: PowerSampleReading): TrackedSample {
  const grossPowerW = Math.max(0, sample.grossConsumptionW ?? sample.currentPowerW);
  const controlledPowerW = resolveBoundedTrackedPowerW(grossPowerW, sample.controlledPowerW);
  const uncontrolledPowerW = controlledPowerW === undefined ? undefined : Math.max(0, grossPowerW - controlledPowerW);
  return {
    controlledPowerW,
    uncontrolledPowerW,
    ...resolveExemptSample(
      grossPowerW, controlledPowerW, uncontrolledPowerW, sample.exemptPowerW, sample.uncontrolledExemptPowerW,
    ),
    taskExemptPowerWindows: sample.taskExemptPowerWindows,
    devicePowerWById: normalizeDevicePowerWById(sample.currentDevicePowerWById),
  };
}

function resolveBoundedTrackedPowerW(currentPowerW: number, trackedPowerW?: number): number | undefined {
  if (typeof trackedPowerW !== 'number' || !Number.isFinite(trackedPowerW)) return undefined;
  return Math.max(0, Math.min(trackedPowerW, currentPowerW));
}

/** Bounds the portions separately so a clipped background reading cannot become managed energy. */
function resolveExemptSample(
  grossPowerW: number,
  controlledPowerW: number | undefined,
  uncontrolledPowerW: number | undefined,
  exemptPowerW: number | undefined,
  uncontrolledExemptPowerW: number | undefined,
): Pick<TrackedSample, 'exemptPowerW' | 'uncontrolledExemptPowerW'> {
  if (typeof exemptPowerW !== 'number' || !Number.isFinite(exemptPowerW)) return {};
  const total = Math.max(0, exemptPowerW);
  // Split device evidence before capping to the meter: an oversized background
  // reading must not consume the managed device's exemption.
  const background = Math.max(0, Math.min(total, uncontrolledExemptPowerW ?? 0));
  const boundedBackground = Math.min(background, uncontrolledPowerW ?? grossPowerW);
  const managed = Math.min(total - background, controlledPowerW ?? grossPowerW);
  return {
    exemptPowerW: Math.min(grossPowerW, managed + boundedBackground),
    uncontrolledExemptPowerW: boundedBackground,
  };
}

type ExemptFamilyAggregate = {
  buckets?: Record<string, number>;
  dailyTotals: Record<string, number>;
  hourlyAverages: Record<string, { sum: number; count: number }>;
};

type ExemptAggregateForType = (
  buckets?: Record<string, number>,
  dailyTotals?: Record<string, number>,
  hourlyAverages?: Record<string, { sum: number; count: number }>,
) => ExemptFamilyAggregate;

/** Preserve absence on pre-attribution histories; otherwise fold the share with the owning retention policy. */
export function buildUncontrolledExemptAggregatePatch(
  state: PowerTrackerState,
  aggregateForType: ExemptAggregateForType,
): Partial<PowerTrackerState> {
  if (!state.uncontrolledExemptBuckets
    && !state.uncontrolledExemptDailyTotals
    && !state.uncontrolledExemptHourlyAverages) {
    return {};
  }
  const aggregate = aggregateForType(
    state.uncontrolledExemptBuckets, state.uncontrolledExemptDailyTotals, state.uncontrolledExemptHourlyAverages,
  );
  return {
    uncontrolledExemptBuckets: aggregate.buckets,
    uncontrolledExemptDailyTotals: aggregate.dailyTotals,
    uncontrolledExemptHourlyAverages: aggregate.hourlyAverages,
  };
}
