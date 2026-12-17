import type {
  DeferredObjectivePlanPreviewCandidate,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  MeasuredPowerObservedFields,
  MeasuredPowerObservedProbe,
} from '../../../packages/contracts/src/types';
import type { WidgetObjectiveWriteResult } from '../../../packages/contracts/src/widgetHostApi';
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

type WriteRejectReason = Extract<WidgetObjectiveWriteResult, { ok: false }>['reason'];

type ValidatedSmartTaskWrite =
  | { ok: true; entry: DeferredObjectiveSettingsEntry }
  | { ok: false; reason: WriteRejectReason };

/** Check a goal against the device and normalize the accepted write. */
export const validateSmartTaskWrite = (
  device: SmartTaskWriteDevice & MeasuredPowerObservedFields,
  candidate: DeferredObjectivePlanPreviewCandidate,
  previous: DeferredObjectiveSettingsEntry | undefined,
): ValidatedSmartTaskWrite => {
  if (!supportsSmartTaskKind(device, candidate.kind)) {
    return { ok: false, reason: 'device_not_eligible' };
  }
  // Validate the target against the DEVICE's actual setpoint range, not just
  // the generic normalizer's -50..100 °C / 1..100 % envelope. This mirrors the
  // Flow-card `validateTargetTemperature` (which reads the device capability
  // min/max) and the picker bounds the widget itself offered, so the write
  // rejects an impossible target (e.g. 90 °C on a 30..75 °C heater) instead of
  // persisting one the device can never reach.
  const bounds = resolveSmartTaskGoalBounds(device, candidate.kind);
  const targetValue = resolveObjectiveTargetValue(candidate);
  if (!Number.isFinite(targetValue) || targetValue < bounds.min || targetValue > bounds.max) {
    return { ok: false, reason: 'invalid_candidate' };
  }
  // Gate opt-in extra permissions against the resolved device before the entry
  // is normalised/persisted (drops an ineligible limit-lower-priority grant),
  // so a tampered or stale client can never persist a permission this device
  // can't honour. Matches the gate the preview applies.
  const gatedCandidate = gateCandidateExtraPermissions(device, candidate, previous);
  // Re-validate via the canonical normalizer with `enabled: true`; a creation
  // is implicitly an enabled objective. This rejects malformed deadlines and
  // the generic target envelope exactly as the Flow-card / settings paths do.
  const entry = normalizeDeferredObjectiveSettingsEntry(
    { ...gatedCandidate, enabled: true },
  );
  if (!entry) return { ok: false, reason: 'invalid_candidate' };
  return { ok: true, entry };
};
