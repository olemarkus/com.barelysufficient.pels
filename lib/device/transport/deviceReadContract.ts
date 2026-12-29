/**
 * Validate Homey fields independently, then let each feature's admission gate
 * consume the resolved values. Rejected binary readings supply no binary
 * facet, including after an earlier accepted read. Rejected readings stay
 * withheld until a valid report arrives.
 *
 * Native control metadata is independent of its rejected scalar reading. An
 * unreadable envelope ignores the whole read; otherwise normal admission may
 * omit a device only when none of its supported features remains usable.
 */
import { CAR_CHARGE_LIMIT_CAPABILITY_ID, isCarChargeLimitPercent } from '../carChargeLimit';
import {
    CAR_AT_HOME_CAPABILITY_ID, CAR_LATITUDE_CAPABILITY_ID, CAR_LONGITUDE_CAPABILITY_ID, isCarLatitude, isCarLongitude,
} from '../carPresence';
import { applyDeviceCompatibilityMetadata } from '../compatibility';
import { isReportedThermostatMode } from './thermostatModeRealtime';
import { normalizeStateOfChargePercent } from '../stateOfChargePercent';
import type { HomeyDeviceLike } from '../../utils/types';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { isEvCarDeviceClass } from '../evCarDeviceClass';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import type { DeviceReadRule } from '../deviceAdapter';
import { toCapabilityTimestampMs } from '../managerControl';
import { applyNativeEvWiringOverlay } from '../nativeEvWiring';
import { isEvChargingState } from '../../../packages/shared-domain/src/evPlugState';
import { isBatteryOrSolarClassKey, resolveDeviceClassKey } from './managerHelpers';

type ModelValueType = DeviceReadRule;
const NO_MODEL_CAPABILITIES: Readonly<Record<string, ModelValueType>> = {};

/**
 * Every Homey capability PELS reads as device state from a parsed device, with
 * the value type the model reads it as. The set a declared capability must
 * satisfy.
 */
const DEVICE_MODEL_CAPABILITY_TYPES: Readonly<Record<string, ModelValueType>> = {
    onoff: 'boolean',
    evcharger_charging: 'boolean',
    evcharger_charging_state: 'string',
    [CAR_CHARGE_LIMIT_CAPABILITY_ID]: isCarChargeLimitPercent,
    measure_temperature: 'number',
    target_temperature: 'number',
    measure_power: 'number',
    meter_power: 'number',
    measure_battery: (value) => normalizeStateOfChargePercent(value) !== undefined,
    measure_soc_usable: (value) => normalizeStateOfChargePercent(value) !== undefined,
    measure_soc_level: (value) => normalizeStateOfChargePercent(value) !== undefined,
    thermostat_mode: isReportedThermostatMode,
    target_power: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
    target_power_mode: (value) => value === 'homey' || value === 'device',
};

const MODEL_ENTRIES = Object.entries(DEVICE_MODEL_CAPABILITY_TYPES);

/**
 * The standard readings of a Homey car support the EV car-link probe
 * (`evCarLinkObservation.ts`). An integration adapter adds the rules for the
 * vehicle's other supported roles.
 */
const CAR_MODEL_CAPABILITY_TYPES: Readonly<Record<string, ModelValueType>> = {
    ev_charging_state: 'string',
    [CAR_CHARGE_LIMIT_CAPABILITY_ID]: isCarChargeLimitPercent,
    [CAR_AT_HOME_CAPABILITY_ID]: 'boolean',
    [CAR_LATITUDE_CAPABILITY_ID]: isCarLatitude,
    [CAR_LONGITUDE_CAPABILITY_ID]: isCarLongitude,
    measure_battery: (value) => normalizeStateOfChargePercent(value) !== undefined,
};

/**
 * PELS reads temperature only as the temperature facet, which needs the
 * measurement AND the target (`resolveTemperatureObservation`); a thermostat
 * mode matters only to such a device. A device declaring a lone internal
 * temperature — a charger, a plug, a cooktop — is never read for it, so a
 * never-reported one is outside the model.
 */
const TEMPERATURE_FACET_CAPABILITY_IDS: ReadonlySet<string> = new Set([
    'measure_temperature',
    'target_temperature',
    'thermostat_mode',
]);

