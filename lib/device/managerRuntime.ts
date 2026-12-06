import { sameBinarySwitchBinding } from './transport/binarySwitchBinding';
import { roundLogValue, shouldEmitOnChange } from '../logging/logDedupe';
import { isBinaryOnOrUnknown } from '../../packages/shared-domain/src/binaryControlState';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';
import type { HomeyDeviceLike } from '../utils/types';
import { getDebugEmitter } from '../logging/logger';
import {
  formatBinaryState,
  formatTargetValue,
} from './transport/managerRealtimeSupport';
import type { TransportObservationState } from './transport/transportObservationState';
import {
  applyExplicitBinaryObservation,
  preserveRejectedExplicitBinaryObservation,
  preserveStaleBundledEvState,
  resolveExplicitBinaryEvidence,
  type ExplicitControlObservation,
} from './transport/managerExplicitBinaryObservation';
import { preserveNewerReportedStepObservation } from './transport/reportedStepObservation';
import { preserveNewerAcknowledgedStep } from './acknowledgedStep';
import { mergeDeviceUpdateObservations } from './transport/observationMerge';
import { mergeTemperatureRejectionsIntoDeviceUpdate } from './transport/managerObservation';
import {
  MIN_PEAK_LEARNING_KW,
  learnedPeakForSource,
  nextLearnedPeak,
  isSupersededPeakReading,
  type PeakReadings,
  recordPeakReading,
  resolveLearnedPeakKw,
  resolvePeakLevelKw,
  type LearnedPeaksByDeviceId,
  type PeakReadingWindow,
} from './devicePowerPeak';
import type { ObservedCapabilityChange } from '../ports/observedStateEvents';
import { diffTemperatureTarget } from './transport/temperatureObservation';

const emitDeviceDebug = getDebugEmitter('devices', 'devices');

type RealtimeControlCapabilityId = NonNullable<TransportDeviceSnapshot['binaryCapabilityId']>;

type RealtimeReconcileResult = {
  observedControlStateChanged: boolean;
  changes: ObservedCapabilityChange[];
  observedCapabilityIds: string[];
  /**
   * Capabilities whose retained observation this reconcile already settled
   * (`mergeTemperatureRejectionsIntoDeviceUpdate`): recorded at Homey's own
   * timestamps, or left to newer evidence PELS held. The update's receipt-time
   * recorder leaves them alone: re-stamped at delivery, they would outrank a
   * refresh reading Homey dated after them.
   */
  sourceDatedCapabilityIds: readonly string[];
  currentSnapshot: TransportDeviceSnapshot | null;
};

/**
 * Record a measured reading against the device's learned peak.
 *
 * The sample-window, max and expiry policy lives in `devicePowerPeak.ts`; this owns
 * the mutation, the change log, and telling the wiring the record moved. `nowMs`
 * is when PELS took the reading — see that module for why the window must not be
 * anchored on the capability's `lastUpdated`. Every accepted reading comes
 * here, standby included: the policy needs it to tell the next reading apart.
 */
type PeakLearningState = {
  lastKnownPowerKw: LearnedPeaksByDeviceId;
  peakReadings: Map<string, PeakReadingWindow>;
};

/**
 * Drop a peak whose window has closed, with the readings that vouched for it.
 *
 * A steady device adds no readings, so the ones behind an expired peak can be
 * as old as the peak. Left in place they would name the same level again and
 * re-anchor it with no observation at that level. Answers whether one went.
 */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
const retireExpiredPeak = (
  state: PeakLearningState,
  deviceId: string,
  sourceDeviceId: string,
  nowMs: number,
): boolean => {
  const peak = state.lastKnownPowerKw[deviceId];
  if (!peak || resolveLearnedPeakKw(peak, nowMs) !== null) return false;
  // eslint-disable-next-line no-param-reassign
  delete state.lastKnownPowerKw[deviceId];
  if (learnedPeakForSource(peak, deviceId, sourceDeviceId)) state.peakReadings.set(deviceId, { sourceDeviceId });
  return true;
};

