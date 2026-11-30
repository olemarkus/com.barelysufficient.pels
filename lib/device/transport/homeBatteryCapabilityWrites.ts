import type { HomeBatteryControlSurface } from '../../../packages/contracts/src/types';
import { SetpointAfterClaimError, type StorageClaimRejected } from '../../ports/storageCommand';
import { normalizeError } from '../../utils/errorUtils';
import { resolveHomeyHttpStatusCode } from '../../utils/homeyHttpStatusError';
import { HOME_BATTERY_SETPOINT_CAPABILITY_ID } from '../batteryControlWiring';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { isHomeBatterySnapshot } from './homeBatteryObservation';

type WriteCapability = (capabilityId: string, value: unknown) => Promise<unknown>;

type DrivableSurface = Extract<HomeBatteryControlSurface, { kind: 'setpoint' } | { kind: 'app_actions' }>;

/**
 * The surface a storage intent's writes are resolved from: a setpoint
 * surface, or the app's actions. A device that is not a home battery, or one
 * PELS can only observe, has no storage binding: the intent is refused, never
 * improvised.
 */
export function requireDrivableSurface(
  snapshot: TransportDeviceSnapshot | undefined, deviceId: string,
): DrivableSurface {
    if (snapshot === undefined || !isHomeBatterySnapshot(snapshot)) {
        throw new Error(`No home battery binding for device ${deviceId}`);
    }
    const surface = snapshot.homeBattery.controlSurface;
    if (surface.kind === 'observe_only') {
        throw new Error(`Home battery ${deviceId} is observe-only (${surface.reason})`);
    }
    return surface;
}

/**
 * A claim write is rejected only if Homey answers with an HTTP error. A timeout,
 * connection reset or unreadable success may have landed, so throws unchanged.
 */
export async function writeBatteryClaim(
  capabilityId: string, value: string, write: WriteCapability,
): Promise<StorageClaimRejected | undefined> {
  try {
    await write(capabilityId, value);
    return undefined;
  } catch (error) {
    if (resolveHomeyHttpStatusCode(error) === undefined) throw error;
    return { kind: 'claim_rejected', errorMessage: normalizeError(error).message };
  }
}

/** A setpoint failure after an accepted claim can leave a hand-back owed. */
export async function writeBatteryTarget(
  valueW: number, recoverInterruptedClaim: boolean, write: WriteCapability,
): Promise<void> {
  try {
    await write(HOME_BATTERY_SETPOINT_CAPABILITY_ID, valueW);
  } catch (error) {
    if (recoverInterruptedClaim) throw new SetpointAfterClaimError(error);
    throw error;
  }
}