const readsTemperatureFacet = (capabilities: readonly string[]): boolean => (
    capabilities.includes('measure_temperature') && capabilities.includes('target_temperature')
);

/**
 * State of charge is read from an EV charger (`stateOfCharge.ts`) and a home
 * battery (`managerEnergy.ts`) only; a battery-powered thermostat's
 * `measure_battery` is never read.
 */
const STATE_OF_CHARGE_CAPABILITY_IDS: ReadonlySet<string> = new Set([
    'measure_battery',
    'measure_soc_usable',
    'measure_soc_level',
]);
const STATE_OF_CHARGE_CLASS_KEYS: ReadonlySet<string> = new Set(['evcharger', 'battery']);

/**
 * A battery or panel is never a stepped load, so its `target_power` is not read
 * as one. A home battery's `target_power` is read only to classify how PELS
 * could drive it (`batteryControlWiring.ts`), and that reads the declared
 * options, not the value: a battery whose setpoint Homey never set is still
 * readable. A panel's production-cap reports are accepted separately by
 * `solarInverterObservation.ts`, retaining accepted reports on a missing read.
 *
 * Its claim capability is outside these field rules, though its
 * value and stamp ARE read: they are resolved at their own boundary
 * (`resolveParsedClaim`, `homeBatteryObservation.ts`), where a missing or
 * malformed claim keeps the last accepted one or reads as unreported. Failing
 * the whole read on it instead would hide the battery's power and state of
 * charge while leaving its claim exactly as it was.
 */
const STEPPED_ONLY_CAPABILITY_IDS: ReadonlySet<string> = new Set(['target_power', 'target_power_mode']);

/**
 * The capabilities PELS reads from this device, by its role. A device whose
 * class PELS does not admit (a camera, a light, a sensor) is never parsed, so
 * nothing about it is PELS's to check.
 */
function resolveModelCapabilityTypes(
    device: HomeyDeviceLike,
    capabilities: readonly string[],
): Readonly<Record<string, ModelValueType>> {
    if (isEvCarDeviceClass(device)) return CAR_MODEL_CAPABILITY_TYPES;
    const classKey = resolveDeviceClassKey(device);
    if (classKey === null) return NO_MODEL_CAPABILITIES;
    const withTemperatureFacet = readsTemperatureFacet(capabilities);
    const withStateOfCharge = STATE_OF_CHARGE_CLASS_KEYS.has(classKey);
    const withSteppedControl = !isBatteryOrSolarClassKey(classKey);
    const modelTypes = Object.fromEntries(MODEL_ENTRIES.filter(([capabilityId]) => (
        (withTemperatureFacet || !TEMPERATURE_FACET_CAPABILITY_IDS.has(capabilityId))
        && (withStateOfCharge || !STATE_OF_CHARGE_CAPABILITY_IDS.has(capabilityId))
        && (withSteppedControl || !STEPPED_ONLY_CAPABILITY_IDS.has(capabilityId))
        && (capabilityId !== 'target_power_mode' || capabilities.includes('target_power'))
    )));
    const selectedId = device.selectedBinarySwitch?.id;
    return selectedId ? { ...modelTypes, [selectedId]: 'boolean' } : modelTypes;
}

/**
 * What kind of value a rejected reading held, never the value itself. It tells
 * a reading the vendor does not have (`null`) from one of the wrong shape.
 */
export type RejectedValueKind = 'null' | 'absent' | 'boolean' | 'string' | 'number' | 'non_finite' | 'object';

const resolveRejectedValueKind = (value: unknown): RejectedValueKind => {
    if (value === null) return 'null';
    if (value === undefined) return 'absent';
    if (typeof value === 'number') return Number.isFinite(value) ? 'number' : 'non_finite';
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'string') return 'string';
    return 'object';
};

export type DeviceReadContractViolation =
    | { reason: 'missing_capability_entry'; capabilityId: string }
    | { reason: 'unexpected_value'; capabilityId: string; valueKind: RejectedValueKind }
    | { reason: 'missing_stamp'; capabilityId: string };

const hasModelType = (value: unknown, type: ModelValueType): boolean => {
    if (typeof type === 'function') return type(value);
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
    return typeof value === type;
};

