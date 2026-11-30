import { CAR_CHARGE_LIMIT_CAPABILITY_ID, readConfiguredCarChargeLimit } from '../carChargeLimit';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from '../managerControl';
import { isEvChargingState, isEvPlugStateConnected } from '../../../packages/shared-domain/src/evPlugState';
import type {
  FlowReportedCapabilitiesForDevice,
  FlowReportedCapabilityEntry,
} from './flowReportedCapabilities';
import type {
  DeviceStateOfChargeSnapshot,
  EvChargingState,
} from '../../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { hasCarStateOfChargeChanged } from './carStateOfChargeWrite';
import { stateOfChargeLevelsDiffer } from './stateOfChargeLevel';

/**
 * The level arrived on the charger device (a battery capability or the flow
 * card), not through the car link. The percentage is still the car's: an
 * ordinary charger cannot know it (see `DeviceStateOfChargeSnapshot.source`).
 * One constant rather than a literal per
 * site, so the build and the level re-resolution beside it cannot drift apart —
 * the car path hoists its `source` for the same reason.
 */
const CHARGER_SOURCE = { kind: 'charger' } as const;

export const EV_SOC_CAPABILITY_ID = 'measure_battery' as const;
export const EV_SOC_NATIVE_CAPABILITY_IDS = [
  EV_SOC_CAPABILITY_ID,
  'measure_soc_usable',
  'measure_soc_level',
] as const;

type StateOfChargeCandidate = {
  percent: number;
  observedAtMs: number;
  capabilityId: string;
  source: DeviceStateOfChargeSnapshot['source'];
};

// The session anchoring / invalidation pair the caller already knows about.
// Threaded through the parse so a full refresh reasons from the retained
// session instead of re-deriving one from whatever timestamp the charging-state
// capability happens to carry right now (see `resolveEvSessionBoundary`).
type RetainedStateOfChargeSession = Pick<
  DeviceStateOfChargeSnapshot, 'sessionStartedAtMs' | 'invalidatedAtMs'
>;

/**
 * Resolve session boundaries from the newest accepted plug observation. A full
 * parse runs before the observation merge: letting an older unplug reach the
 * boundary resolver would manufacture an invalidation that a later restoration
 * of the connected state cannot undo.
 */
export function withRetainedEvSessionState(
  capabilityObj: DeviceCapabilityMap, previous: TransportDeviceSnapshot | undefined,
): DeviceCapabilityMap {
  const observedAtMs = previous?.evChargingStateObservedAtMs;
  if (previous?.evChargingState === undefined || observedAtMs === undefined) return capabilityObj;
  const incomingAtMs = toCapabilityTimestampMs(capabilityObj.evcharger_charging_state?.lastUpdated);
  if (incomingAtMs !== undefined && incomingAtMs >= observedAtMs) return capabilityObj;
  return {
    ...capabilityObj,
    evcharger_charging_state: { value: previous.evChargingState, lastUpdated: observedAtMs },
  };
}

/**
 * The charger's level as a full parse sees it.
 *
 * `retained` is the level transport already holds for this charger. It carries
 * the session anchor forward: a full refresh sees only the CURRENT plug state,
 * never the plug-out that preceded it, so re-deriving the anchor from scratch
 * would let a mid-session charging-state change look like a reconnect and
 * invalidate the last SoC report. Same rule as "never let an older full fetch
 * erase a fresher realtime observation" (`lib/device/AGENTS.md`). It also lets an
 * adopting charger retain a car reading.
 *
 * `eligibleCarIds` says whether the user ticked any car for this charger. When
 * they have, the car link is the ONLY source of its battery level: a battery
 * capability on the charger device and the `report_evcharger_battery_level`
 * flow card are both ignored, so the level cannot flip between two sources mid-session and the user
 * gets what they asked for. The value itself arrives on the realtime seam
 * (`updateStateOfChargeFromCarObservation`); parse's job is to carry it, not to
 * re-derive it.
 */