/** The device's readings with this one counted, or `null` for a reading older than its latest. */
function recordReading(reading: LastKnownPowerReading & { measuredKw: number }): PeakReadings | null {
  const { state } = reading;
  const previousReadings = state.peakReadings.get(reading.deviceId)?.readings;
  if (isSupersededPeakReading(previousReadings, reading.measuredKw, reading.observedAtMs)) return null;
  const readings = recordPeakReading(previousReadings, reading.measuredKw, reading.observedAtMs);
  if (readings !== previousReadings) {
    state.peakReadings.set(reading.deviceId, { sourceDeviceId: reading.sourceDeviceId, readings });
  }
  return readings;
}

/** A new binding starts a new window, even while that meter has no reading. */
const resetLearningForSource = (state: PeakLearningState, deviceId: string, sourceDeviceId: string): boolean => {
  const window = state.peakReadings.get(deviceId);
  const changed = window !== undefined && window.sourceDeviceId !== sourceDeviceId;
  const external = sourceDeviceId !== deviceId;
  if (changed || (!window && external)) state.peakReadings.set(deviceId, { sourceDeviceId });

  const learned = state.lastKnownPowerKw[deviceId];
  if (!learned || (!changed && learnedPeakForSource(learned, deviceId, sourceDeviceId))) return false;
  // eslint-disable-next-line no-param-reassign
  delete state.lastKnownPowerKw[deviceId];
  return true;
};

/* eslint-enable functional/immutable-data */

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export type LastKnownPowerReading = {
  state: PeakLearningState & {
    lastPeakPowerLogByDevice?: Map<string, { signature: string; emittedAt: number }>;
  };
  deviceId: string;
  sourceDeviceId: string;
  measuredKw: number | undefined;
  /** When the reading itself was observed; a reading older than the latest one is ignored. */
  observedAtMs?: number;
  deviceLabel: string;
  nowMs: number;
  /**
   * Fired when the record actually moved — a new entry, a higher one, or a
   * re-anchored window. Persistence hangs off this rather than the
   * snapshot-mutation seam, because that seam fires on a CHANGED calibration
   * input and a reading equal to the standing peak changes none while still
   * re-anchoring `observedAtMs`: the window a steady device is keeping alive
   * would otherwise expire in the store while memory said it was fresh.
   */
  onPeakChanged?: () => void;
};

