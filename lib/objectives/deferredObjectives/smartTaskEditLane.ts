import { smartTaskEditRevision, type StoredObjectiveEntry } from './goalIdentity';
import type {
  DeferredObjectivePlanPreviewCandidate,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  SmartTaskCandidateRequest,
  SettingsUiSmartTaskCancelResponse,
  SettingsUiExistingSmartTaskPreviewResponse,
  SettingsUiSmartTaskRejectReason,
  SettingsUiSmartTaskUpdateResponse,
} from '../../../packages/contracts/src/smartTaskEdit';
import type { CreateSmartTaskHostApi } from '../../../packages/contracts/src/widgetHostApi';
import { resolveUserTaskState, type UserObjectiveReader } from './objectiveStore';
import {
  buildValidSmartTaskCandidate,
  mapSmartTaskAppReason,
  resolveSmartTaskWriteDeadline,
} from './smartTaskCandidateRequest';
import type { SmartTaskLanePorts } from './smartTaskLanePorts';
import {
  acceptedSmartTaskPreview,
  admitSmartTaskRequest,
  rejectForSmartTaskHomeScope,
  resolveSmartTaskPreviewDeadline,
} from './smartTaskCreateLane';

/** The app as the edit lane uses it. Called as methods: they rely on `this`. */
export type SmartTaskEditLaneHost = Pick<
  CreateSmartTaskHostApi,
  'resolveSmartTaskHomeScope' | 'previewDeferredObjectivePlan' | 'createDeferredObjective'
> & {
  cancelDeferredObjective(deviceId: string): SettingsUiSmartTaskCancelResponse;
};

/**
 * What the lane reads and calls: the app (`null` while it is not wired, during
 * the boot window), the stored tasks, and the Homey clock.
 */
export type SmartTaskEditLanePorts = SmartTaskLanePorts<SmartTaskEditLaneHost> & {
  store: UserObjectiveReader;
};

const withExistingDepartureMode = (
  request: SmartTaskCandidateRequest,
  entry: DeferredObjectiveSettingsEntry,
): typeof request => request.kind === 'ev_soc' && entry.kind === 'ev_soc' && request.departureMode === undefined
  ? { ...request, departureMode: entry.departureMode ?? 'ordinary' }
  : request;

const previewReject = (reason: SettingsUiSmartTaskRejectReason): SettingsUiExistingSmartTaskPreviewResponse => ({
  ok: false,
  reason,
});

const updateReject = (reason: SettingsUiSmartTaskRejectReason): SettingsUiSmartTaskUpdateResponse => ({
  ok: false,
  reason,
});

// Revising a paused task would enable it again. Revising an expired one would
// replace the run before its outcome is recorded. An unavailable read keeps
// the draft open so the user can retry.
const gateEditableTask = (
  store: UserObjectiveReader,
  deviceId: string,
): { editable: true; entry: StoredObjectiveEntry }
  | { editable: false; reason: 'task_not_found' | 'write_conflict' } => {
  const task = resolveUserTaskState(store.readGoal(deviceId), Date.now());
  if (task.state === 'unavailable') return { editable: false, reason: 'write_conflict' };
  return task.state === 'active'
    ? { editable: true, entry: task.entry }
    : { editable: false, reason: 'task_not_found' };
};

type AdmittedSmartTaskEdit =
  | { ok: true; request: SmartTaskCandidateRequest; host: SmartTaskEditLaneHost; entry: StoredObjectiveEntry }
  | { ok: false; reason: SettingsUiSmartTaskRejectReason };

// Both edit endpoints admit a request in the same order: a parsable body, a
// wired app, an open task, the revision the editor echoed, then the home scope.
const admitSmartTaskEdit = (ports: SmartTaskEditLanePorts, body: unknown): AdmittedSmartTaskEdit => {
  const admitted = admitSmartTaskRequest(ports, body);
  if (!admitted.ok) return admitted;
  const { request, host } = admitted;
  const gate = gateEditableTask(ports.store, request.deviceId);
  if (!gate.editable) return { ok: false, reason: gate.reason };
  const { expectedGoalRevision } = request;
  if (expectedGoalRevision !== undefined && expectedGoalRevision !== smartTaskEditRevision(gate.entry)) {
    return { ok: false, reason: 'goal_changed' };
  }
  const scopeReject = rejectForSmartTaskHomeScope(host.resolveSmartTaskHomeScope(request.deviceId));
  if (scopeReject !== null) return { ok: false, reason: scopeReject };
  return { ok: true, request, host, entry: gate.entry };
};

