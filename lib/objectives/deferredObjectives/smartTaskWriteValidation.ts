import type { HomeOperatingModeState } from '../../../packages/contracts/src/homeOperatingMode';
import type {
  DeferredObjectiveRescuePermissions, DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  MeasuredPowerObservedFields,
  MeasuredPowerObservedProbe,
} from '../../../packages/contracts/src/types';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import {
  normalizeDeferredObjectiveSettingsEntry,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import {
  resolveSmartTaskGoalBounds,
  supportsSmartTaskKind,
  type SmartTaskDeviceLike,
} from '../../../packages/shared-domain/src/smartTaskDeviceKind';
import { gateCandidateExtraPermissions, type GateDevice } from './limitGrantGate';

/** Runtime device facts used to check the goal, its bounds and its grants. */
export type SmartTaskWriteDevice = SmartTaskDeviceLike & GateDevice & MeasuredPowerObservedProbe;

type WriteRejectReason = 'device_not_eligible' | 'invalid_candidate';

type ValidatedSmartTaskWrite =
  | { ok: true; entry: DeferredObjectiveSettingsEntry }
  | { ok: false; reason: WriteRejectReason };

/** Check a goal against the device and normalize the accepted write. */
export const validateSmartTaskWrite = (
  device: SmartTaskWriteDevice & MeasuredPowerObservedFields,
  candidate: DeferredObjectiveSettingsEntry,
  standing: DeferredObjectiveRescuePermissions | undefined,
  operating: HomeOperatingModeState,
): ValidatedSmartTaskWrite => {
  if (!supportsSmartTaskKind(device, candidate.kind)) {
    return { ok: false, reason: 'device_not_eligible' };
  }
  const bounds = resolveSmartTaskGoalBounds(device, candidate.kind);
  const targetValue = resolveObjectiveTargetValue(candidate);
  if (!Number.isFinite(targetValue) || targetValue < bounds.min || targetValue > bounds.max) {
    return { ok: false, reason: 'invalid_candidate' };
  }
  const rescue = operating.mode === 'price_only'
    ? undefined : gateCandidateExtraPermissions(device, candidate, standing).rescue;
  // Keep the command's enabled state for permission-only changes to a paused task.
  const entry = normalizeDeferredObjectiveSettingsEntry(
    { ...candidate, rescue },
  );
  if (!entry) return { ok: false, reason: 'invalid_candidate' };
  return { ok: true, entry };
};