export function updateLastKnownPower(params: LastKnownPowerReading): void {
  const {
    state,
    deviceId,
    sourceDeviceId,
    measuredKw,
    deviceLabel,
    nowMs,
    onPeakChanged,
  } = params;
  if (resetLearningForSource(state, deviceId, sourceDeviceId)
    || retireExpiredPeak(state, deviceId, sourceDeviceId, nowMs)) onPeakChanged?.();
  if (measuredKw === undefined) return;
  const previous = learnedPeakForSource(state.lastKnownPowerKw[deviceId], deviceId, sourceDeviceId);
  const readings = recordReading({ ...params, measuredKw });
  if (readings === null) return;
  // Gated at the credibility floor: a standby trickle can rarely displace an
  // established peak, but it could establish the first one, and a device whose
  // only draw so far is 3 W would carry a 3 W expectation into the restore axis.
  if (measuredKw < MIN_PEAK_LEARNING_KW) return;
  const levelKw = resolvePeakLevelKw(resolveLearnedPeakKw(previous, nowMs), readings.samplesKw, measuredKw);
  if (levelKw === null) return;
  const next = nextLearnedPeak(previous, levelKw, nowMs);
  if (!next) return;

  state.lastKnownPowerKw[deviceId] = { ...next, sourceDeviceId };
  // Announced before the log dedupe below, which returns early for a peak that
  // reads the same as last time — exactly the re-anchored window this exists for.
  onPeakChanged?.();
  const previousPeakKw = roundLogValue(previous?.kw ?? 0, 2);
  const peakKw = roundLogValue(next.kw, 2);
  const signature = JSON.stringify({ peakKw });
  if (!state.lastPeakPowerLogByDevice) return;
  if (!shouldEmitOnChange({
    state: state.lastPeakPowerLogByDevice,
    key: deviceId,
    signature,
    now: nowMs,
  })) {
    return;
  }
  emitDeviceDebug({
    event: 'power_estimate_peak_updated',
    deviceId,
    deviceName: deviceLabel,
    previousPeakKw,
    peakKw,
  });
}
/* eslint-enable functional/immutable-data */

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function reconcileRealtimeDeviceUpdate(params: {
  latestSnapshot: TransportDeviceSnapshot[];
  device: HomeyDeviceLike;
  parseDevice: (device: HomeyDeviceLike, nowTs: number) => TransportDeviceSnapshot | null;
  observationState: TransportObservationState;
}): RealtimeReconcileResult {
  const {
    latestSnapshot,
    device,
    parseDevice,
    observationState,
  } = params;
  const deviceId = device.id;
  if (!deviceId) return noSnapshotEntryResult();

  const parsed = parseDevice(device, Date.now());
  const snapshotIndex = latestSnapshot.findIndex((entry) => entry.id === deviceId);
  const previous = latestSnapshot[snapshotIndex] ?? null;
  if (!parsed) return dropSnapshotEntry(latestSnapshot, snapshotIndex);
  if (previous) {
    mergeDeviceUpdateObservations(observationState.getObservationState(), previous, parsed, device);
  }
  // A temperature rejection retained for this device holds the read to the
  // refresh merge's rule: a pair older than the rejection does not bring the
  // temperature facet back, and a device left with no other control facet
  // stays out of the snapshot.
  const temperatureMerge = mergeTemperatureRejectionsIntoDeviceUpdate(
    observationState.getObservationState(),
    parsed,
    device,
  );
  if (!temperatureMerge.admitted) return dropSnapshotEntry(latestSnapshot, snapshotIndex);

  const previousSwitchRead = previous && sameBinarySwitchBinding(previous, parsed) ? previous : null;
  const explicitBinaryValueAccepted = applyExplicitControlObservationFromUpdate(device, parsed, previousSwitchRead);
  const preservedBinaryControlObservation = explicitBinaryValueAccepted === null
    ? getPreservedBinaryControlObservation(previousSwitchRead, parsed)
    : undefined;
  if (preservedBinaryControlObservation) {
    applyBinaryControlObservation(parsed, previous, preservedBinaryControlObservation);
  }

  if (previous) {
    preserveNewerReportedStepObservation(previous, parsed, device);
    preserveNewerAcknowledgedStep(previous, parsed);
  }
  // The read boundary has already withheld rejected fields. A
  // usable temperature pair carries its accepted source dates into this merge.
  if (snapshotIndex >= 0) {
    latestSnapshot[snapshotIndex] = parsed;
  } else {
    latestSnapshot.push(parsed);
  }

  const changes = getControlRelevantRealtimeChanges(previous, parsed, {
    binaryValueExplicitlyObserved: explicitBinaryValueAccepted === true,
  });
  const observedCapabilityIds = getObservedCapabilityIds(previous, parsed, {
    binaryValueExplicitlyObserved: explicitBinaryValueAccepted === true,
  });
  return {
    observedControlStateChanged: changes.length > 0,
    changes,
    observedCapabilityIds,
    sourceDatedCapabilityIds: temperatureMerge.sourceDatedCapabilityIds,
    currentSnapshot: parsed,
  };
}

/** The read leaves the device without a snapshot entry: drop the one it had, if any. */
function dropSnapshotEntry(
  latestSnapshot: TransportDeviceSnapshot[],
  snapshotIndex: number,
): RealtimeReconcileResult {
  if (snapshotIndex >= 0) latestSnapshot.splice(snapshotIndex, 1);
  return noSnapshotEntryResult();
}

function noSnapshotEntryResult(): RealtimeReconcileResult {
  return {
    observedControlStateChanged: false,
    changes: [],
    observedCapabilityIds: [],
    sourceDatedCapabilityIds: [],
    currentSnapshot: null,
  };
}
/* eslint-enable functional/immutable-data */

function applyExplicitControlObservationFromUpdate(
  device: HomeyDeviceLike,
  parsed: TransportDeviceSnapshot,
  previous: TransportDeviceSnapshot | null,
): boolean | null {
  const observation = resolveExplicitControlObservation(device, parsed, previous);
  if (!observation) return null;
  preserveStaleBundledEvState(device, parsed, previous, observation);
  const evidence = resolveExplicitBinaryEvidence(device, previous, observation);
  if (evidence.accepted) {
    applyExplicitBinaryObservation(parsed, observation, evidence.observedAtMs);
    return true;
  }
  if (previous) preserveRejectedExplicitBinaryObservation(parsed, previous, observation);
  return false;
}

