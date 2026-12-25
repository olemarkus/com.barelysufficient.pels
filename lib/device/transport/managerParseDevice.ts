import { withExternalPowerCapability } from './externalDevicePower';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { HomeyDeviceLike } from '../../utils/types';
import type {
    DeviceTransportParseDeps,
    ParseDevicePurpose,
    RetainedMeasurement,
} from './managerParseTypes';
import {
    hasPotentialHomeyEnergyEstimate,
    type LiveDevicePowerWatts,
} from '../managerEnergy';
import { resolveParseDeviceIdentity } from './managerParseIdentity';
import { isHomeBatteryDevice } from '../managerEnergy';
export { applyDeviceDriverOverride } from './managerParseIdentity';
import {
    resolveManagedFilterDecision,
    shouldDropEarly,
} from './managerManagedFilter';
import {
    assembleDeviceSnapshot,
    resolveDeviceCapabilityProfile,
} from './managerParseDeviceFields';

export function parseDevice(
    device: HomeyDeviceLike,
    now: number,
    livePowerWByDeviceId: LiveDevicePowerWatts,
    previousSnapshot: TransportDeviceSnapshot | undefined,
    deps: DeviceTransportParseDeps,
    purpose: ParseDevicePurpose,
): TransportDeviceSnapshot | null {
    const identity = resolveParseDeviceIdentity({ device: withExternalPowerCapability(device, deps.externalPower) });
    if (!identity) return null;
    const managedDecision = resolveManagedFilterDecision(deps.management, identity.deviceId);
    if (shouldDropEarly(purpose, managedDecision, isHomeBatteryDevice(device))) return null;
    const profile = resolveDeviceCapabilityProfile(identity, deps);
    if (!profile) return null;
    return assembleDeviceSnapshot({
        identity,
        deps,
        overlay: profile.overlay,
        capsStatus: profile.capsStatus,
        now,
        livePowerWByDeviceId,
        previousSnapshot,
        purpose,
        managedDecision,
    });
}

/**
 * Does this read contain evidence that the device can expose power? Evidence may
 * be structural (capability or Homey Energy metadata), live (a Homey Energy
 * report), or retained from an earlier reading. Because live evidence can be
 * missing on a fast boot refresh, `false` is not durable proof of unsupported
 * hardware and must not overwrite saved owner choices. Power limiting asks the
 * separate, stricter question: is a trusted per-device reading available now?
 *
 * Homey Energy metadata and the owner's Energy settings ("Energy used when
 * on") are support signals, not readings. Power limiting and command authority
 * take a real per-device power reading, and the plan projection only gives a
 * device a power axis when it has one (`isMeteredPlanDevice`). A temperature
 * device without one is still planned for its mode target and price shift.
 *
 * A device without structural support may still expose a real reading through
 * the Homey Energy live report. The reading and its retained copy make the
 * device usable after the transport receives it; until then the absence is an
 * unresolved input and leaves saved owner choices untouched.
 */
export function isDevicePowerCapable(
    device: HomeyDeviceLike,
    capsStatus: { hasPower: boolean },
    measuredPower: { measuredPowerKw?: number },
    retainedReading: RetainedMeasurement | undefined,
): boolean {
    return capsStatus.hasPower
        || hasPotentialHomeyEnergyEstimate(device)
        || typeof measuredPower.measuredPowerKw === 'number'
        || retainedReading !== undefined;
}