// A model value beyond its primitive type: a plug state is a closed enum.
const PLUG_STATE_CAPABILITY_IDS = new Set(['evcharger_charging_state', 'ev_charging_state']);
const isModelValue = (capabilityId: string, value: unknown, type: ModelValueType): boolean => (
    PLUG_STATE_CAPABILITY_IDS.has(capabilityId) ? isEvChargingState(value) : hasModelType(value, type)
);

type CapabilityViolation = Extract<DeviceReadContractViolation, { capabilityId: string }>;

/**
 * The rule the read contract holds one capability of this device to: the
 * integration's own (`DeviceAdapter.readRules`) where it has one, else the
 * model's. Whole-device reads (`resolveRawReadTypes`) take the same precedence.
 */
function resolveCapabilityReadRules(
    device: HomeyDeviceLike,
    capabilityId: string,
): { rule: ModelValueType | undefined; modelRule: ModelValueType | undefined } {
    const modelRule = resolveModelCapabilityTypes(device, device.capabilities)[capabilityId];
    return { rule: getDeviceAdapter(device).readRules(device)[capabilityId] ?? modelRule, modelRule };
}

/**
 * Whether a live report holds a value the model reads for this capability but
 * the device's integration rejects, such as a setpoint the device cannot hold,
 * or is empty where the device's app clears it (`DeviceAdapter.clearedReadings`).
 * It is no reading: the live path withholds it, as a whole-device read
 * withholds the field, so the last accepted value stays until a valid report.
 * A value malformed for the model itself is not this case; the live path's own
 * arrival-time contract revokes the facet it fed.
 */
export function isWithheldCapabilityReport(device: HomeyDeviceLike, capabilityId: string, value: unknown): boolean {
    if (isEmptyValue(value) && getDeviceAdapter(device).clearedReadings.includes(capabilityId)) return true;
    const { rule, modelRule } = resolveCapabilityReadRules(device, capabilityId);
    return rule !== undefined && modelRule !== undefined
        && isModelValue(capabilityId, value, modelRule) && !isModelValue(capabilityId, value, rule);
}

/** Keep a typed realtime source report in the same accepted raw read used by refresh. */
export function withAcceptedCapabilityReport(
    device: HomeyDeviceLike,
    capabilityId: string,
    value: unknown,
    observedAtMs: number,
): HomeyDeviceLike {
    const type = resolveCapabilityReadRules(device, capabilityId).rule;
    const selected = device.selectedBinarySwitch;
    const metadata = device.capabilitiesObj[capabilityId];
    if (selected?.id === capabilityId && selected.declaredReadableSwitch && typeof value === 'boolean'
        && metadata?.setable !== false && metadata?.getable !== false) {
        return {
            ...device,
            withheldCapabilityIds: clearWithheldReport(device, capabilityId),
            capabilities: [...new Set([...device.capabilities, capabilityId])],
            capabilitiesObj: {
                ...device.capabilitiesObj,
                [capabilityId]: {
                    ...device.capabilitiesObj[capabilityId], value, setable: true, lastUpdated: observedAtMs,
                },
            },
        };
    }
    if (type === undefined || !isModelValue(capabilityId, value, type)) return device;
    return {
        ...device,
        withheldCapabilityIds: clearWithheldReport(device, capabilityId),
        capabilities: restoreReportedCapabilityDeclaration(device, capabilityId),
        capabilitiesObj: {
            ...device.capabilitiesObj,
            [capabilityId]: { ...device.capabilitiesObj[capabilityId], value, lastUpdated: observedAtMs },
        },
    };
}

function clearWithheldReport(device: HomeyDeviceLike, capabilityId: string): readonly string[] | undefined {
    const withheld = device.withheldCapabilityIds;
    return withheld?.includes(capabilityId) ? withheld.filter((id) => id !== capabilityId) : withheld;
}

const RESTORABLE_OBSERVATION_CAPABILITIES = new Set([
    'thermostat_mode', 'measure_power', 'meter_power', 'measure_battery', 'ev_charging_state',
]);

