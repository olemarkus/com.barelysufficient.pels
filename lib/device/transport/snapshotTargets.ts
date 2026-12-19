import type { TargetCapabilitySnapshot } from '../../../packages/contracts/src/types';

/**
 * The targets with one capability's value replaced. The Observer's record
 * shares a published snapshot's nested objects by reference
 * (`projectObservedState`), so a change replaces the array and the entry
 * instead of writing into them.
 */
export function withTargetValue(
    targets: readonly TargetCapabilitySnapshot[],
    capabilityId: string,
    value: number | undefined,
): TargetCapabilitySnapshot[] {
    return targets.map((target) => {
        if (target.id !== capabilityId) return target;
        if (value !== undefined) return { ...target, value };
        const { value: _withdrawn, ...withoutValue } = target;
        return withoutValue;
    });
}