function resolveExplicitControlObservation(
  device: HomeyDeviceLike,
  parsed: TransportDeviceSnapshot,
  previous: TransportDeviceSnapshot | null,
): ExplicitControlObservation | null {
  const binaryCapabilityId = parsed.binaryCapabilityId;
  if (typeof binaryCapabilityId !== 'string') return null;
  const observation = getExplicitObservedBinaryObservation(
    device,
    binaryCapabilityId,
    parsed.binaryObservationCapabilityId ?? previous?.binaryObservationCapabilityId ?? binaryCapabilityId,
    previous?.evCharging,
  );
  if (!observation) return null;
  return { binaryCapabilityId, ...observation };
}

function getPreservedBinaryControlObservation(
  previous: TransportDeviceSnapshot | null,
  parsed: TransportDeviceSnapshot,
): TransportDeviceSnapshot['binaryControlObservation'] {
  if (!previous?.binaryControlObservation) return undefined;
  // A `device.update` carries the device's whole capability list (the
  // device-read contract), so an update with no binary capability says the
  // device no longer has one: nothing binary is carried over.
  if (previous.binaryControlObservation.capabilityId !== parsed.binaryCapabilityId) return undefined;
  const nextObservation = parsed.binaryControlObservation;
  if (
    !nextObservation
    || nextObservation.observedAtMs < previous.binaryControlObservation.observedAtMs
  ) {
    return { ...previous.binaryControlObservation };
  }
  return undefined;
}

/* eslint-disable functional/immutable-data, no-param-reassign --
   In-place update avoids another state or accumulator copy. */
function applyBinaryControlObservation(
  parsed: TransportDeviceSnapshot,
  previous: TransportDeviceSnapshot | null,
  observation: NonNullable<TransportDeviceSnapshot['binaryControlObservation']>,
): void {
  if (observation.capabilityId === 'evcharger_charging') {
    const rawPermissionObserved = observation.observedCapabilityIds.includes('evcharger_charging');
    if (rawPermissionObserved) {
      parsed.evCharging = observation.observedValue;
      parsed.evChargingObservedAtMs = observation.observedAtMs;
      parsed.binaryControl = { on: observation.observedValue };
    } else if (previous) {
      if (parsed.evCharging === undefined) {
        parsed.evCharging = previous.evCharging;
        parsed.evChargingObservedAtMs = previous.evChargingObservedAtMs;
      }
      if (parsed.evChargingState === undefined) {
        parsed.evChargingState = previous.evChargingState;
        parsed.evChargingStateObservedAtMs = previous.evChargingStateObservedAtMs;
      }
      if (previous.binaryControl) parsed.binaryControl = { ...previous.binaryControl };
    }
  } else {
    parsed.binaryControl = { on: observation.observedValue };
  }
  parsed.binaryControlObservation = {
    ...observation,
    observedCapabilityIds: [...observation.observedCapabilityIds],
  };
}
/* eslint-enable functional/immutable-data, no-param-reassign */

type ExplicitBinaryObservation = Pick<ExplicitControlObservation, 'value' | 'observedCapabilityId'>;

function getChangedEvBinaryObservation(
  device: HomeyDeviceLike,
  binaryCapabilityId: RealtimeControlCapabilityId,
  previousEvCharging: boolean | undefined,
): ExplicitBinaryObservation | undefined {
  if (binaryCapabilityId !== 'evcharger_charging') return undefined;
  const rawControlValue = device.capabilitiesObj.evcharger_charging?.value;
  if (typeof rawControlValue === 'boolean' && rawControlValue !== previousEvCharging) {
    return { value: rawControlValue, observedCapabilityId: 'evcharger_charging' };
  }
  return undefined;
}