function restoreReportedCapabilityDeclaration(device: HomeyDeviceLike, capabilityId: string): string[] {
    return device.withheldCapabilityIds?.includes(capabilityId) && RESTORABLE_OBSERVATION_CAPABILITIES.has(capabilityId)
        ? [...device.capabilities, capabilityId] : device.capabilities;
}

/** The raw source fields this device's model and adapter actually read. */
function resolveRawReadTypes(device: HomeyDeviceLike): ReadonlyMap<string, ModelValueType> {
    const { capabilities, capabilitiesObj } = device;
    const integrationTypes = getDeviceAdapter(device).readRules(device);
    const model = resolveModelCapabilityTypes(device, capabilities);
    const rules = new Map<string, ModelValueType>();
    for (const id of capabilities) {
        const rule = integrationTypes[id] ?? model[id];
        if (rule !== undefined) rules.set(id, rule);
    }
    // Adapters also read fields present only in the map. Updating an existing rule keeps declaration order.
    for (const id of Object.keys(integrationTypes)) {
        const rule = integrationTypes[id];
        if (rule !== undefined && Object.hasOwn(capabilitiesObj, id)) rules.set(id, rule);
    }
    return rules;
}

export type DeviceCapabilityResolution = {
    device: HomeyDeviceLike;
    violations: readonly CapabilityViolation[];
    withheldCapabilityIds: readonly string[];
};

/** A rejected scalar observation does not erase a real supported write operation. */
function resolveReadDescriptorIds(device: HomeyDeviceLike): Set<string> {
    const values = Object.fromEntries(Object.entries(device.capabilitiesObj).flatMap(([id, entry]) => (
        entry === undefined ? [] : [[id, entry]]
    )));
    const overlay = applyNativeEvWiringOverlay(device, device.capabilities, values);
    const adapter = getDeviceAdapter(device);
    const descriptors = new Set([
        'measure_temperature', 'target_temperature', 'target_power', 'target_power_mode',
        ...adapter.nativeCurrentControls.map((control) => control.capabilityId),
        ...adapter.currentBindings(device).flatMap(({ current }) => current.kind === 'capability'
            ? [current.capabilityId] : []),
        ...(overlay.binaryWriteCapabilityId ? [overlay.binaryWriteCapabilityId] : []),
    ]);
    // A real write descriptor is not an observed binary facet.
    descriptors.delete('onoff');
    descriptors.delete('evcharger_charging');
    if (device.selectedBinarySwitch) descriptors.delete(device.selectedBinarySwitch.id);
    return descriptors;
}

/**
 * Reject fields independently. A
 * rejected control prerequisite cannot enable an alternative control path.
 */
export function withholdInvalidModelCapabilities(
    device: HomeyDeviceLike,
): DeviceCapabilityResolution {
    return resolveModelCapabilities(device, resolveRawReadTypes(device));
}

function resolveModelCapabilities(
    device: HomeyDeviceLike,
    readTypes: ReadonlyMap<string, ModelValueType>,
): DeviceCapabilityResolution {
    const violations: CapabilityViolation[] = [];
    for (const [id, type] of readTypes) {
        const violation = findEntryViolation(id, device.capabilitiesObj[id], type);
        // eslint-disable-next-line functional/immutable-data -- Collect failures locally without per-rule arrays.
        if (violation) violations.push(violation);
    }
    if (violations.length === 0) {
        return { device, violations, withheldCapabilityIds: [] };
    }
    const descriptorIds = resolveReadDescriptorIds(device);
    const withheld = new Set(violations.map(({ capabilityId }) => capabilityId));
    // A charger's onoff can disable the entire charger rather than pause it.
    if (withheld.has('evcharger_charging') && resolveDeviceClassKey(device) === 'evcharger') withheld.add('onoff');
    // A rejected native control READING does not erase its declared surface or
    // range. Those descriptors let the owner keep the ladder and wait for a
    // real step report, rather than fall back to a binary-only start.
    const descriptors = [...withheld].flatMap((id) => {
        const entry = device.capabilitiesObj[id];
        if (!descriptorIds.has(id) || !isUnknownRecord(entry)) return [];
        const { value: _value, lastUpdated: _lastUpdated, ...descriptor } = entry;
        return [[id, descriptor] as const];
    });
    const withheldCapabilityIds = [...withheld];
    return {
        device: {
            ...device,
            withheldCapabilityIds,
            capabilities: device.capabilities.filter((id) => !withheld.has(id) || descriptorIds.has(id)),
            capabilitiesObj: Object.fromEntries([
                ...Object.entries(device.capabilitiesObj)
                    .filter(([id]) => !withheld.has(id)),
                ...descriptors,
            ]),
        },
        violations,
        withheldCapabilityIds,
    };
}