export function resolveStateOfChargeSnapshot(
  deviceClassKey: string,
  capabilityObj: DeviceCapabilityMap,
  reportedCapabilities: FlowReportedCapabilitiesForDevice,
  retained: DeviceStateOfChargeSnapshot | undefined,
  eligibleCarIds: readonly string[],
): DeviceStateOfChargeSnapshot | undefined {
  if (deviceClassKey !== 'evcharger') return undefined;

  const candidate = eligibleCarIds.length > 0
    ? retainedCarCandidate(retained, eligibleCarIds)
    : resolveStateOfChargeCandidate(capabilityObj, retained?.source);
  if (!candidate) return undefined;

  // The candidate's provenance travels with it into the build; there is no
  // second pass re-stamping `source` onto the result, which is what made a
  // car-sourced reading with no car id representable in the first place.
  return buildStateOfChargeSnapshot(
    candidate,
    resolveEvSessionBoundary(capabilityObj, reportedCapabilities, retained),
  );
}

/**
 * The car-sourced level parse is carrying forward, or nothing.
 *
 * An adopting charger has no candidate of its own to fall back to — that is the
 * point of the opt-in — so before the first car reading lands (a fresh install,
 * or a restart mid-session) it reports no level at all rather than briefly
 * showing the flow card's. A reading the charger itself produced is never
 * retained here: the toggle may have been switched on with one still present.
 */
function retainedCarCandidate(
  retained: DeviceStateOfChargeSnapshot | undefined,
  eligibleCarIds: readonly string[],
): StateOfChargeCandidate | null {
  if (retained === undefined) return null;
  const { source } = retained;
  if (source.kind !== 'car') return null;
  // Re-checked against the CURRENT eligibility set, not just "some car supplied
  // it". Switching a charger from car A to car B otherwise leaves A's percentage
  // in place for the rest of the session, because the flag stays true and the
  // retained value still looks car-sourced.
  if (!eligibleCarIds.includes(source.carId)) return null;
  return {
    percent: retained.report.percent,
    observedAtMs: retained.report.observedAtMs,
    capabilityId: retained.capabilityId,
    source,
  };
}

/** Carry the report only while the same charger session is observed. */
export function retainFlowCarChargeLimit(
  snapshot: TransportDeviceSnapshot,
  previous: TransportDeviceSnapshot | undefined,
  eligibleCarIds: readonly string[],
  sessionCapabilities: DeviceCapabilityMap,
): TransportDeviceSnapshot {
  const percent = previous?.flowCarChargeLimitPercent;
  if (!snapshot.isEvCharger || percent === undefined || eligibleCarIds.length > 0
    || isDisconnectedEvState(getStringCapabilityValue(sessionCapabilities.evcharger_charging_state?.value))) {
    return snapshot;
  }
  const { stateOfCharge } = snapshot;
  return {
    ...snapshot,
    flowCarChargeLimitPercent: percent,
    ...(stateOfCharge ? { stateOfCharge: withLevel(stateOfCharge, percent) } : {}),
  };
}

/* eslint-disable functional/immutable-data, no-param-reassign -- Update the live transport snapshot. */
/** Returns whether an accepted Flow report changes the published level. */
export function updateFlowCarChargeLimit(snapshot: TransportDeviceSnapshot, percent: number): boolean {
  if (snapshot.flowCarChargeLimitPercent === percent) return false;
  snapshot.flowCarChargeLimitPercent = percent;
  const previous = snapshot.stateOfCharge;
  if (!previous) return false;
  const next = withLevel(previous, percent);
  if (!stateOfChargeLevelsDiffer(previous.level, next.level)) return false;
  snapshot.stateOfCharge = next;
  return true;
}
/* eslint-enable functional/immutable-data, no-param-reassign */

/**
 * Writes a live battery-level reading onto the charger — its own
 * (`updateStateOfChargeFromRealtimeCapability`) or its associated car's
 * (`updateStateOfChargeFromCarObservation`). Both take the same session
 * anchoring, the same invalidation carry-forward and the same status rule,
 * because a car-sourced level is the charger's level as far as everything
 * downstream is concerned; only its provenance differs. Returns the reading as
 * built (`built`) and as stored after the carry-forward (`stored`).
 */
/* eslint-disable functional/immutable-data, no-param-reassign --
   In-place update avoids another state or accumulator copy. */
