import type { HomeOperatingModeState } from '../../../packages/contracts/src/homeOperatingMode';
import type { MeasuredPowerObservedFields } from '../../../packages/contracts/src/types';
import { asMeteredSnapshot } from '../../ports/meteredSnapshots';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { validateSmartTaskWrite, type SmartTaskWriteDevice } from './smartTaskWriteValidation';
import type { SmartTaskWriteCheck } from './objectiveWrite';

/**
 * The owner reads the check runs on, resolved by their owners and bound by
 * `setup/`. Read lazily and in order, so a refused device never costs the
 * later reads.
 */
export type SmartTaskWriteReads<Device extends SmartTaskWriteDevice> = {
  /** The device in the runtime plan input, or `undefined` when it is not there. */
  findPlanInputDevice(deviceId: string): Device | undefined;
  /** The planner's own planned-set rule, so the write and the planner agree on which devices it plans. */
  isRuntimePlanned(device: Device & MeasuredPowerObservedFields): boolean;
  /** Whether the settings-UI device picker lists the device. */
  isPickerDevice(deviceId: string): boolean;
};

const resolveWriteDevice = <Device extends SmartTaskWriteDevice>(
  reads: SmartTaskWriteReads<Device>,
  deviceId: string,
): { ok: true; device: Device & MeasuredPowerObservedFields }
  | { ok: false; reason: 'device_unavailable' | 'device_not_found' } => {
  // Persist ONLY against the runtime-planned snapshot — see PLANNED-SET
  // HONESTY in the request service. A device that exists
  // in the picker but not here, OR that is in the runtime snapshot but
  // `managed: false` (so the planner's `isRuntimePlannedDevice` filter drops
  // it — possible when the managed filter is inactive), is reported as
  // `device_not_planned`, not silently persisted. Uses the SAME predicate the
  // plan service and the candidate listing use so the three never diverge.
  const device = reads.findPlanInputDevice(deviceId);
  const meteredDevice = device && asMeteredSnapshot(device);
  if (!meteredDevice || !reads.isRuntimePlanned(meteredDevice)) {
    const inPickerOrSnapshot = device !== undefined || reads.isPickerDevice(deviceId);
    return { ok: false, reason: inPickerOrSnapshot ? 'device_unavailable' : 'device_not_found' };
  }
  return { ok: true, device: meteredDevice };
};

/** The settings writer resolves this once for every command producer. */
export const bindSmartTaskWriteCheck = <Device extends SmartTaskWriteDevice>(
  reads: SmartTaskWriteReads<Device>,
  readMode: () => HomeOperatingModeState | null,
): SmartTaskWriteCheck => (deviceId, candidate, standing) => {
  const resolved = resolveWriteDevice(reads, deviceId);
  if (!resolved.ok) return { accepted: false, reason: resolved.reason };
  const mode = readMode();
  if (mode === null) return { accepted: false, reason: 'ownership_unavailable' };
  const entry: DeferredObjectiveSettingsEntry = mode.mode === 'price_only'
    ? { ...candidate, rescue: undefined }
    : candidate;
  const decision = validateSmartTaskWrite(resolved.device, entry, standing);
  return decision.ok ? { accepted: true, entry: decision.entry } : { accepted: false, reason: decision.reason };
};
