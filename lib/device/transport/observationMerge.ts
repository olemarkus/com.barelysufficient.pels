import { sameBinarySwitchBinding } from './binarySwitchBinding';
import { preserveNewerMeteredPowerReading } from './meteredPowerObservation';
import { toCapabilityTimestampMs } from '../managerControl';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { getDebugEmitter } from '../../logging/logger';
import type { HomeyDeviceLike } from '../../utils/types';
import { getDeviceId } from './managerHelpers';
import { EV_SOC_NATIVE_CAPABILITY_IDS } from './stateOfCharge';
import {
    buildCapabilityObservationKey,
    type CapabilityObservation,
    type DeviceTransportObservationState,
} from './observationState';
import { incPerfCounter } from '../../utils/perfCounters';
import { applyCapabilityObservation, clearCapabilityObservationIfMatched } from './observationApply';
import { preserveNewerReportedStepObservation } from './reportedStepObservation';
import { preserveNewerAcknowledgedStep } from '../acknowledgedStep';
import { preserveNewerHomeBatteryReadings } from './homeBatteryObservation';
import { recordCapabilityObservation } from './observationRecord';
import { hasControlFacetBesideTemperature } from './temperatureObservation';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
const emitDeviceDebug = getDebugEmitter('devices', 'devices');

/** The whole-device read a retained observation is merged against. */
type MergedReadPath = 'snapshot_refresh' | 'device_update';

const TEMPERATURE_PAIR_CAPABILITY_IDS = ['measure_temperature', 'target_temperature'] as const;

/**
 * What a `device.update` read keeps once its temperature rejections are merged
 * in. `sourceDatedCapabilityIds` names the capabilities whose retained
 * observation the merge settled, at Homey's own timestamps or by leaving newer
 * evidence in place; the update's receipt-time recorder must leave them alone.
 */
export type DeviceUpdateTemperatureMerge =
    | { admitted: false }
    | {
        admitted: true;
        sourceDatedCapabilityIds: readonly (typeof TEMPERATURE_PAIR_CAPABILITY_IDS)[number][];
    };

export function forgetWithheldDeviceUpdateValues(
    state: DeviceTransportObservationState,
    device: HomeyDeviceLike,
): void {
    if (!device.withheldCapabilityIds) return;
    for (const capabilityId of device.withheldCapabilityIds) {
        const key = buildCapabilityObservationKey(device.id, capabilityId);
        const observation = state.capabilityObservations.get(key);
        if (observation?.source === 'device_update' && !isRejectedTemperatureObservation(capabilityId, observation)) {
            state.capabilityObservations.delete(key);
        }
    }
}

export function mergeFresherCapabilityObservations(params: {
    state: DeviceTransportObservationState;
    previousSnapshot: TransportDeviceSnapshot[];
    nextSnapshot: TransportDeviceSnapshot[];
    devices: HomeyDeviceLike[];
}): void {
    const {
        state,
        previousSnapshot,
        nextSnapshot,
        devices,
    } = params;
    const previousById = new Map(previousSnapshot.map((device) => [device.id, device]));
    const devicesById = new Map<string, HomeyDeviceLike>();
    for (const device of devices) {
        const deviceId = getDeviceId(device);
        if (!deviceId) continue;
        devicesById.set(deviceId, device);
        forgetWithheldDeviceUpdateValues(state, device);
    }

    // `lastFreshDataMs` on each snapshot is already set by `parseDevice` from the
    // highest Homey per-capability `lastUpdated` (see `resolveLastFreshDataMs` in
    // `lib/device/transport/managerParseFreshness.ts`). That is the device's actual
    // liveness signal — Homey only advances `lastUpdated` when a capability genuinely
    // reported. A successful refresh poll is *not* by itself evidence the device
    // is alive: Homey serves cached capability values even when the device has
    // been silent for hours. Silence is not a fault, though — drivers only
    // republish on value change — so nothing ages an observation out. Only
    // `available === false` says a device is actually gone.
    for (let index = nextSnapshot.length - 1; index >= 0; index -= 1) {
        const snapshot = nextSnapshot[index];
        // The loop walks the array's own live indices, so this cannot miss.
        if (snapshot === undefined) continue;
        const previous = previousById.get(snapshot.id);
        const sourceDevice = devicesById.get(snapshot.id);
        if (!sourceDevice) continue;
        const hadTemperature = snapshot.temperature !== undefined;
        if (previous) {
            mergeSnapshotObservationsForDevice(state, previous, snapshot, sourceDevice);
        } else {
            mergeTemperatureRejectionObservations(state, snapshot, sourceDevice, 'snapshot_refresh');
        }
        if (lostOnlyControlFacet(hadTemperature, snapshot)) {
            nextSnapshot.splice(index, 1);
        }
    }
}
/* eslint-enable functional/immutable-data */