function applyLiveStateOfChargeReading(
  snapshot: TransportDeviceSnapshot,
  reading: StateOfChargeCandidate,
): { built: DeviceStateOfChargeSnapshot; stored: DeviceStateOfChargeSnapshot } {
  const previous = snapshot.stateOfCharge;
  const flowCarChargeLimitPercent = snapshot.flowCarChargeLimitPercent;
  const next = buildStateOfChargeSnapshot(reading, resolveEvSessionBoundary(
    {
      evcharger_charging_state: {
        value: snapshot.evChargingState,
        lastUpdated: previous?.sessionStartedAtMs ?? reading.observedAtMs,
      },
    },
    {},
    previous,
  ), flowCarChargeLimitPercent);
  const invalidatedAtMs = maxPositive([
    previous?.invalidatedAtMs,
    next.invalidatedAtMs,
  ].filter(isFinitePositiveNumber));
  const sessionStartedAtMs = resolveRealtimeSessionStartedAtMs(previous, next);
  const stored = withLevel({
    ...next,
    ...(sessionStartedAtMs ? { sessionStartedAtMs } : {}),
    ...(invalidatedAtMs ? { invalidatedAtMs } : {}),
  }, flowCarChargeLimitPercent);
  snapshot.stateOfCharge = stored;
  return { built: next, stored };
}
/* eslint-enable functional/immutable-data, no-param-reassign */

/** Writes the associated car's battery level onto the charger, on the realtime seam the probe reports it on. */
export function updateStateOfChargeFromCarObservation(
  snapshot: TransportDeviceSnapshot,
  percent: number,
  observedAtMs: number,
  carId: string,
  configuredChargeLimitPct: number | null,
): boolean {
  if (snapshot.deviceClass !== 'evcharger') return false;
  const normalized = normalizeStateOfChargePercent(percent);
  if (normalized === undefined) return false;

  const previous = snapshot.stateOfCharge;
  const { stored } = applyLiveStateOfChargeReading(snapshot, {
    percent: normalized,
    observedAtMs,
    capabilityId: EV_SOC_CAPABILITY_ID,
    source: { kind: 'car', carId, chargeLimitPercent: configuredChargeLimitPct },
  });
  return hasCarStateOfChargeChanged(previous, stored, carId);
}

/* eslint-disable functional/immutable-data, no-param-reassign --
   In-place update avoids another state or accumulator copy. */
export function updateStateOfChargeObservationFreshness(
  snapshot: TransportDeviceSnapshot,
  reportedAt: number,
): boolean {
  if (!snapshot.stateOfCharge) return false;
  const previous = snapshot.stateOfCharge;
  const observedAtMs = Math.max(previous.report.observedAtMs, reportedAt);
  snapshot.stateOfCharge = withLevel({
    ...previous,
    report: { ...previous.report, observedAtMs },
  }, snapshot.flowCarChargeLimitPercent);
  return true;
}
/* eslint-enable functional/immutable-data, no-param-reassign */

export function updateStateOfChargeFromRealtimeCapability(
  snapshot: TransportDeviceSnapshot,
  capabilityId: string,
  value: unknown,
  observedAtMs: number,
): boolean {
  if (!isStateOfChargeCapabilityId(capabilityId)) return false;
  if (snapshot.deviceClass !== 'evcharger') return false;
  // A charger-sourced realtime reading never displaces an adopted car value.
  // Parse suppresses the charger-device sources for an opted-in charger, but this
  // seam and the retained-observation replay run between refreshes — without
  // this the charger's value would win for a while, relabel the reading as the
  // charger device's, and then be dropped entirely by the next parse for not being
  // a car reading.
  if (snapshot.stateOfCharge?.source.kind === 'car') return false;
  const percent = normalizeStateOfChargePercent(value);
  if (percent === undefined) return false;

  const previous = snapshot.stateOfCharge;
  // Reached only past the car guard above, so this reading arrived on the charger device.
  const { built: next } = applyLiveStateOfChargeReading(snapshot, {
    percent, observedAtMs, capabilityId,
    source: previous?.source.kind === 'charger' ? previous.source : CHARGER_SOURCE,
  });
  return !previous
    || previous.report.percent !== next.report.percent
    || previous.report.observedAtMs !== next.report.observedAtMs
    || stateOfChargeLevelsDiffer(previous.level, next.level);
}

/* eslint-disable functional/immutable-data, no-param-reassign --
   In-place update avoids another state or accumulator copy. */
