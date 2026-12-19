import type { TargetCapabilitySnapshot } from '../../../packages/contracts/src/types';

/**
 * The targets with one capability's value replaced. The Observer's record
 * shares a published snapshot's nested objects by reference
 * (`projectObservedState`), so a change replaces the array and the entry
 * instead of writing into them. Targets without that capability are returned
 * as they are.
 */
export function withTargetValue(
    targets: TargetCapabilitySnapshot[],
    capabilityId: string,
    value: number | undefined,
): TargetCapabilitySnapshot[] {
    if (!targets.some((target) => target.id === capabilityId)) return targets;
    return targets.map((target) => {
        if (target.id !== capabilityId) return target;
        if (value !== undefined) return { ...target, value };
        const { value: _withdrawn, ...withoutValue } = target;
        return withoutValue;
    });
}