/** Apply the same fresher-observation rule before comparing a pushed whole-device read. */
export function mergeDeviceUpdateObservations(
    state: DeviceTransportObservationState,
    previous: TransportDeviceSnapshot,
    snapshot: TransportDeviceSnapshot,
    sourceDevice: HomeyDeviceLike,
): void {
    mergeSnapshotObservationsForDevice(state, previous, snapshot, sourceDevice, 'device_update');
}

/**
 * Owner: the transport observation merge. Holds a whole-device `device.update`
 * read to the temperature rejections retained for its device, by the rule a
 * refresh holds its fetched read to: only a finite reading dated at or after a
 * rejection retires it, and an older one has the rejection reapplied, which
 * strips the read's temperature facet.
 *
 * The read contract withholds malformed fields (`deviceReadContract.ts`). A read
 * carrying a pair older than the rejection is a race: a delayed or reordered frame. Without this, such a frame
 * would re-admit a device the rejection evicted, on the very pair it
 * superseded, and the next refresh would evict it again.
 *
 * A read that retires a rejection brings the pair back with each member dated
 * by its own `lastUpdated`, and the pair is retained at those times, so a
 * refresh whose fetch was issued before the rejection cannot roll it back.
 *
 * `admitted` is false when the read lost its temperature facet and has no other
 * control facet: the device stays out, as a refresh would leave it.
 */
export function mergeTemperatureRejectionsIntoDeviceUpdate(
    state: DeviceTransportObservationState,
    snapshot: TransportDeviceSnapshot,
    sourceDevice: HomeyDeviceLike,
): DeviceUpdateTemperatureMerge {
    const hadTemperature = snapshot.temperature !== undefined;
    const retiredRejection = mergeTemperatureRejectionObservations(state, snapshot, sourceDevice, 'device_update');
    if (lostOnlyControlFacet(hadTemperature, snapshot)) return { admitted: false };
    const { temperature } = snapshot;
    // A second rejection the read did not retire stripped the facet again.
    if (!retiredRejection || temperature === undefined) return { admitted: true, sourceDatedCapabilityIds: [] };
    retainTemperaturePair(state, snapshot, temperature, sourceDevice);
    return { admitted: true, sourceDatedCapabilityIds: TEMPERATURE_PAIR_CAPABILITY_IDS };
}

/** The read lost its temperature facet to a rejection and has nothing else to plan the device by. */
function lostOnlyControlFacet(hadTemperature: boolean, snapshot: TransportDeviceSnapshot): boolean {
    return hadTemperature
        && snapshot.temperature === undefined
        && !hasControlFacetBesideTemperature(snapshot);
}

/** Merge each retained temperature rejection into the read; whether the read retired one. */
function mergeTemperatureRejectionObservations(
    state: DeviceTransportObservationState,
    snapshot: TransportDeviceSnapshot,
    sourceDevice: HomeyDeviceLike,
    readPath: MergedReadPath,
): boolean {
    let retired = false;
    for (const capabilityId of ['target_temperature', 'measure_temperature'] as const) {
        const observationKey = buildCapabilityObservationKey(snapshot.id, capabilityId);
        const observation = state.capabilityObservations.get(observationKey);
        if (!observation || isFiniteNumber(observation.value)) continue;
        mergeCapabilityObservation(state, snapshot, sourceDevice, capabilityId, readPath);
        // A rejection leaves the store only when a finite read at or after it retires it.
        retired ||= !state.capabilityObservations.has(observationKey);
    }
    return retired;
}

/**
 * Retain the pair a `device.update` re-admitted past a rejection, each member at
 * the time Homey dated it. A member never replaces evidence PELS holds from
 * later, such as a newer realtime reading or a local write the device has not
 * echoed yet (`lib/device/AGENTS.md`, source trust order).
 */