export function updateStateOfChargeSessionBoundary(
  snapshot: TransportDeviceSnapshot,
  evChargingState: EvChargingState,
  observedAtMs: number,
): boolean {
  if (isDisconnectedEvState(evChargingState)) delete snapshot.flowCarChargeLimitPercent;
  const previous = snapshot.stateOfCharge;
  if (!previous) return false;
  const sessionStartedAtMs = shouldStartNewSession(previous, evChargingState)
    ? observedAtMs
    : previous.sessionStartedAtMs;
  const invalidatedAtMs = isDisconnectedEvState(evChargingState)
    ? Math.max(previous.invalidatedAtMs ?? 0, observedAtMs)
    : previous.invalidatedAtMs;
  snapshot.stateOfCharge = withLevel({
    ...previous,
    ...(sessionStartedAtMs ? { sessionStartedAtMs } : {}),
    ...(invalidatedAtMs ? { invalidatedAtMs } : {}),
  }, snapshot.flowCarChargeLimitPercent);
  return stateOfChargeLevelsDiffer(previous.level, snapshot.stateOfCharge.level)
    || previous.sessionStartedAtMs !== snapshot.stateOfCharge.sessionStartedAtMs
    || previous.invalidatedAtMs !== snapshot.stateOfCharge.invalidatedAtMs;
}
/* eslint-enable functional/immutable-data, no-param-reassign */

export function isStateOfChargeCapabilityId(
  capabilityId: string,
): capabilityId is (typeof EV_SOC_NATIVE_CAPABILITY_IDS)[number] {
  return (EV_SOC_NATIVE_CAPABILITY_IDS as readonly string[]).includes(capabilityId);
}

export function normalizeStateOfChargePercent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 100) return undefined;
  return Math.round(value * 10) / 10;
}

function resolveRealtimeSessionStartedAtMs(
  previous: DeviceStateOfChargeSnapshot | undefined,
  next: DeviceStateOfChargeSnapshot,
): number | undefined {
  if (!next.sessionStartedAtMs) return previous?.sessionStartedAtMs;
  if (!previous?.sessionStartedAtMs) return next.sessionStartedAtMs;
  if (
    previous.invalidatedAtMs !== undefined
    && previous.invalidatedAtMs >= previous.sessionStartedAtMs
  ) {
    return next.sessionStartedAtMs;
  }
  return previous.sessionStartedAtMs;
}

// Whether a connected observation would mark a RECONNECT rather than a
// re-sighting of the session already running: there is a recorded disconnect
// that the current session anchor does not already account for.
//
// This is the single rule both session paths use — the stateful realtime
// boundary (`shouldStartNewSession`) and the stateless parse
// (`resolveEvSessionBoundary`) — so a full refresh can never re-anchor a
// session the realtime path deliberately left alone. Without a recorded
// disconnect there is no evidence the car changed, so there is no new session
// to anchor.
function hasPendingReconnect(session: RetainedStateOfChargeSession): boolean {
  const { sessionStartedAtMs, invalidatedAtMs } = session;
  if (invalidatedAtMs === undefined) return false;
  return sessionStartedAtMs === undefined || invalidatedAtMs >= sessionStartedAtMs;
}

function shouldStartNewSession(
  previous: DeviceStateOfChargeSnapshot,
  evChargingState: EvChargingState,
): boolean {
  return isEvPlugStateConnected(evChargingState) && hasPendingReconnect(previous);
}

function resolveStateOfChargeCandidate(
  capabilityObj: DeviceCapabilityMap,
  previousSource: DeviceStateOfChargeSnapshot['source'] | undefined,
): StateOfChargeCandidate | null {
  const heldLimit = previousSource?.kind === 'charger' ? previousSource.nativeChargeLimit : undefined;
  const limit = readConfiguredCarChargeLimit(capabilityObj[CAR_CHARGE_LIMIT_CAPABILITY_ID], Date.now());
  const nativeChargeLimit = limit && (!heldLimit || limit.observedAtMs > heldLimit.observedAtMs)
    ? limit : heldLimit;
  for (const capabilityId of EV_SOC_NATIVE_CAPABILITY_IDS) {
    const capability = capabilityObj[capabilityId];
    const percent = normalizeStateOfChargePercent(capability?.value);
    // The device-read contract guarantees the stamp; the guard is for the type.
    const observedAtMs = getCapabilityLastUpdatedMs(capabilityObj, capabilityId);
    if (percent === undefined || observedAtMs === undefined) continue;
    return {
      percent,
      observedAtMs,
      capabilityId,
      source: nativeChargeLimit ? { kind: 'charger', nativeChargeLimit } : CHARGER_SOURCE,
    };
  }
  return null;
}

