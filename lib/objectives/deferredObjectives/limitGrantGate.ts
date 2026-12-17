import type {
  DeviceControlAdapterSnapshot, DeviceControlModel,
  ObservedDeviceState,
  SteppedLoadDescriptorProbe,
} from '../../../packages/contracts/src/types';
import { isSteppedLoadSnapshot } from '../../../packages/shared-domain/src/steppedLoadObservedState';
import { getDebugEmitter } from '../../logging/logger';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  DeferredObjectivePlanPreviewCandidate,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
const emitSmartTaskDebug = getDebugEmitter('smart-task-api', 'deferred_objectives');

// Exactly what the gate reads: the identity it logs, the control model and the
// stepped ladder. Any device carrier passes, planner input included, without
// claiming inventory metadata it does not have.
export type GateDevice = Pick<ObservedDeviceState, 'id' | 'name'>
  & { controlModel?: DeviceControlModel; controlAdapter?: DeviceControlAdapterSnapshot }
  & SteppedLoadDescriptorProbe;

// Only stepped-load devices (EV chargers + stepped thermal) can honour the
// `limitLowerPriorityDevices` rescue permission — it engages the device's boost,
// which the boost resolvers gate on the device's stepped-load profile
// (`resolveBoostSupported` → `hasSteppedLoadProfile`); a binary on/off device has
// no higher step to promote to unless its installation carries the ladder.
export const deviceSupportsLimitLowerPriority = (device: GateDevice): boolean => (
  device.controlAdapter?.chargingInstallation !== undefined
  || (device.controlModel === 'stepped_load' && isSteppedLoadSnapshot(device))
);

const hasStandingLimitGrant = (stored: DeferredObjectiveSettingsEntry | undefined): boolean => (
  stored !== undefined && stored.preparation === undefined && stored.rescue?.limitLowerPriorityDevices !== undefined
);

/**
 * Gate a smart-task candidate's opt-in "Extra permissions" against the device
 * BEFORE it is previewed or persisted — defence-in-depth, since a client's
 * toggle visibility is not trusted. Runs on the preview and the write lane
 * alike, so preview ≡ persist.
 *
 * Only `limitLowerPriorityDevices` is gated; `exemptFromBudget` and
 * `pauseLowerPriorityDevices` are ungated (any device can exceed the soft daily
 * budget, and the startup reservation is priority-relative by construction). A
 * NEW limit grant is dropped when the device is not stepped-load eligible. It is
 * NOT paired with `exemptFromBudget`: the runtime honours the limit grant alone
 * (`limitLowerPriorityApplied` keys on it alone, `freshDiagnostic.ts`), and the
 * Flow card writes limit-only grants verbatim.
 *
 * Eligibility here depends on the device's control capability. Allocation
 * and live admission apply device priority when the grant is used.
 *
 * The gate WITHHOLDS a grant the caller is newly asking for; it must never
 * ERASE one the device already holds. The settings-UI edit lane writes with
 * `rescue: 'replace'`, and the eligibility test reads `controlModel`, which is
 * re-derived from live device reads (`lib/device/managerNativeEv.ts`) and is
 * absent for an auto-native-wired stepper during the post-restart window.
 * Without the standing check, one degraded read during an unrelated goal edit
 * would permanently revoke an effective permission: the
 * destructive-reset-on-a-transient-read pattern
 * `notes/persisted-settings-state.md` exists to prevent.
 */
export const gateCandidateExtraPermissions = (
  device: GateDevice | undefined,
  candidate: DeferredObjectivePlanPreviewCandidate,
  stored: DeferredObjectiveSettingsEntry | undefined,
): DeferredObjectivePlanPreviewCandidate => {
  const rescue = candidate.rescue;
  if (!rescue?.limitLowerPriorityDevices) return candidate;
  if (hasStandingLimitGrant(stored)) return candidate;
  if (device !== undefined && deviceSupportsLimitLowerPriority(device)) return candidate;
  // A withheld grant is otherwise invisible: the write succeeds, the task looks
  // created, and the device simply never gets the priority it was promised.
  // Name the failing conjunct so a log review can tell "binary device" from
  // "device not in the snapshot" without re-deriving the gate. Debug, not info:
  // the rescue requests the grant for EVERY device, so on the binary devices
  // that dominate the starved set this is the normal path.
  emitSmartTaskDebug({
    event: 'smart_task_permission_withheld',
    permission: 'limitLowerPriorityDevices',
    reason: device === undefined ? 'device_unknown' : 'not_stepped_load',
    deviceId: device?.id ?? null,
    deviceName: device?.name ?? null,
  });
  const { limitLowerPriorityDevices: _dropped, ...keptRescue } = rescue;
  return {
    ...candidate,
    rescue: Object.keys(keptRescue).length > 0 ? keptRescue : undefined,
  };
};
