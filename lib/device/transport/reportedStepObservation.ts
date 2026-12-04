import { isBuiltInSteppedLoadControlEnabled } from '../deviceActionProjection';
import { isEvTargetPowerConfig, resolveEvTargetPowerExactStep } from '../targetPowerReachability';
import { resolveTargetPowerObservationProfile } from '../targetPowerObservationProfile';
import { getDeviceAdapter } from '../deviceAdapterRegistry';
import { AVAILABLE_INSTALLATION_CURRENT_CAPABILITY_ID } from '../nativeSteppedLoadWiring';
import type { HomeyDeviceLike } from '../../utils/types';
import { WATT_CONTROL_CAPABILITIES } from '../targetPowerControlClaims';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { SteppedLoadProfile, TargetPowerSteppedLoadConfig } from '../../../packages/contracts/src/types';

/** Keep step evidence, including a dated invalidation, atomic across older reads. */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function preserveNewerReportedStepObservation(
    previous: TransportDeviceSnapshot,
    snapshot: TransportDeviceSnapshot,
    sourceDevice: HomeyDeviceLike,
): void {
    const next = snapshot;
    if (!canPreserveReportedStep(previous, next, sourceDevice)) return;
    if (!next.steppedLoadProfile) return;
    const previousObservedAtMs = previous.reportedStepObservedAtMs;
    const nextObservedAtMs = next.reportedStepObservedAtMs;
    if (
        previousObservedAtMs === undefined
        || (nextObservedAtMs !== undefined && nextObservedAtMs >= previousObservedAtMs)
    ) {
        return;
    }
    if (previous.reportedStepId && isEvTargetPowerConfig(next.targetPowerConfig)
        && previous.reportedStepPowerW !== undefined) {
        const ladder = resolveEvReportLadder(next.targetPowerConfig, previous, next.steppedLoadProfile);
        if (!ladder) return;
        next.steppedLoadProfile = ladder;
    }
    if (previous.reportedStepId
        && !next.steppedLoadProfile.steps.some((step) => step.id === previous.reportedStepId)) return;
    next.reportedStepId = previous.reportedStepId;
    if (previous.reportedStepPowerW === undefined) delete next.reportedStepPowerW;
    else next.reportedStepPowerW = previous.reportedStepPowerW;
    next.reportedStepObservedAtMs = previousObservedAtMs;
    const targetPower = next.targets.find((target) => target.id === 'target_power');
    if (targetPower && previous.reportedStepPowerW !== undefined) {
        targetPower.value = previous.reportedStepPowerW;
    }
}
/* eslint-enable functional/immutable-data */

function canPreserveReportedStep(
    previous: TransportDeviceSnapshot,
    next: TransportDeviceSnapshot,
    sourceDevice: HomeyDeviceLike,
): boolean {
    if (isBuiltInSteppedLoadControlEnabled(previous) !== isBuiltInSteppedLoadControlEnabled(next)) return false;
    const withheld = sourceDevice.withheldCapabilityIds;
    if (withheld === undefined || withheld.length === 0) return true;
    if (WATT_CONTROL_CAPABILITIES.some((id) => withheld.includes(id))) return false;
    return !next.isEvCharger || !hasWithheldChargerCurrent(sourceDevice, withheld);
}

function hasWithheldChargerCurrent(device: HomeyDeviceLike, withheld: readonly string[]): boolean {
    if (withheld.includes(AVAILABLE_INSTALLATION_CURRENT_CAPABILITY_ID)) return true;
    const adapter = getDeviceAdapter(device);
    return adapter.nativeCurrentControls.some(({ capabilityId }) => withheld.includes(capabilityId))
        || adapter.currentBindings(device).some(({ current }) => (
            current.kind === 'capability' && withheld.includes(current.capabilityId)
        ));
}

/**
 * The ladder an EV report is carried forward on, or `undefined` when the
 * current configuration no longer has the reported step.
 */
function resolveEvReportLadder(
    config: TargetPowerSteppedLoadConfig,
    previous: TransportDeviceSnapshot,
    ladder: SteppedLoadProfile,
): SteppedLoadProfile | undefined {
    const { reportedStepId, reportedStepPowerW } = previous;
    if (reportedStepId === undefined || reportedStepPowerW === undefined) return undefined;
    const exactStep = resolveEvTargetPowerExactStep(config, reportedStepPowerW);
    return exactStep?.id === reportedStepId
        ? resolveTargetPowerObservationProfile(config, ladder, exactStep)
        : undefined;
}