function retainTemperaturePair(
    state: DeviceTransportObservationState,
    snapshot: TransportDeviceSnapshot,
    temperature: NonNullable<TransportDeviceSnapshot['temperature']>,
    sourceDevice: HomeyDeviceLike,
): void {
    const readings = [
        ['measure_temperature', temperature.currentTemperature],
        ['target_temperature', temperature.target.value],
    ] as const;
    for (const [capabilityId, value] of readings) {
        const observedAt = getCapabilityLastUpdatedMs(sourceDevice, capabilityId);
        // The read contract dates both members of an admitted pair (`deviceReadContract.ts`).
        if (observedAt === undefined) continue;
        const retained = state.capabilityObservations.get(buildCapabilityObservationKey(snapshot.id, capabilityId));
        if (retained !== undefined && retained.observedAt > observedAt) continue;
        recordCapabilityObservation({
            state,
            latestSnapshot: [],
            deviceId: snapshot.id,
            capabilityId,
            value,
            source: 'device_update',
            observedAt,
            snapshot,
            countsTowardDeviceFreshness: true,
        });
    }
}

/* eslint-disable functional/immutable-data, no-param-reassign --
   In-place update avoids another state or accumulator copy. */
function mergeSnapshotObservationsForDevice(
    state: DeviceTransportObservationState,
    previous: TransportDeviceSnapshot,
    snapshot: TransportDeviceSnapshot,
    sourceDevice: HomeyDeviceLike,
    readPath: MergedReadPath = 'snapshot_refresh',
): void {
    const mergeReading = (capabilityId: string): void => {
        const observation = state.capabilityObservations.get(buildCapabilityObservationKey(snapshot.id, capabilityId));
        // Device updates retire temperature rejections in the dedicated merge
        // below, which retains the admitted pair at its source dates. Retiring
        // one here would lose that transition and re-stamp the pair at delivery.
        if (readPath === 'device_update' && observation
            && isRejectedTemperatureObservation(capabilityId, observation)) {
            return;
        }
        mergeCapabilityObservation(state, snapshot, sourceDevice, capabilityId, readPath);
    };
    snapshot.lastFreshDataMs = Math.max(
        snapshot.lastFreshDataMs ?? 0,
        previous.lastFreshDataMs ?? 0,
    ) || undefined;
    snapshot.lastUpdated = snapshot.lastFreshDataMs;
    preserveBinaryControlObservation({
        previous,
        snapshot,
    });
    preserveNewerReportedStepObservation(previous, snapshot, sourceDevice);
    preserveNewerAcknowledgedStep(previous, snapshot);
    preserveNewerMeteredPowerReading(previous, snapshot);
    preserveNewerHomeBatteryReadings(previous, snapshot);

    if (snapshot.binaryCapabilityId && sameBinarySwitchBinding(previous, snapshot)) {
        mergeReading(snapshot.binaryCapabilityId);
    }

    for (const target of snapshot.targets) {
        mergeReading(target.id);
    }

    for (const capabilityId of [
        'measure_temperature',
        'evcharger_charging_state',
    ]) {
        mergeReading(capabilityId);
    }
    mergeStateOfChargeObservationsForDevice(state, snapshot, sourceDevice);
    const maxRetainedMs = getMaxRetainedObservationTimeMs(state, snapshot);
    if (maxRetainedMs > 0) {
        snapshot.lastFreshDataMs = Math.max(snapshot.lastFreshDataMs ?? 0, maxRetainedMs) || undefined;
        snapshot.lastUpdated = snapshot.lastFreshDataMs;
    }
}
/* eslint-enable functional/immutable-data, no-param-reassign */

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
function preserveBinaryControlObservation(params: {
    previous: TransportDeviceSnapshot;
    snapshot: TransportDeviceSnapshot;
}): void {
    const {
        previous,
        snapshot,
    } = params;
    const previousObservation = previous.binaryControlObservation;
    const nextObservation = snapshot.binaryControlObservation;
    if (!previousObservation) return;
    // A full read carries the device's whole capability list, as a
    // `device.update` does (`getPreservedBinaryControlObservation`): a read
    // without the binary capability, a withheld `null` one included, carries
    // nothing binary over.
    if (previousObservation.capabilityId !== snapshot.binaryCapabilityId
        || !sameBinarySwitchBinding(previous, snapshot)) return;
    if (!nextObservation || nextObservation.observedAtMs < previousObservation.observedAtMs) {
        snapshot.binaryControlObservation = {
            ...previousObservation,
            observedCapabilityIds: [...previousObservation.observedCapabilityIds],
        };
    }
}
/* eslint-enable functional/immutable-data */
function mergeStateOfChargeObservationsForDevice(
    state: DeviceTransportObservationState,
    snapshot: TransportDeviceSnapshot,
    sourceDevice: HomeyDeviceLike,
): void {
    let newestCapabilityId: string | undefined;
    let newestObservedAt = 0;
    for (const capabilityId of EV_SOC_NATIVE_CAPABILITY_IDS) {
        const observation = state.capabilityObservations.get(
            buildCapabilityObservationKey(snapshot.id, capabilityId),
        );
        if (!observation || observation.observedAt <= newestObservedAt) continue;
        newestCapabilityId = capabilityId;
        newestObservedAt = observation.observedAt;
    }
    if (!newestCapabilityId) return;

    for (const capabilityId of EV_SOC_NATIVE_CAPABILITY_IDS) {
        if (capabilityId === newestCapabilityId) continue;
        const observation = state.capabilityObservations.get(
            buildCapabilityObservationKey(snapshot.id, capabilityId),
        );
        if (!observation || observation.observedAt > newestObservedAt) continue;
        state.capabilityObservations.delete(buildCapabilityObservationKey(snapshot.id, capabilityId));
    }

    mergeCapabilityObservation(state, snapshot, sourceDevice, newestCapabilityId, 'snapshot_refresh');
}