function buildStateOfChargeSnapshot(
  reading: StateOfChargeCandidate,
  session: RetainedStateOfChargeSession,
  flowCarChargeLimitPercent?: number,
): DeviceStateOfChargeSnapshot {
  const { percent, observedAtMs, capabilityId, source } = reading;
  return withLevel({
    report: { percent, observedAtMs },
    capabilityId,
    source,
    ...(session.sessionStartedAtMs ? { sessionStartedAtMs: session.sessionStartedAtMs } : {}),
    ...(session.invalidatedAtMs ? { invalidatedAtMs: session.invalidatedAtMs } : {}),
  }, flowCarChargeLimitPercent);
}

/**
 * Whether PELS has a battery level for this charger, and nothing about how much
 * to trust one.
 *
 * **There is no ageing here, deliberately.** A level is reported on CHANGE and
 * can only change while a car is attached, so what decides whether PELS has one
 * is the SESSION, not the clock: a reading belongs to the session it was taken
 * in, and it stays true until that session ends. The clock-based gate this
 * replaced (`EV_SOC_STALE_MS`, 40 minutes of charge-in-motion) was wrong in both
 * directions — it marked a reading stale the instant a >40-minute pause ended,
 * because the age was total wall-clock; and once a reading HAD aged out during a
 * genuine charging interval, the next idle observation resurrected it to fresh.
 * Accepted cost: a charger that stops reporting mid-session leaves PELS holding
 * the level it last published. That is a device fault, and the old gate did not
 * detect it either — it produced a qualifier every consumer then had to
 * interpret, which is what this file no longer emits.
 */
function resolveStateOfChargeLevel(
  stateOfCharge: Omit<DeviceStateOfChargeSnapshot, 'level'>,
): DeviceStateOfChargeSnapshot['level'] {
  const {
    report: { percent, observedAtMs }, invalidatedAtMs, sessionStartedAtMs, source,
  } = stateOfCharge;
  // A disconnect is recorded and no reconnect has been observed since, so there
  // is no session for a level to belong to.
  if (hasPendingReconnect({ sessionStartedAtMs, invalidatedAtMs })) {
    return { kind: 'unavailable', reasonCode: 'not_connected' };
  }
  // Whose reading is it decides whether a plug event retires it.
  //
  // A CHARGER's reading is about "whatever car is plugged into me", so one taken
  // before this session describes a car that may since have left — possibly a
  // different car entirely. It does not survive the boundary.
  //
  // A CAR's reading is about that car, wherever it is. The car publishes its own
  // level independently of this charger and is re-read on every targeted
  // refresh, so "nothing new since the replug" means the level has not moved —
  // the same reasoning that makes a level immune to ageing WITHIN a session, and
  // what `resolveAssociatedCarSnapshot` already says about serving a pre-plug
  // reading. Retiring it here would blank the level of a car that just plugged
  // back in at the level it left at, for as long as that level stayed put.
  if (source.kind === 'car') {
    return {
      kind: 'known',
      percent,
      observedAtMs,
      carId: source.carId,
      ...(source.chargeLimitPercent === null ? {} : { carChargeLimitPercent: source.chargeLimitPercent }),
    };
  }
  // A car IS attached, but the reading predates it: it was taken before the
  // unplug, or before this session was anchored. Possibly a different car.
  if (
    (invalidatedAtMs !== undefined && invalidatedAtMs >= observedAtMs)
    || (sessionStartedAtMs !== undefined && sessionStartedAtMs > observedAtMs)
  ) {
    return { kind: 'unavailable', reasonCode: 'not_reported' };
  }
  return {
    kind: 'known', percent, observedAtMs, carId: null,
    ...(source.nativeChargeLimit && { carChargeLimitPercent: source.nativeChargeLimit.percent }),
  };
}

/** Resolve the level for the session and use the Flow limit as a fallback. */
function withLevel(
  stateOfCharge: Omit<DeviceStateOfChargeSnapshot, 'level'>,
  flowCarChargeLimitPercent?: number,
): DeviceStateOfChargeSnapshot {
  const level = resolveStateOfChargeLevel(stateOfCharge);
  if (level.kind === 'known' && stateOfCharge.source.kind === 'charger'
    && level.carChargeLimitPercent === undefined && flowCarChargeLimitPercent !== undefined) {
    return { ...stateOfCharge, level: { ...level, carChargeLimitPercent: flowCarChargeLimitPercent } };
  }
  return { ...stateOfCharge, level };
}

