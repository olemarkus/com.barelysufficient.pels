/**
 * Pure projection from the full transport snapshot down to the descriptor
 * surface (`DeviceDescriptorRead`): identity and config, no observations. The
 * sibling of `projectObservedState` (`observedStateProjection.ts`), and stage 5
 * of the snapshot decomposition (`notes/state-management/snapshot-decomposition.md`)
 * is why it exists: the executor joins a descriptor with the observer's record
 * by spread, and a spread copies every key the object PHYSICALLY carries. A
 * descriptor that was merely the snapshot under a narrower type would hand the
 * executor the transport's live observed fields through the back door, so the
 * declared surface has to be the physical one.
 *
 * Copies exactly the keys of `DeviceDescriptorRead`, only when defined, and
 * nothing else. The key list is a `Record<keyof DeviceDescriptorRead, true>`
 * literal, so adding a field to `DeviceDescriptor` (or the stepped-descriptor
 * probe) without listing it here is a compile error, and so is listing a key the
 * type does not have.
 *
 * Nested descriptor values (`controlModel`, `capabilities`, the ladders) are
 * aliased, not copied: transport REPLACES them at parse and never mutates them
 * in place — the in-place mutators (`transport/observationApply.ts` and its
 * neighbours) all write observed fields, which this projection does not carry.
 */
import type { DeviceDescriptorRead } from '../../packages/contracts/src/types';

// A record keyed by EVERY descriptor key: TypeScript refuses the literal when a
// key of `DeviceDescriptorRead` is missing, and refuses an extra key it does not
// have, so this object is the complete key set and nothing else can be.
const DESCRIPTOR_KEY_RECORD: Record<keyof DeviceDescriptorRead, true> = {
    inverterControl: true,
    id: true,
    name: true,
    deviceClass: true,
    deviceType: true,
    zone: true,
    zoneId: true,
    controlModel: true,
    controlAdapter: true,
    binaryControllable: true,
    isEvCharger: true,
    isBatteryOrSolar: true,
    suggestedSteppedLoadProfile: true,
    pendingSteppedLoad: true,
    automaticPowerControl: true,
    nativeWriteCapabilities: true,
    flowConflict: true,
    flowBacked: true,
    capabilities: true,
    canSetControl: true,
    powerCapable: true,
    controllable: true,
    managed: true,
    budgetExempt: true,
    priority: true,
    expectedPowerKw: true,
    expectedPowerSource: true,
    steppedLoadProfile: true,
    targetPowerConfig: true,
};
const DESCRIPTOR_KEYS = Object.keys(DESCRIPTOR_KEY_RECORD) as (keyof DeviceDescriptorRead)[];

export function projectDeviceDescriptor(source: DeviceDescriptorRead): DeviceDescriptorRead {
    const descriptor: DeviceDescriptorRead = {
        id: source.id,
        name: source.name,
        deviceClass: source.deviceClass,
        deviceType: source.deviceType,
        isEvCharger: source.isEvCharger,
        isBatteryOrSolar: source.isBatteryOrSolar,
        binaryControllable: source.binaryControllable,
        capabilities: source.capabilities,
        powerCapable: source.powerCapable,
        controllable: source.controllable,
        managed: source.managed,
        budgetExempt: source.budgetExempt,
        expectedPowerKw: source.expectedPowerKw,
        expectedPowerSource: source.expectedPowerSource,
    };
    // Generic over the key so the assignment type-checks per key rather than
    // across the union of every descriptor value type.
    /* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
    const copyDefined = <K extends keyof DeviceDescriptorRead>(key: K): void => {
        const value = source[key];
        if (value !== undefined) descriptor[key] = value;
    };
    /* eslint-enable functional/immutable-data */
    for (const key of DESCRIPTOR_KEYS) copyDefined(key);
    return descriptor;
}