function getMaxRetainedObservationTimeMs(
    state: DeviceTransportObservationState,
    snapshot: TransportDeviceSnapshot,
): number {
    const capabilityIds = [
        'measure_temperature',
        'evcharger_charging_state',
        ...(snapshot.binaryCapabilityId ? [snapshot.binaryCapabilityId] : []),
        ...snapshot.targets.map((target) => target.id),
    ];
    let max = 0;
    for (const capabilityId of capabilityIds) {
        const observation = state.capabilityObservations.get(
            buildCapabilityObservationKey(snapshot.id, capabilityId),
        );
        if (observation?.countsTowardDeviceFreshness) {
            max = Math.max(max, observation.observedAt);
        }
    }
    return max;
}

function mergeCapabilityObservation(
    state: DeviceTransportObservationState,
    snapshot: TransportDeviceSnapshot,
    sourceDevice: HomeyDeviceLike,
    capabilityId: string,
    readPath: MergedReadPath,
): void {
    const observationKey = buildCapabilityObservationKey(snapshot.id, capabilityId);
    const observation = state.capabilityObservations.get(observationKey);
    if (!observation || sourceDevice.withheldCapabilityIds?.includes(capabilityId)) return;
    if (
        capabilityId === 'evcharger_charging_state'
        && observation.source === 'device_update'
        && !deviceSupportsCapability(sourceDevice, capabilityId)
    ) {
        return;
    }
    const fetchedLastUpdatedMs = getCapabilityLastUpdatedMs(sourceDevice, capabilityId);
    const fetchedIsFreshEnough = fetchedLastUpdatedMs !== undefined
        && fetchedLastUpdatedMs >= observation.observedAt;
    // For the binary control capability, log both sources' observations and the
    // value the observer consolidates them to whenever one source wins (the
    // two-source reconciliation we want visibility on); when both already agree
    // there is no reconciliation, so that case is counted instead. Both helpers
    // no-op for non-control capabilities.
    const fetchedValue = sourceDevice.capabilitiesObj[capabilityId]?.value;
    const emitConsolidation = (
        consolidatedValue: unknown,
        winner: ConsolidationWinner,
        reason: ConsolidationReason,
    ): void => {
        if (capabilityId !== snapshot.binaryCapabilityId) return;
        emitDeviceDebug({
            event: 'binary_observation_consolidated',
            deviceId: snapshot.id,
            deviceName: snapshot.name,
            capabilityId,
            pull: {
                value: fetchedValue ?? null,
                observedAtMs: fetchedLastUpdatedMs ?? null,
            },
            retained: {
                value: observation.value ?? null,
                observedAtMs: observation.observedAt,
                source: observation.source,
            },
            consolidated: { value: consolidatedValue ?? null, winner, reason },
        });
    };
    const recordUnchangedConsolidation = (): void => {
        if (capabilityId !== snapshot.binaryCapabilityId) return;
        if (fetchedValue !== observation.value) {
            emitConsolidation(observation.value, 'retained', 'retained_over_disagreeing_pull');
            return;
        }
        incPerfCounter('binary_observation_agreed_total');
    };
    if (fetchedIsFreshEnough) {
        emitConsolidation(fetchedValue, 'pull', 'pull_fresher_or_equal');
        acceptFreshCapabilityPull(state, snapshot, capabilityId, observation, fetchedValue);
        return;
    }
    if (!shouldPreserveRetainedObservation(capabilityId, observation, fetchedLastUpdatedMs)) {
        emitConsolidation(fetchedValue, 'pull', 'retained_not_preserved');
        return;
    }
    if (!applyCapabilityObservation(snapshot, capabilityId, observation)) {
        recordUnchangedConsolidation();
        return;
    }
    emitConsolidation(observation.value, 'retained', 'retained_fresher');
    emitDeviceDebug({
        event: readPath === 'device_update' ? 'device_update_preserved_newer' : 'snapshot_refresh_preserved_newer',
        deviceId: snapshot.id,
        deviceName: snapshot.name,
        source: observation.source,
        capabilityId,
        observedAtMs: observation.observedAt,
        fetchedLastUpdatedMs: fetchedLastUpdatedMs ?? null,
    });
}

