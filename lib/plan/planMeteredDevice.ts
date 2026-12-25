import { isTemperaturePlanDevice } from './planTemperatureDevice';
import { hasStorageInput } from '../ports/storagePlanInput';
import { isBinaryPlanDevice } from './planBinaryDevice';
import type { MeteredPlanInputKind } from '../../packages/planner-types/src/planInputDevice';

/**
 * Power-axis type-guard for the plan device types.
 *
 * A device has a power axis in the plan when it has a real per-device power
 * reading this cycle. Only such a device can be limited for power, counted in
 * managed usage, or priced as denied demand; the power-limiting logic reaches
 * `currentDrawKw` only through this guard, so a temperature device planned
 * without a reading (mode targets and the price shift still apply) can never
 * reach it. See `MeteredPlanInputKind` for the full contract.
 *
 * Like `isBinaryPlanDevice`, the power axis is ORTHOGONAL to the stepped axis,
 * so this narrows by INTERSECTING the cluster onto whatever the device already
 * is. The runtime predicate is key presence with a number, which is what the
 * producer (`toPlanDevice`) and the regrouper (`withMeteredDiscriminant`) key
 * on, so the guard never asserts a field the producer did not attach.
 */
export function isMeteredPlanDevice<T extends object>(
  device: T,
): device is T & MeteredPlanInputKind;
export function isMeteredPlanDevice(device: object): boolean {
  return 'currentDrawKw' in device && typeof device.currentDrawKw === 'number';
}

/**
 * Should the device appear in the plan? It should when the device has a power
 * axis (it can be limited and resumed for power), a temperature axis (its mode
 * target and price shift can be set), or a home battery's storage cluster
 * (`hasStorageInput`). A temperature device without a power reading therefore
 * enters the plan for its setpoints only, and a battery PELS holds stays
 * planned without a power reading (its storage cluster then reads `missing`),
 * so the hold is kept or released, never lost. A device with none of them (a
 * plug that has not reported power yet) stays in the plan as Manual so its
 * setup requirement remains visible. Its binary axis has no executable command
 * until a power reading arrives.
 */
export function isPlannableDevice(device: { deviceType?: string }): boolean {
  return isMeteredPlanDevice(device) || isTemperaturePlanDevice(device) || hasStorageInput(device)
    || isBinaryPlanDevice(device);
}
