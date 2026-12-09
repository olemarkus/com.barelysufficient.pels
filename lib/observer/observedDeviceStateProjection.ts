import { observeHeatingDemand, readHeatingDemandAt, type HeatingDemandEvidence } from './heatingDemandObservation';
import type { HeatingDemandObservation } from '../ports/heatingDemandObservation';
import type { RelayMeterObservation } from '../ports/nativeRelay';
import type { HomeBatteryDelivery } from '../ports/batteryControlOwner';
import { observeRelayMeter } from './relayMeterObservation';
import type {
  ObservedStateOfCharge,
  EvChargingState,
  EvObservedProbe,
  HomeBatteryControlCapability,
  HomeBatteryDescriptorProbe,
  HomeBatteryObservedProbe,
  ObservedDeviceState,
  ProjectedObservedDeviceState,
  StateOfChargeObservedProbe,
  TemperatureObservedProbe,
  ThermalDirection,
} from '../../packages/contracts/src/types';
import type {
    ObservedStateChangedEvent,
    ObservedStateRefreshEvent,
} from '../ports/observedStateEvents';
import { resolveThermalDirection } from './thermalDirection';
import { MIN_ACTIVE_MEASURED_POWER_KW } from './observedPower';
import { evSessionContradictsDraw } from './evChargingObservation';
import { hasLiveMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';

/**
 * Owner-blessed raw read of the observed EV plug-state, for PRODUCER wiring
 * only (the settings-UI read model materializes it as a flat DTO field via
 * `PlanServiceDeps.observed`). `evChargingState` is
 * omitted from `ObservedDeviceState` (EV-observed slice; see `EvObservedFields`
 * in `packages/contracts/src/types.ts`) so consumers cannot read it
 * un-narrowed; the projection's stored values physically carry it (copied by
 * transport's `projectObservedState`), and this helper accepts the
 * probe-widened shape — a plain `ObservedDeviceState` is assignable — to hand
 * the raw value to the one sanctioned seam. Everything else narrows through
 * `isEvObserved`.
 */
export type ObservedEvChargingStateRead =
    | { kind: 'observed'; value: EvChargingState }
    | { kind: 'absent' };

export function readObservedEvChargingState(
    state: (ObservedDeviceState & EvObservedProbe) | undefined,
): ObservedEvChargingStateRead {
    const evChargingState = state?.evChargingState;
    if (evChargingState === undefined) return { kind: 'absent' };
    return { kind: 'observed', value: evChargingState };
}

/**
 * Semantic result at the observer boundary, exactly like
 * `ObservedTemperatureRead` below. Absence is explicit so adjacent layers never
 * reinterpret a nullable reading as evidence or a default.
 *
 * `absent` means THE OBSERVER has no state-of-charge observation for this
 * device: no projection entry at all, or an entry carrying none. It is not a
 * statement about the device — a caller holding another source may still find
 * one, which is what the settings-UI projection's fallback does.
 *
 * Neither arm means "no level". That is `value.level.kind`, a statement the
 * transport resolved about a device that does report one.
 */
export type ObservedStateOfChargeRead =
    | { kind: 'observed'; value: ObservedStateOfCharge }
    | { kind: 'absent' };

/**
 * Owner projection of the observed state-of-charge cluster for producer wiring.
 * `stateOfCharge` is omitted from `ObservedDeviceState` (state-of-charge-observed
 * slice) and the projection's stored values physically carry it, so this seam
 * probe-widens to reach it — and resolves it, so that nothing downstream has to.
 *
 * Whether a level is usable is the `level` discriminant the transport already
 * resolved (`notes/ev-soc-layering.md`); this reads no freshness and applies no
 * gate of its own.
 */
export function readObservedStateOfCharge(
    state: (ObservedDeviceState & StateOfChargeObservedProbe) | undefined,
): ObservedStateOfChargeRead {
    const stateOfCharge = state?.stateOfCharge;
    if (!stateOfCharge) return { kind: 'absent' };
    return { kind: 'observed', value: { level: stateOfCharge.level } };
}

/**
 * Whether PELS could drive a home battery, as its card says it: the battery
 * control owner's answer (`readControlCapability`), which the settings UI and
 * the Flow cards read too.
 */
export type HomeBatteryCardControl = HomeBatteryControlCapability;

/**
 * A home battery as its overview card reads it: whether PELS could drive it
 * (`HomeBatteryCardControl`), and its own power and level, each explicit when
 * the battery has not reported one. `none`: the device is not a home battery.
 */
export type HomeBatteryCardRead =
    | { kind: 'none' }
    | {
        kind: 'battery';
        control: HomeBatteryCardControl;
        delivery: HomeBatteryDelivery;
        power: { kind: 'observed'; signedW: number } | { kind: 'absent' };
        level: { kind: 'observed'; percent: number } | { kind: 'absent' };
    };

/**
 * Owner read of a home battery's card facts for producer wiring: the
 * descriptor the transport resolved at parse (`homeBattery`), the signed
 * power and level the observer projection carries, and whether PELS can drive
 * it, as the battery control owner answers (`control`, its
 * `readControlCapability`; a home with no battery owner answers `not_battery`,
 * read as one PELS only observes), and whether it follows PELS's setpoints
 * (`delivery`, its `readDelivery`). Nothing here decides on any of them.
 */
export function readHomeBatteryCard(
    descriptor: HomeBatteryDescriptorProbe | undefined,
    state: (ObservedDeviceState & HomeBatteryObservedProbe) | undefined,
    control: HomeBatteryCardControl | 'not_battery',
    delivery: HomeBatteryDelivery,
): HomeBatteryCardRead {
    if (descriptor?.homeBattery?.controlSurface === undefined) return { kind: 'none' };
    const power = state?.batteryPower;
    const level = state?.batteryLevel;
    return {
        kind: 'battery',
        control: control === 'not_battery' ? 'observe_only' : control,
        delivery,
        power: power === undefined ? { kind: 'absent' } : { kind: 'observed', signedW: power.signedW },
        level: level === undefined ? { kind: 'absent' } : { kind: 'observed', percent: level.percent },
    };
}

/**
 * The observed temperature PAIR, as the observer hands it to producer wiring.
 * Named (not spelled inline at each consumer) so a rename cannot drift between
 * the projection, the plan-service dep, the read-model dep, and the idle
 * classifier's input — all four carry this same fact.
 *
 * Distinct from the plan/overview trio (`TemperatureKind` /
 * `PlannedTemperatureState`): that one adds the planner's `plannedTarget`,
 * which the observer has no opinion about.
 */
export type ObservedTemperatureState = {
    currentTarget: number;
    currentTemperature: number;
};

/**
 * Semantic result at the observer boundary. Absence is explicit so adjacent
 * layers never reinterpret a nullable reading as evidence or a default.
 */
export type ObservedTemperatureRead =
    | { kind: 'observed'; value: ObservedTemperatureState }
    | { kind: 'absent' };

/**
 * Owner projection of the observed temperature cluster for producer wiring.
 * The observer facet is atomic: `observed` always carries both numbers admitted
 * together by the transport boundary; `absent` carries no fabricated stand-in.
 */
export function readObservedTemperatureState(
    state: (ObservedDeviceState & TemperatureObservedProbe) | undefined,
): ObservedTemperatureRead {
    if (state === undefined) return { kind: 'absent' };
    const temperature = state.temperature;
    if (!temperature) return { kind: 'absent' };
    return {
        kind: 'observed',
        value: {
            currentTarget: temperature.target.value,
            currentTemperature: temperature.currentTemperature,
        },
    };
}

/**
 * The observer's reads as everything outside the projection's writer holds
 * them: the general observed read, the whole record for the consumers that
 * hold it, one named read per observed cluster, and the accepted-write counter.
 * `ObservedDeviceStateProjection` satisfies it; the app context carries it as
 * this port, so no consumer reaches the dispatcher-fed writes.
 */
export type ObservedDeviceReads = {
    getRelayShedObservation(deviceId: string): RelayMeterObservation | undefined;
    /**
     * The general observed read: the base state, and no observed cluster.
     *
     * Declared narrow on purpose. The projection physically stores every cluster
     * — state of charge, temperature, EV plug-state, measured power, reported step
     * — and while this handed out `ProjectedObservedDeviceState`, every consumer
     * wired to it could read any of them raw, bypassing the named reads that
     * RESOLVE them. `observed.stateOfCharge.report.percent` is now a compile error
     * here; a caller that wants a cluster asks for it by name and gets a semantic
     * result (`readObservedStateOfCharge`, `readObservedTemperatureState`).
     *
     * Because every cluster field is optional, the narrow type is still
     * structurally assignable to the wide one — so this does not break the one
     * consumer that legitimately needs the whole record, which asks for it below.
     */
    getObservedState(deviceId: string): ObservedDeviceState | undefined;
    /**
     * The whole observed record, for the consumers that HOLD it rather than ask a
     * question of it. They are worth naming:
     *
     * - the joins that compose it with device configuration or inventory metadata
     *   (planner input, device surfaces, the Flow-card device list);
     * - the settings-UI payload refresh, which overlays a fixed list of
     *   raw-observed fields onto the served device (`LIVE_OBSERVED_FIELDS`);
     * - the executor's drift check, which reads the reported step, measured power
     *   and EV state together to decide whether the device has moved off plan
     *   (`ObserverDeviceRead`, `lib/executor/executorDeviceRead.ts`), joined with
     *   the configuration's charger identity;
     * - idle completion evidence, which reads measured draw and temperature
     *   from one accepted record, including while a plan build is in flight;
     * - external-off hold detection, which reads the binary observation and the
     *   plug state beside the configuration's charger identity.
     *
     * Separate from `getObservedState` and named for what it is, so holding the
     * record stays a deliberate choice. Before this split the drift path took the
     * base-typed read and structurally widened it, which compiled and worked only
     * because the object underneath was physically wider than its type — so a
     * `getObservedState` that ever returned a genuinely narrowed copy would have
     * changed drift decisions with no type error anywhere.
     *
     * A new holder is the general exit re-opening. Anything wanting one cluster
     * wants a named read.
     */
    getObservedRecord(deviceId: string): ProjectedObservedDeviceState | undefined;
    /**
     * The named cluster reads. One accessor per observed fact, each returning what
     * the observer RESOLVED rather than the record it resolved from — so the
     * question "what is this device's charge" has exactly one answer and exactly
     * one way to ask it.
     *
     * They read the stored record directly rather than being handed a value from
     * `getObservedState`, which does not declare the clusters. Passing one across
     * would compile (every cluster field is optional, so the narrow type is
     * assignable to the wide one) and would work only because the object underneath
     * is physically wider than its type — which is the kind of accident that
     * survives until someone returns a genuinely narrowed copy.
     */
    getObservedStateOfCharge(deviceId: string): ObservedStateOfChargeRead;
    getObservedTemperature(deviceId: string): ObservedTemperatureRead;
    /** Last live device draw when its reading predates the observed on/off switch-off. */
    getPowerBeforeSwitchOffKw(deviceId: string): number | undefined;
    getObservedEvChargingState(deviceId: string): ObservedEvChargingStateRead;
    /** Which way this device's setpoint moves demand. */
    getThermalDirection(deviceId: string): ThermalDirection;
    /**
     * Whether this device's power reading is a live measurement of its draw, not
     * a rate derived from a cumulative meter. Read by the energy-task delivery
     * count, which books only live readings.
     */
    isLiveMeasuredDraw(deviceId: string): boolean;
    /** Start of uninterrupted, directly observed draw coverage for local task accounting. */
    getDeviceDrawCoveredSince(deviceId: string): number | undefined;
    getHeatingDemandObservation(deviceId: string, atMs: number): HeatingDemandObservation | undefined;
    /**
     * Whether this device started drawing after `sinceMs` and is still drawing:
     * its live reading went from idle to active in a reading measured and
     * received after `sinceMs`, and it has since reached at least `minKw` in a
     * reading received before `reachedBeforeMs`. A running device that only
     * draws more never started, so it has no answer here; a reading that falls
     * back to idle or stops being live withdraws the answer.
     */
    hasStartedDrawingSince(deviceId: string, sinceMs: number, reachedBeforeMs: number, minKw: number): boolean;
    /**
     * The live draw this device's reading held at `atMs`: the level of the last
     * live reading received by then. `null` when no live reading in the kept
     * history was received by then, or the reading stopped being live since.
     */
    getLiveDrawAt(deviceId: string, atMs: number): number | null;
    /**
     * Lowest retained live draw since `fromMs`, including the level in effect
     * at that time. Without a live level at the start there is no bound.
     */
    getLiveDrawFloorSince(deviceId: string, fromMs: number): number | null;
    /**
     * Whether this device reached at least `minKw` in a live reading measured and
     * received after `sinceMs` and received before `reachedBeforeMs`, and is still
     * drawing at least that. Unlike `hasStartedDrawingSince` it holds for a device
     * that was already running, so a caller judges a rise by passing a level above
     * the device's draw at `sinceMs`. A level reached before `sinceMs` never
     * counts, nor does a rise of less than the active threshold within one level.
     */
    hasDrawnAtLeastSince(deviceId: string, sinceMs: number, reachedBeforeMs: number, minKw: number): boolean;
    /** The accepted-write counter; see `ObservedDeviceStateProjection.getRevision`. */
    getRevision(): number;
};

/**
 * The observer's answers about when a device's draw arrived, which the
 * planner's restore pacing reads as evidence that an increase has landed.
 */
export type DrawEvidenceReads = Pick<
    ObservedDeviceReads, 'hasStartedDrawingSince' | 'getLiveDrawAt' | 'getLiveDrawFloorSince' | 'hasDrawnAtLeastSince'
>;

/**
 * The observer's per-device reads the plan service takes: the accepted record
 * for idle evidence, and the resolved facts the settings-UI overview shows
 * (plug state, battery level, temperature and thermal direction), none of
 * which the plan device carries.
 */
export type PlanServiceObservedReads = Pick<
    ObservedDeviceReads,
    | 'getObservedRecord'
    | 'getObservedEvChargingState'
    | 'getObservedStateOfCharge'
    | 'getObservedTemperature'
    | 'getPowerBeforeSwitchOffKw'
    | 'getThermalDirection'
    | 'getHeatingDemandObservation'
>;

type ProjectionCursor = {
    seq?: number;
    observedAtMs?: number;
};

type ProjectionEntry = ProjectionCursor & {
    value: ProjectedObservedDeviceState;
    drawLevels?: readonly DrawLevel[];
    switchedOffAtMs?: number;
    drawCoveredSinceMs?: number;
    heatingDemand?: HeatingDemandEvidence;
    relayMeter?: RelayMeterObservation;
};

/**
 * One level of a device's live draw: a reading at least the active threshold
 * away from the level before it, or on the other side of that threshold, so
 * ordinary fluctuation adds no level while a start, a stop or a step does.
 * Dated by the reading that reached it.
 */
type DrawLevel = {
    kw: number;
    measuredAtMs: number;
    receivedAtMs: number;
};

/**
 * How far back the levels reach, measured from the newest one. The newest older
 * level is kept beyond it, so the draw at any moment inside it stays answerable.
 */
const DRAW_LEVEL_HISTORY_MS = 15 * 60 * 1000;
/** A bound on the levels kept per device, whatever the reading cadence. */
const MAX_DRAW_LEVELS = 64;

/**
 * Freeze the decided value before it is stored so a reader cannot mutate the
 * projection's truth by reference. Getters hand back the stored object directly,
 * so the freeze must reach every reachable sub-object a consumer could mutate:
 * the record, its `targets` array + each target entry, and the nested observation
 * bags (`binaryControl`, `stateOfCharge` — including its own nested `level`,
 * `report` and `source` — `batteryPower`, `batteryClaim`, `batteryLevel`,
 * `binaryControlObservation` and its
 * `observedCapabilityIds` array). The state-of-charge bag needs the inner three
 * named explicitly: they are objects, so the outer freeze leaves them writable,
 * and `report.percent` / `source.carId` would still be assignable through a
 * getter's return value. `projectObservedState` already builds the value
 * fresh per event with spread-copied bags, so freezing them here is safe (it
 * aliases no producer state) and closes the last by-reference mutation vector —
 * e.g. `getObservedState(id).binaryControl.on = false`. Idempotent and cheap.
 */
function freezeObserved(value: ProjectedObservedDeviceState): ProjectedObservedDeviceState {
    for (const target of value.targets) Object.freeze(target);
    Object.freeze(value.targets);
    freezeNativeMeter(value.nativeRelayMeter);
    if (value.binaryControl) Object.freeze(value.binaryControl);
    if (value.temperature) {
        Object.freeze(value.temperature.target);
        Object.freeze(value.temperature);
    }
    if (value.stateOfCharge) {
        Object.freeze(value.stateOfCharge.level);
        Object.freeze(value.stateOfCharge.report);
        Object.freeze(value.stateOfCharge.source);
        Object.freeze(value.stateOfCharge);
    }
    if (value.inverterObservation) {
        Object.freeze(value.inverterObservation.production);
        Object.freeze(value.inverterObservation.limit);
        Object.freeze(value.inverterObservation.mode);
        Object.freeze(value.inverterObservation);
    }
    if (value.batteryPower) Object.freeze(value.batteryPower);
    if (value.batteryClaim) Object.freeze(value.batteryClaim);
    if (value.batteryLevel) Object.freeze(value.batteryLevel);
    if (value.binaryControlObservation) {
        Object.freeze(value.binaryControlObservation.observedCapabilityIds);
        Object.freeze(value.binaryControlObservation);
    }
    if (value.steppedLoadProfile) {
        for (const step of value.steppedLoadProfile.steps) Object.freeze(step);
        Object.freeze(value.steppedLoadProfile.steps);
        Object.freeze(value.steppedLoadProfile);
    }
    return Object.freeze(value);
}

/**
 * Observer-owned maintained projection of `ObservedDeviceState`, keyed by
 * deviceId, fed purely by the dispatcher PUSH from transport. Stage 4a of the
 * snapshot decomposition (`notes/state-management/snapshot-decomposition.md`).
 *
 * It only RECORDS the value transport's fresher-wins merge already decided —
 * it never re-merges. The producer attaches the decided value on every event;
 * this class applies it under a sequenced idempotent guard so out-of-order or
 * duplicate deltas can't roll the stored value backward.
 *
 * No `lib/device/` import: the projection consumes only contracts types and the
 * observer-local event types, keeping the `no-observer-to-peer` boundary intact.
 *
 * Lifecycle: co-created with the transport in `initDeviceManager` (once today —
 * there is no in-process restart path yet) so the projection's per-device seq
 * guard shares the transport's `observationSeq` epoch. Must not be stored
 * anywhere that would outlive a transport rebuild, or a fresh transport's early
 * deltas (lower seqs) would be dropped.
 */
export class ObservedDeviceStateProjection implements ObservedDeviceReads {
    private byId: Map<string, ProjectionEntry> = new Map();

    /** Removal ordering survives after the observed record and draw history are gone. */
    private removalCursors = new Map<string, Required<ProjectionCursor>>();

    private revision = 0;

    /**
     * Monotonic counter of ACCEPTED writes to this projection.
     *
     * It answers one question — "is the observed world still the one you read
     * earlier?" — for a caller that captured a value and then yielded. A dropped
     * duplicate or out-of-order delta does not advance it, because nothing the
     * caller could observe changed.
     *
     * Deliberately whole-projection rather than per device. The consumer is a
     * fail-closed guard (`hasExecutionWorkOutstanding`): a coarser counter can
     * only make it decline to act, never make it act on something stale, and
     * declining costs one cycle. A per-device counter would be more precise and
     * would have to be right about which devices matter — precision bought at
     * the cost of the safe failure direction.
     */
    getRevision(): number {
        return this.revision;
    }

    /**
     * Record a decided value or an explicit removal. A metadata-only delta
     * with neither is ignored.
     */
    applyDelta(event: ObservedStateChangedEvent): void {
        if (event.removed === true) {
            this.applyRemoval(event);
            return;
        }
        if (event.observed === undefined) return;
        this.apply(event.observed, event.observationSeq, event.observedAtMs);
    }

    private applyRemoval(event: Extract<ObservedStateChangedEvent, { removed: true }>): void {
        const previous = this.byId.get(event.deviceId) ?? this.removalCursors.get(event.deviceId);
        if (previous && this.shouldDrop(previous, event.observationSeq, event.observedAtMs)) return;
        this.byId.delete(event.deviceId);
        this.removalCursors.set(event.deviceId, {
            seq: event.observationSeq,
            observedAtMs: event.observedAtMs,
        });
        this.revision += 1;
    }

    /**
     * Record a refresh batch, then PRUNE devices absent from the batch (mirrors
     * transport's active-id pruning so a vanished device stops being served).
     *
     * The committed snapshot driving this batch is always complete truth for the
     * known device set: a FULL read knows every device, and a TARGETED
     * (update-only) refresh is overlaid with the per-device miss grace BEFORE it
     * is committed — a device that merely failed one by-id read is retained in
     * the batch (so it is not pruned here), and a device only drops out once it
     * has exceeded the grace (a genuine removal). So pruning to the batch is
     * always correct.
     */
    applyRefresh(event: ObservedStateRefreshEvent): void {
        const presentIds = new Set<string>();
        for (const entry of event.entries) {
            presentIds.add(entry.observed.id);
            this.apply(entry.observed, entry.observationSeq, entry.observedAtMs);
        }
        for (const deviceId of [...this.byId.keys()]) {
            if (!presentIds.has(deviceId)) this.byId.delete(deviceId);
        }
    }

    /**
     * The maintained observed truth for a device, or `undefined` when none has
     * been recorded. The value is frozen (see {@link apply}) so a consumer cannot
     * mutate the projection's stored state by reference.
     *
     * Declared narrow (see {@link ObservedDeviceReads.getObservedState}); the
     * record it hands back is the same one {@link getObservedRecord} returns.
     */
    getRelayShedObservation(deviceId: string): RelayMeterObservation | undefined {
        return this.byId.get(deviceId)?.relayMeter;
    }

    getObservedState(deviceId: string): ObservedDeviceState | undefined {
        return this.getObservedRecord(deviceId);
    }

    /** The whole stored record (see {@link ObservedDeviceReads.getObservedRecord}). */
    getObservedRecord(deviceId: string): ProjectedObservedDeviceState | undefined {
        return this.byId.get(deviceId)?.value;
    }

    getObservedStateOfCharge(deviceId: string): ObservedStateOfChargeRead {
        return readObservedStateOfCharge(this.getObservedRecord(deviceId));
    }

    getObservedTemperature(deviceId: string): ObservedTemperatureRead {
        return readObservedTemperatureState(this.getObservedRecord(deviceId));
    }

    getPowerBeforeSwitchOffKw(deviceId: string): number | undefined {
        const entry = this.byId.get(deviceId);
        if (entry?.switchedOffAtMs === undefined) return undefined;
        const power = readLivePower(entry.value);
        return power && power.measuredAtMs < entry.switchedOffAtMs ? power.kw : undefined;
    }

    getObservedEvChargingState(deviceId: string): ObservedEvChargingStateRead {
        return readObservedEvChargingState(this.getObservedRecord(deviceId));
    }

    /**
     * Which way this device's setpoint moves demand, always. The projection owns
     * the answer for a device it holds no record of, because it is the one that
     * knows there is none: nothing has reported a mode for it, and a device with
     * no mode is heating.
     */
    getThermalDirection(deviceId: string): ThermalDirection {
        const entry = this.byId.get(deviceId);
        return entry === undefined ? 'heating' : resolveThermalDirection(entry.value);
    }

    /**
     * Whether this device's power reading is a live measurement of its draw
     * (`hasLiveMeasuredPower`). False for a device with no record: nothing has
     * reported a reading for it.
     */
    isLiveMeasuredDraw(deviceId: string): boolean {
        const entry = this.byId.get(deviceId);
        return entry !== undefined && hasLiveMeasuredPower(entry.value);
    }

    getDeviceDrawCoveredSince(deviceId: string): number | undefined {
        return this.byId.get(deviceId)?.drawCoveredSinceMs;
    }

    getHeatingDemandObservation(deviceId: string, atMs: number): HeatingDemandObservation | undefined {
        return readHeatingDemandAt(this.byId.get(deviceId)?.heatingDemand, atMs);
    }

    hasStartedDrawingSince(deviceId: string, sinceMs: number, reachedBeforeMs: number, minKw: number): boolean {
        const run = resolveDrawingRun(this.byId.get(deviceId)?.drawLevels ?? []);
        return run !== null
            && run.start.measuredAtMs > sinceMs && run.start.receivedAtMs > sinceMs
            && run.peak.kw >= minKw && run.peak.receivedAtMs < reachedBeforeMs;
    }

    getLiveDrawAt(deviceId: string, atMs: number): number | null {
        const levels = this.byId.get(deviceId)?.drawLevels ?? [];
        let kw: number | null = null;
        for (const level of levels) {
            if (level.receivedAtMs > atMs) break;
            kw = level.kw;
        }
        return kw;
    }

    getLiveDrawFloorSince(deviceId: string, fromMs: number): number | null {
        const levels = this.byId.get(deviceId)?.drawLevels ?? [];
        let floorKw: number | null = null;
        for (const level of levels) {
            if (level.receivedAtMs <= fromMs) {
                floorKw = level.kw;
            } else if (floorKw !== null) {
                floorKw = Math.min(floorKw, level.kw);
            }
        }
        return floorKw;
    }

    hasDrawnAtLeastSince(deviceId: string, sinceMs: number, reachedBeforeMs: number, minKw: number): boolean {
        const levels = this.byId.get(deviceId)?.drawLevels;
        const latest = levels?.at(-1);
        if (!levels || latest === undefined || latest.kw < minKw) return false;
        return levels.some((level) => level.kw >= minKw
            && level.measuredAtMs > sinceMs && level.receivedAtMs > sinceMs
            && level.receivedAtMs < reachedBeforeMs);
    }

    /**
     * Narrow, like `getObservedState`, and with no wide sibling: it has no
     * production caller at all — only the projection's own specs. Closing it
     * before it acquires one costs nothing, and a caller enumerating devices has
     * no more business reading a raw cluster than one asking about a single
     * device.
     */
    getAllObservedStates(): ObservedDeviceState[] {
        return Array.from(this.byId.values(), (entry) => entry.value);
    }

    /**
     * Idempotent, ordered apply.
     *
     * Primary key is `observationSeq` — monotonic per device, stamped by
     * transport's `nextObservationCursor`. When both the stored and incoming
     * seqs are numbers and `incoming <= stored`, drop (dedup + out-of-order
     * rejection). The `observedAtMs` comparison is a defensive fallback used
     * only when a seq is absent on either side; it is NOT relied on for
     * ordering, so a DST/clock step (where wall-clock can move backward) cannot
     * corrupt the projection as long as seqs are present — which they always are
     * on the production push path.
     */
    private apply(
        value: ProjectedObservedDeviceState,
        seq: number | undefined,
        observedAtMs: number | undefined,
    ): void {
        const prev = this.byId.get(value.id);
        const previousCursor = prev ?? this.removalCursors.get(value.id);
        if (previousCursor && this.shouldDrop(previousCursor, seq, observedAtMs)) return;
        this.removalCursors.delete(value.id);
        const switchedOffAtMs = readSwitchOffAtMs(prev, value);
        const drawCoveredSinceMs = resolveDrawCoverage(prev, value, switchedOffAtMs, observedAtMs);
        this.byId.set(value.id, {
            value: freezeObserved(value), seq, observedAtMs,
            relayMeter: observeRelayMeter(value, observedAtMs, prev?.relayMeter),
            drawLevels: trackDrawLevels(prev, value, observedAtMs),
            switchedOffAtMs,
            drawCoveredSinceMs,
            heatingDemand: observeHeatingDemand(value, observedAtMs, drawCoveredSinceMs, prev?.heatingDemand),
        });
        this.revision += 1;
    }

    private shouldDrop(prev: ProjectionCursor, seq: number | undefined, observedAtMs: number | undefined): boolean {
        if (typeof prev.seq === 'number' && typeof seq === 'number') {
            // Primary ordering: drop dupes and out-of-order seqs.
            return seq <= prev.seq;
        }
        // Fallback only when a seq is missing on either side.
        if (typeof prev.observedAtMs === 'number' && typeof observedAtMs === 'number') {
            return observedAtMs < prev.observedAtMs;
        }
        // Equal/absent timestamps → accept (last-writer-wins).
        return false;
    }
}

function resolveDrawCoverage(
    previous: ProjectionEntry | undefined, value: ProjectedObservedDeviceState,
    switchedOffAtMs: number | undefined, receivedAtMs: number | undefined,
): number | undefined {
    const reading = readLivePower(value);
    if (!reading) return undefined;
    if (reading.kw > 0 && ((switchedOffAtMs !== undefined && switchedOffAtMs > reading.measuredAtMs)
        || evSessionContradictsDraw(value, reading.measuredAtMs))) return undefined;
    return previous?.drawCoveredSinceMs ?? receivedAtMs;
}

function readSwitchOffAtMs(
    previous: ProjectionEntry | undefined,
    value: ProjectedObservedDeviceState,
): number | undefined {
    const binary = value.binaryControlObservation;
    if (value.available === false || value.binaryControl?.on !== false
        || binary?.capabilityId !== 'onoff' || binary.observedValue !== false) return undefined;
    // Full reads give the capability's own change timestamp. Repeated off
    // events can re-date that same value without another switch-off.
    return previous?.switchedOffAtMs ?? binary.observedAtMs;
}

/**
 * The levels continue through unrelated updates, repeats, readings measured
 * before the last one, and readings within the active threshold of the last
 * level on the same side of it, none of which re-date anything. A reading that
 * is not live clears them, so a level never spans a gap the device did not report.
 */
function trackDrawLevels(
    previous: ProjectionEntry | undefined,
    value: ProjectedObservedDeviceState,
    receivedAtMs: number | undefined,
): readonly DrawLevel[] | undefined {
    const reading = readLivePower(value);
    if (reading === null) return undefined;
    const levels = previous?.drawLevels ?? [];
    const before = previous ? readLivePower(previous.value) : null;
    if (receivedAtMs === undefined || (before !== null && reading.measuredAtMs <= before.measuredAtMs)) {
        return previous?.drawLevels;
    }
    const last = levels.at(-1);
    if (last !== undefined && !isNewLevel(last.kw, reading.kw)) return levels;
    const next = [...levels, { kw: reading.kw, measuredAtMs: reading.measuredAtMs, receivedAtMs }];
    const cutoffMs = receivedAtMs - DRAW_LEVEL_HISTORY_MS;
    const firstInside = next.findIndex((level) => level.receivedAtMs >= cutoffMs);
    return next.slice(Math.max(0, firstInside - 1, next.length - MAX_DRAW_LEVELS));
}

const isActive = (kw: number): boolean => kw >= MIN_ACTIVE_MEASURED_POWER_KW;

const isNewLevel = (lastKw: number, kw: number): boolean => (
    Math.abs(kw - lastKw) >= MIN_ACTIVE_MEASURED_POWER_KW || isActive(kw) !== isActive(lastKw)
);

/**
 * The stretch of draw the device is in now, if it started from idle within the
 * kept levels: the level that left idle, and the highest one since, re-dated only
 * by a rise of at least the active threshold, so a climb moves its date and
 * fluctuation does not. `null` while idle, or when the levels hold no idle level
 * before the current draw (a first reading, or a device already running when the
 * levels began).
 */
function resolveDrawingRun(levels: readonly DrawLevel[]): { start: DrawLevel; peak: DrawLevel } | null {
    let lastIdle = -1;
    for (let index = levels.length - 1; index >= 0; index -= 1) {
        const level = levels[index];
        if (level !== undefined && !isActive(level.kw)) { lastIdle = index; break; }
    }
    const start = levels[lastIdle + 1];
    if (lastIdle < 0 || start === undefined) return null;
    let peak = start;
    for (const level of levels.slice(lastIdle + 2)) {
        if (level.kw >= peak.kw + MIN_ACTIVE_MEASURED_POWER_KW) peak = level;
    }
    return { start, peak };
}

function readLivePower(value: ProjectedObservedDeviceState): { kw: number; measuredAtMs: number } | null {
    if (value.available === false || !hasLiveMeasuredPower(value)
        || value.measuredPowerKw === undefined || value.measuredPowerObservedAtMs === undefined) return null;
    return { kw: value.measuredPowerKw, measuredAtMs: value.measuredPowerObservedAtMs };
}

function freezeNativeMeter(meter: ProjectedObservedDeviceState['nativeRelayMeter']): void {
    if (!meter) return;
    Object.freeze(meter.watts);
    Object.freeze(meter.energy);
    Object.freeze(meter);
}