function acceptFreshCapabilityPull(
    state: DeviceTransportObservationState,
    snapshot: TransportDeviceSnapshot,
    capabilityId: string,
    observation: CapabilityObservation,
    fetchedValue: unknown,
): void {
    if (isRejectedTemperatureObservation(capabilityId, observation) && isFiniteNumber(fetchedValue)) {
        state.capabilityObservations.delete(buildCapabilityObservationKey(snapshot.id, capabilityId));
        return;
    }
    clearCapabilityObservationIfMatched(state, snapshot, capabilityId);
}

function isRejectedTemperatureObservation(
    capabilityId: string,
    observation: CapabilityObservation,
): boolean {
    const isTemperatureCapability = capabilityId === 'measure_temperature'
        || capabilityId === 'target_temperature';
    return isTemperatureCapability && !isFiniteNumber(observation.value);
}

// A dated pull wins unless it is older than the retained observation. An
// undated pull cannot be ordered against it, so only a device update or a
// rejected temperature reading is kept over it.
function shouldPreserveRetainedObservation(
    capabilityId: string,
    observation: CapabilityObservation,
    fetchedLastUpdatedMs: number | undefined,
): boolean {
    if (fetchedLastUpdatedMs === undefined) {
        return observation.source === 'device_update'
            || isRejectedTemperatureObservation(capabilityId, observation);
    }
    return fetchedLastUpdatedMs < observation.observedAt;
}

// Only a source that actually won carries a decision. The case where both
// sources already hold the same value is counted, not logged.
type ConsolidationWinner = 'pull' | 'retained';

type ConsolidationReason =
    | 'retained_not_preserved'
    | 'retained_fresher'
    | 'pull_fresher_or_equal'
    | 'retained_over_disagreeing_pull';

function deviceSupportsCapability(device: HomeyDeviceLike, capabilityId: string): boolean {
    return device.capabilities.includes(capabilityId)
        || Boolean(device.capabilitiesObj[capabilityId]);
}

function getCapabilityLastUpdatedMs(
    device: HomeyDeviceLike,
    capabilityId: string,
): number | undefined {
    return toCapabilityTimestampMs(device.capabilitiesObj[capabilityId]?.lastUpdated);
}

/* eslint-disable functional/immutable-data -- Preserve the accepted reading on a fast read. */
/** Skipping the live report is not evidence that its accepted reading disappeared. */
export function retainUnreadHomeyEnergyPower(
    previous: readonly TransportDeviceSnapshot[],
    next: TransportDeviceSnapshot[],
    includeLivePower: boolean,
): void {
    if (includeLivePower) return;
    const previousById = new Map(previous.map((device) => [device.id, device]));
    for (const device of next) {
        const retained = previousById.get(device.id);
        // Only a device Homey Energy still describes keeps its unread figure: one
        // whose settings now describe no draw is not power-capable, and has none.
        if (device.externalPowerSocket?.id !== undefined || retained?.measuredPowerSource !== 'homey_energy'
            || device.powerCapable !== true
            || device.measuredPowerReading !== undefined || device.measuredPowerObservedAtMs !== undefined) continue;
        Object.assign(device, {
            measuredPowerReading: retained.measuredPowerReading,
            measuredPowerKw: retained.measuredPowerKw,
            measuredPowerObservedAtMs: retained.measuredPowerObservedAtMs,
            measuredPowerSource: retained.measuredPowerSource,
        });
    }
}

/* eslint-enable functional/immutable-data */