function getExplicitObservedBinaryObservation(
  device: HomeyDeviceLike,
  binaryCapabilityId: RealtimeControlCapabilityId,
  binaryObservationCapabilityId: string,
  previousEvCharging: boolean | undefined,
): ExplicitBinaryObservation | undefined {
  const changedEvObservation = getChangedEvBinaryObservation(device, binaryCapabilityId, previousEvCharging);
  if (changedEvObservation) return changedEvObservation;
  const value = device.capabilitiesObj[binaryObservationCapabilityId]?.value;
  if (typeof value === 'boolean') {
    return { value, observedCapabilityId: binaryObservationCapabilityId };
  }
  // An EV commonly observes effective session state through
  // `evcharger_charging_state`, but its raw boolean control axis is still a
  // distinct explicit user/Flow action. When state itself did not change, retain
  // that raw observation so external-off provenance can see ON/OFF transitions.
  const rawControlValue = binaryCapabilityId === 'evcharger_charging'
    ? device.capabilitiesObj[binaryCapabilityId]?.value
    : undefined;
  return typeof rawControlValue === 'boolean'
    ? { value: rawControlValue, observedCapabilityId: 'evcharger_charging' }
    : undefined;
}

function resolveBinaryReconcileChange(
  previous: TransportDeviceSnapshot,
  next: TransportDeviceSnapshot,
): ObservedCapabilityChange {
  const rawEvAxisObserved = next.binaryCapabilityId === 'evcharger_charging'
    && next.binaryControlObservation?.observedCapabilityIds.includes('evcharger_charging') === true;
  const previousOn = rawEvAxisObserved
    ? (previous.evCharging ?? isBinaryOnOrUnknown(previous))
    : isBinaryOnOrUnknown(previous);
  const nextOn = rawEvAxisObserved
    ? (next.evCharging ?? isBinaryOnOrUnknown(next))
    : isBinaryOnOrUnknown(next);
  const observedCapabilityId = next.binaryControlObservation?.observedCapabilityIds[0];
  return {
    capabilityId: next.binaryCapabilityId ?? previous.binaryCapabilityId ?? 'onoff',
    ...(next.binaryCapabilityId === 'evcharger_charging' && observedCapabilityId
      ? { observedCapabilityId }
      : {}),
    previousValue: formatBinaryState(previousOn),
    nextValue: formatBinaryState(nextOn),
  };
}

/** The setpoint facet appearing or vanishing, reported as its own change. */
function resolveTemperaturePresenceChange(
  previous: TransportDeviceSnapshot,
  next: TransportDeviceSnapshot,
): ObservedCapabilityChange {
  return {
    capabilityId: 'target_temperature',
    previousValue: previous.temperature
      ? formatTargetValue(previous.temperature.target.value, previous.temperature.target.unit)
      : 'absent',
    nextValue: next.temperature
      ? formatTargetValue(next.temperature.target.value, next.temperature.target.unit)
      : 'absent',
  };
}

/**
 * A reversible unit switching between heating and cooling.
 *
 * Control-relevant in its own right: it changes which way a setpoint write moves
 * the device's demand. It is also the ONLY thing a mode-only `device.update`
 * carries — no measurement, no target, no availability — so without it nothing
 * dispatches, the observer keeps the old direction (the plan reads the
 * observer's record in preference to the snapshot, `readDeviceSurfaces`), and
 * every meter-triggered plan until the next full refresh shifts that device the
 * wrong way. A fact, like every other change here: it lets a suppressed rebuild
 * run, it never asks for one.
 *
 * Reported on the RAW mode rather than the resolved direction: the resolution
 * is the observer's, and two driver-specific modes that both resolve `'heating'`
 * are still a device saying something new. Returns the zero-or-one changes
 * rather than an optional change: "no change" is the empty list the caller
 * already accumulates, not an absent value it has to test for.
 */