function resolveEvSessionBoundary(
  capabilityObj: DeviceCapabilityMap,
  reportedCapabilities: FlowReportedCapabilitiesForDevice,
  retainedSession: RetainedStateOfChargeSession | undefined,
): RetainedStateOfChargeSession {
  const chargingState = getStringCapabilityValue(capabilityObj.evcharger_charging_state?.value);
  const chargingStateObservedAt = getCapabilityLastUpdatedMs(capabilityObj, 'evcharger_charging_state');
  const flowConnected = getBooleanFlowEntry(reportedCapabilities['alarm_generic.car_connected']);

  const invalidatedAtCandidates = [
    isDisconnectedEvState(chargingState) ? chargingStateObservedAt : undefined,
    flowConnected?.value === false ? flowConnected.reportedAt : undefined,
    retainedSession?.invalidatedAtMs,
  ].filter(isFinitePositiveNumber);
  const invalidatedAtMs = maxPositive(invalidatedAtCandidates);

  // A connected observation anchors a session only when it marks a reconnect.
  // `evcharger_charging_state` re-stamps its `lastUpdated` on every connected
  // sub-state change — an Easee drops `plugged_in_charging` → `plugged_in` the
  // moment PELS pauses it — and anchoring the session on that pushed the start
  // past the last SoC report, marking a two-minute-old reading stale for good
  // (prod 2026-07-26). Absent a disconnect, the retained anchor stands.
  const reconnectPending = hasPendingReconnect({
    sessionStartedAtMs: retainedSession?.sessionStartedAtMs,
    invalidatedAtMs,
  });
  const reconnectAtMs = reconnectPending && invalidatedAtMs !== undefined
    ? resolveReconnectAtMs(chargingState, chargingStateObservedAt, flowConnected, invalidatedAtMs)
    : undefined;

  return {
    sessionStartedAtMs: reconnectAtMs ?? retainedSession?.sessionStartedAtMs,
    invalidatedAtMs,
  };
}

/**
 * When the car reconnected, given a disconnect is already pending.
 *
 * Anchored on the connected observation's own stamp, never the refresh time: a
 * full refresh can carry a cached connected state that predates a newer
 * realtime plug-out (`snapshotRefresh.ts` parses the pull before merging
 * retained fresher observations), and a fabricated `sessionStartedAtMs` in the
 * future cannot be undone by reapplying that plug-out. The device-read contract
 * guarantees a conforming read dates its plug state, so the timestamp-less
 * reconnect this once had to leave unanchored no longer reaches here.
 */
function resolveReconnectAtMs(
  chargingState: string | undefined,
  chargingStateObservedAt: number | undefined,
  flowConnected: { value: boolean; reportedAt: number } | undefined,
  invalidatedAtMs: number,
): number | undefined {
  const candidates = [
    isConnectedCapabilityValue(chargingState) ? chargingStateObservedAt : undefined,
    flowConnected?.value === true ? flowConnected.reportedAt : undefined,
  ].filter(isFinitePositiveNumber).filter((ms) => ms > invalidatedAtMs);
  return maxPositive(candidates);
}

function getBooleanFlowEntry(
  entry: FlowReportedCapabilityEntry | undefined,
): { value: boolean; reportedAt: number } | undefined {
  return typeof entry?.value === 'boolean' && isFinitePositiveNumber(entry.reportedAt)
    ? { value: entry.value, reportedAt: entry.reportedAt }
    : undefined;
}

function getStringCapabilityValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// Narrows a RAW capability value before asking the total predicate. Parse reads
// `evcharger_charging_state.value` straight off the payload, so this is the
// boundary where an unparsed string becomes a plug state; a value outside the
// union is not a connected car.
function isConnectedCapabilityValue(value: string | undefined): boolean {
  return isEvChargingState(value) && isEvPlugStateConnected(value);
}

// Stays local: it accepts vendor values outside the `EvChargingState` union,
// which a device may still report.
function isDisconnectedEvState(value: string | undefined): boolean {
  return value === 'plugged_out'
    || value === 'disconnected'
    || value === 'unplugged';
}

function getCapabilityLastUpdatedMs(
  capabilityObj: DeviceCapabilityMap,
  capabilityId: string,
): number | undefined {
  return toCapabilityTimestampMs(capabilityObj[capabilityId]?.lastUpdated);
}

function maxPositive(values: readonly number[]): number | undefined {
  let max = 0;
  for (const value of values) {
    max = Math.max(max, value);
  }
  return max > 0 ? max : undefined;
}

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