// Preview ≡ persist BY CONSTRUCTION: preview and save build the same candidate,
// from the same request and the same standing permissions, so the estimate is
// priced under exactly the rescue the write will persist, including a
// permission the user just switched off, which tightens the plan. The builder
// merges the request over the task's standing permissions per key, so an
// unmentioned one survives, a `true` keeps its existing mode rather than being
// upgraded to `'always'`, and a `false` revokes. A revision keeps the run's
// trusted origin; request bodies cannot supply one.
const buildSmartTaskEditCandidate = (
  request: SmartTaskCandidateRequest, entry: StoredObjectiveEntry, deadlineAtMs: number,
): DeferredObjectivePlanPreviewCandidate | null => {
  const candidate = buildValidSmartTaskCandidate(withExistingDepartureMode(request, entry), deadlineAtMs, entry.rescue);
  if (!candidate) return null;
  return entry.scheduleSource ? { ...candidate, scheduleSource: entry.scheduleSource } : candidate;
};

/** Preview an edit of the device's open task. Read-only. */
export const previewSmartTaskEdit = (
  ports: SmartTaskEditLanePorts,
  body: unknown,
): SettingsUiExistingSmartTaskPreviewResponse => {
  const admitted = admitSmartTaskEdit(ports, body);
  if (!admitted.ok) return previewReject(admitted.reason);
  const { request, host, entry } = admitted;

  const nowMs = Date.now();
  // The preview always re-resolves the ready-by time fresh (never trusts an
  // echoed deadline) — it is the step that PRODUCES the deadline the update
  // later echoes back.
  const deadline = resolveSmartTaskPreviewDeadline(request, ports.clock, nowMs);
  if (!deadline.ok) return previewReject(deadline.reason);
  const candidate = buildSmartTaskEditCandidate(request, entry, deadline.deadlineAtMs);
  if (!candidate) return previewReject('invalid_candidate');
  const estimate = host.previewDeferredObjectivePlan(request.deviceId, candidate);
  if (estimate.status === 'rejected') return previewReject(estimate.reason);
  return {
    ...acceptedSmartTaskPreview(estimate, deadline.deadlineAtMs, nowMs, deadline.timeZone),
    goalRevision: smartTaskEditRevision(entry),
  };
};

/**
 * Save an edit of the device's open task. Requires that task to still be
 * open, and keeps every permission the request does not mention.
 */
export const updateSmartTask = (
  ports: SmartTaskEditLanePorts,
  body: unknown,
): SettingsUiSmartTaskUpdateResponse => {
  const admitted = admitSmartTaskEdit(ports, body);
  if (!admitted.ok) return updateReject(admitted.reason);
  const { request, host, entry } = admitted;

  // Persist the EXACT deadline the preview showed (echoed back) after
  // re-validating it is still future and within the sane horizon; without a
  // preview step, re-resolve the ready-by time server-side.
  const deadline = resolveSmartTaskWriteDeadline(request, ports.clock, Date.now());
  if (!deadline.ok) return updateReject(deadline.reason);
  const candidate = buildSmartTaskEditCandidate(request, entry, deadline.deadlineAtMs);
  if (!candidate) return updateReject('invalid_candidate');
  const result = host.createDeferredObjective(request.deviceId, candidate);
  if (result.ok) return { ok: true };
  return updateReject(mapSmartTaskAppReason(result.reason));
};

/** Clear the device's task. */
export const cancelSmartTask = (
  ports: SmartTaskEditLanePorts,
  body: unknown,
): SettingsUiSmartTaskCancelResponse => {
  const deviceId = body && typeof body === 'object' && !Array.isArray(body)
    && typeof (body as { deviceId?: unknown }).deviceId === 'string'
    ? (body as { deviceId: string }).deviceId.trim()
    : '';
  if (!deviceId) return { ok: false, reason: 'invalid_request' };
  if (!ports.host) return { ok: false, reason: 'unavailable' };
  return ports.host.cancelDeferredObjective(deviceId);
};