/** How one model capability's entry breaks the contract, or `null` if it does not. */
function findEntryViolation(
    capabilityId: string,
    entry: unknown,
    type: ModelValueType,
): CapabilityViolation | null {
    if (!isUnknownRecord(entry)) return { reason: 'missing_capability_entry', capabilityId };
    if (!isModelValue(capabilityId, entry.value, type)) {
        return { reason: 'unexpected_value', capabilityId, valueKind: resolveRejectedValueKind(entry.value) };
    }
    if (toCapabilityTimestampMs(entry.lastUpdated) === undefined) return { reason: 'missing_stamp', capabilityId };
    return null;
}

export type DeviceReadSource = 'device_fetch' | 'device_update';

export type DeviceReadContractEmitter = {
    info: (payload: Record<string, unknown>) => void;
};

type CapabilityReadGap = {
    startedAt: number;
    startedFrom: DeviceReadSource;
    startedWith: 'withheld' | 'removed';
};

type DeviceReadLog = {
    signature: string | undefined;
    gaps: Map<string, CapabilityReadGap>;
};

// Only devices with outstanding gaps are kept, scoped to the owner shared by fetch and live updates.
const readLogsByOwner = new WeakMap<object, Map<string, DeviceReadLog>>();
const CONTROL_CAPABILITIES = ['onoff', 'evcharger_charging', 'target_temperature', 'target_power'];

function deviceReadLogs(owner: object): Map<string, DeviceReadLog> {
    const existing = readLogsByOwner.get(owner);
    if (existing) return existing;
    const logs = new Map<string, DeviceReadLog>();
    readLogsByOwner.set(owner, logs);
    return logs;
}

export function retainDeviceReadLogs(owner: object, devices: readonly HomeyDeviceLike[]): void {
    const logs = readLogsByOwner.get(owner);
    if (!logs?.size) return;
    const presentIds = new Set(devices.map(({ id }) => id));
    for (const id of logs.keys()) {
        if (!presentIds.has(id)) logs.delete(id);
    }
}

/**
 * Resolve one Homey device read into the views PELS reads from it
 * (`DeviceAdapter.projectRead`), each validated before producers, parsing or
 * tracking can consume any values.
 */
export function resolveDeviceViews(
    owner: object,
    device: HomeyDeviceLike,
    source: DeviceReadSource,
    emitter: DeviceReadContractEmitter,
    previousRead: (deviceId: string) => HomeyDeviceLike | undefined,
): HomeyDeviceLike[] {
    // The views carry the identity the parse reads (`applyDeviceCompatibilityMetadata`), so a
    // device standing in for another app's (a lab mock) is split and routed by that app's adapter.
    const identified = applyDeviceCompatibilityMetadata(device);
    return getDeviceAdapter(identified).projectRead(identified)
        .map((view) => resolveDeviceRead(owner, view, source, emitter, previousRead(view.id)));
}

const isEmptyValue = (value: unknown): boolean => value === null || value === undefined;

/**
 * A reading the device's app cleared keeps its last accepted value and date, so
 * the facet it feeds stays admitted. With no accepted value to keep, the empty
 * one is rejected like any other.
 */
function keepClearedReadings(device: HomeyDeviceLike, previousRead: HomeyDeviceLike | undefined): HomeyDeviceLike {
    if (!previousRead) return device;
    const kept = getDeviceAdapter(device).clearedReadings.flatMap((id) => {
        const reported = device.capabilitiesObj[id];
        const accepted = previousRead.capabilitiesObj[id];
        if (!device.capabilities.includes(id) || !isEmptyValue(reported?.value)) return [];
        if (!accepted || isEmptyValue(accepted.value)) return [];
        const { value, lastUpdated } = accepted;
        return [[id, { ...accepted, ...reported, value, lastUpdated }] as const];
    });
    return kept.length === 0 ? device : {
        ...device, capabilitiesObj: { ...device.capabilitiesObj, ...Object.fromEntries(kept) },
    };
}