function resolveThermostatModeChanges(
  previous: TransportDeviceSnapshot,
  next: TransportDeviceSnapshot,
): ObservedCapabilityChange[] {
  const previousValue = previous.thermostatMode;
  const nextValue = next.thermostatMode;
  if (previousValue === nextValue) return [];
  return [{
    capabilityId: 'thermostat_mode',
    previousValue: previousValue ?? 'absent',
    nextValue: nextValue ?? 'absent',
  }];
}

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
function getControlRelevantRealtimeChanges(
  previous: TransportDeviceSnapshot | null,
  next: TransportDeviceSnapshot,
  options: { binaryValueExplicitlyObserved: boolean },
): ObservedCapabilityChange[] {
  if (!previous) return [];

  const changes: ObservedCapabilityChange[] = [];
  if (options.binaryValueExplicitlyObserved && sameBinarySwitchBinding(previous, next)
      && (next.binarySwitchSelectionRevision === undefined || previous.binaryControlObservation !== undefined)) {
    const binaryChange = resolveBinaryReconcileChange(previous, next);
    if (binaryChange.previousValue !== binaryChange.nextValue) changes.push(binaryChange);
  }

  const temperaturePresenceChanged = (previous.temperature === undefined) !== (next.temperature === undefined);
  if (temperaturePresenceChanged) changes.push(resolveTemperaturePresenceChange(previous, next));
  if (previous.temperature && next.temperature && previous.temperature.target.value !== next.temperature.target.value) {
    changes.push(diffTemperatureTarget(previous.temperature.target.value, next.temperature.target));
  }

  changes.push(...resolveThermostatModeChanges(previous, next));

  const previousTargetsById = new Map(previous.targets.map((target) => [target.id, target]));
  for (const nextTarget of next.targets) {
    if (nextTarget.id === 'target_temperature') continue;
    const previousTarget = previousTargetsById.get(nextTarget.id);
    if (!previousTarget || previousTarget.value === nextTarget.value) continue;
    changes.push({
      capabilityId: nextTarget.id,
      previousValue: formatTargetValue(previousTarget.value, nextTarget.unit),
      nextValue: formatTargetValue(nextTarget.value, nextTarget.unit),
    });
  }

  return changes;
}
/* eslint-enable functional/immutable-data */

function getObservedCapabilityIds(
  previous: TransportDeviceSnapshot | null,
  next: TransportDeviceSnapshot,
  options: { binaryValueExplicitlyObserved: boolean },
): string[] {
  if (!previous) return [];

  const capabilityIds = new Set<string>();
  if (options.binaryValueExplicitlyObserved) {
    capabilityIds.add(next.binaryCapabilityId ?? previous.binaryCapabilityId ?? 'onoff');
  }
  if (previous.measuredPowerKw !== next.measuredPowerKw) {
    capabilityIds.add('measure_power');
  }
  if (previous.evChargingState !== next.evChargingState) {
    capabilityIds.add('evcharger_charging_state');
  }
  if ((previous.temperature === undefined) !== (next.temperature === undefined)) {
    capabilityIds.add('measure_temperature');
    capabilityIds.add('target_temperature');
  }
  if (hasTemperatureMeasurementChanged(previous, next)) {
    capabilityIds.add('measure_temperature');
  }
  if (hasStateOfChargeObservationChanged(previous, next)) {
    capabilityIds.add(next.stateOfCharge.capabilityId);
  }
  // `thermostat_mode` is deliberately absent. This list bumps per-capability
  // FRESHNESS — evidence that a control axis is alive — and a mode is not that:
  // a device can sit in `cool` for a season without saying anything. It still
  // reaches the observer, because a mode change is control-relevant on its own
  // (`resolveThermostatModeChanges`), which is what dispatches the record.



  const previousTargetsById = new Map(previous.targets.map((target) => [target.id, target]));
  for (const nextTarget of next.targets) {
    const previousTarget = previousTargetsById.get(nextTarget.id);
    if (!previousTarget || previousTarget.value === nextTarget.value) continue;
    capabilityIds.add(nextTarget.id);
  }

  return [...capabilityIds];
}

function hasTemperatureMeasurementChanged(
  previous: TransportDeviceSnapshot,
  next: TransportDeviceSnapshot,
): boolean {
  if (!previous.temperature || !next.temperature) return false;
  return previous.temperature.currentTemperature !== next.temperature.currentTemperature;
}

function hasStateOfChargeObservationChanged(
  previous: TransportDeviceSnapshot,
  next: TransportDeviceSnapshot,
): next is TransportDeviceSnapshot & { stateOfCharge: NonNullable<TransportDeviceSnapshot['stateOfCharge']> } {
  const previousSoc = previous.stateOfCharge;
  const nextSoc = next.stateOfCharge;
  if (!nextSoc) return false;
  return previousSoc?.capabilityId !== nextSoc.capabilityId
    || previousSoc?.report.percent !== nextSoc.report.percent
    || previousSoc?.report.observedAtMs !== nextSoc.report.observedAtMs;
}