/** Resolve a view's read before producers, parsing or tracking can consume any values. */
export function resolveDeviceRead(
    owner: object,
    read: HomeyDeviceLike,
    source: DeviceReadSource,
    emitter: DeviceReadContractEmitter,
    previousRead?: HomeyDeviceLike,
): HomeyDeviceLike {
    const device = keepClearedReadings(read, previousRead);
    const readTypes = resolveRawReadTypes(device);
    const resolution = resolveModelCapabilities(device, readTypes);
    const logs = deviceReadLogs(owner);
    const existing = logs.get(device.id);
    const removed = findRemovedControls(device, existing, previousRead);
    if (!existing && resolution.violations.length === 0 && removed.length === 0) return resolution.device;

    const log = existing ?? { signature: undefined, gaps: new Map<string, CapabilityReadGap>() };
    const { violations, withheldCapabilityIds } = resolution;
    const rejectedIds = new Set(violations.map(({ capabilityId }) => capabilityId));
    const now = performance.now();
    const { id: deviceId, name: deviceName } = device;

    for (const capabilityId of removed) {
        log.gaps.set(capabilityId, { startedAt: now, startedFrom: source, startedWith: 'removed' });
        emitter.info({ event: 'device_control_capability_removed', deviceId, deviceName, source, capabilityId });
    }
    for (const capabilityId of rejectedIds) {
        if (log.gaps.has(capabilityId)) continue;
        log.gaps.set(capabilityId, { startedAt: now, startedFrom: source, startedWith: 'withheld' });
    }
    for (const [capabilityId, gap] of takeRecoveredGaps(device, readTypes, rejectedIds, log.gaps)) {
        emitter.info({
            event: 'device_capability_read_recovered', deviceId, deviceName, source, capabilityId,
            startedFrom: gap.startedFrom, startedWith: gap.startedWith,
            observedGapMs: Math.round(now - gap.startedAt),
        });
    }

    const signature = violations.length > 0 ? JSON.stringify({
        violations, withheldCapabilityIds,
    }) : undefined;
    if (signature !== undefined && signature !== log.signature) {
        emitter.info({
            event: 'device_capabilities_withheld', deviceId, deviceName, source, capabilityIds: [...rejectedIds],
            violations, withheldCapabilityIds,
        });
    }
    if (log.gaps.size > 0) logs.set(device.id, { ...log, signature });
    else logs.delete(device.id);
    return resolution.device;
}

function* takeRecoveredGaps(
    device: HomeyDeviceLike,
    readTypes: ReadonlyMap<string, ModelValueType>,
    rejectedIds: ReadonlySet<string>,
    gaps: Map<string, CapabilityReadGap>,
): Iterable<[string, CapabilityReadGap]> {
    for (const [id, gap] of gaps) {
        if (rejectedIds.has(id)) continue;
        if (readTypes.has(id)) {
            gaps.delete(id);
            yield [id, gap];
        } else if (isCapabilityPresent(device, id)) {
            // The field is present but outside the model's current validation scope.
            gaps.delete(id);
        }
        // A removed field can still return. Keep timing until a valid read or inventory removal.
    }
}

function isCapabilityPresent(device: HomeyDeviceLike, capabilityId: string): boolean {
    return device.capabilities.includes(capabilityId) || Object.hasOwn(device.capabilitiesObj, capabilityId);
}

function findRemovedControls(
    device: HomeyDeviceLike,
    existing: DeviceReadLog | undefined,
    previousRead?: HomeyDeviceLike,
): string[] {
    if (!previousRead) return [];
    const candidates = CONTROL_CAPABILITIES.filter((id) => previousRead.capabilities.includes(id)
        && !existing?.gaps.has(id) && !isCapabilityPresent(device, id));
    if (candidates.length === 0) return [];
    const previousTypes = resolveRawReadTypes(previousRead);
    return candidates.filter((id) => {
        const type = previousTypes.get(id);
        return type !== undefined && findEntryViolation(id, previousRead.capabilitiesObj[id], type) === null;
    });
}
