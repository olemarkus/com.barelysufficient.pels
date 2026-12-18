import type { CreateSmartTaskHostApi } from '../../../packages/contracts/src/widgetHostApi';
import type {
  DeferredObjectivePlanPreviewCandidate, DeferredObjectivePlanPreviewEstimate,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
import type { NewSmartTaskWriteResult } from '../../../packages/contracts/src/smartTaskEdit';
import { readTaskTimeZone, type SmartTaskLanePorts, type TaskClock } from './smartTaskLanePorts';
import type {
  SettingsUiSmartTaskPreviewResponse,
  SettingsUiSmartTaskRejectReason,
  SettingsUiSmartTaskUpdateResponse,
  SmartTaskCandidateRequest,
} from '../../../packages/contracts/src/smartTaskEdit';
import type { SmartTaskHomeScope } from '../../../packages/contracts/src/smartTaskHomeScope';
import {
  formatScheduledHoursWindow,
  formatSmartTaskDeadlineLong,
} from '../../../packages/shared-domain/src/smartTaskDeadlineFormat';
import { readSmartTaskOpen, type UserObjectiveReader } from './objectiveStore';
import {
  buildValidSmartTaskCandidate,
  mapSmartTaskAppReason,
  parseSmartTaskCandidateRequest,
  resolveSmartTaskRequestDeadline,
  resolveSmartTaskWriteDeadline,
} from './smartTaskCandidateRequest';

// The settings UI's create lane (the Smart tasks page's New smart task and the
// device page's Add smart task): preview a new task, then create it. It owns
// the lane's decisions: a device with an open task gets no new one, a request
// is validated and resolved against the Homey timezone, and the create saves
// exactly the previewed deadline. `setup/` binds the ports and forwards.

/** The app as the create lane uses it. Called as methods: they rely on `this`. */
export type SmartTaskCreateLaneHost = Pick<
  CreateSmartTaskHostApi, 'resolveSmartTaskHomeScope' | 'previewDeferredObjectivePlan'
> & {
  createNewDeferredObjective(
    deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate,
  ): NewSmartTaskWriteResult;
};

/** The app, stored tasks and Homey clock for a create request. */
export type SmartTaskCreateLanePorts = SmartTaskLanePorts<SmartTaskCreateLaneHost> & {
  store: UserObjectiveReader;
};

const previewReject = (reason: SettingsUiSmartTaskRejectReason): SettingsUiSmartTaskPreviewResponse => ({
  ok: false,
  reason,
});

const createReject = (reason: SettingsUiSmartTaskRejectReason): SettingsUiSmartTaskUpdateResponse => ({
  ok: false,
  reason,
});

/**
 * A device the settings UI must not plan a task for: one in a separate-meter
 * area, one selected as a meter, or one whose ownership cannot be read now.
 */
export const rejectForSmartTaskHomeScope = (
  scope: SmartTaskHomeScope,
): 'device_in_sub_home' | 'device_not_planned' | 'unavailable' | null => {
  if (scope === 'sub_home') return 'device_in_sub_home';
  if (scope === 'source_device') return 'device_not_planned';
  if (scope === 'unavailable') return 'unavailable';
  return null;
};

/** A create request the lane can act on, with the app it goes to. */
export function admitSmartTaskRequest<Host>(
  ports: SmartTaskLanePorts<Host>, body: unknown,
):
  | { ok: true; request: SmartTaskCandidateRequest; host: Host }
  | { ok: false; reason: 'invalid_request' | 'unavailable' } {
  const request = parseSmartTaskCandidateRequest(body);
  if (!request) return { ok: false, reason: 'invalid_request' };
  return ports.host ? { ok: true, request, host: ports.host } : { ok: false, reason: 'unavailable' };
}

/** A preview's deadline, resolved in the Homey timezone its labels use too. */
export function resolveSmartTaskPreviewDeadline(
  request: SmartTaskCandidateRequest, clock: TaskClock | undefined, nowMs: number,
): { ok: true; deadlineAtMs: number; timeZone: string } | { ok: false; reason: 'unavailable' | 'invalid_ready_by' } {
  const timeZone = readTaskTimeZone(clock);
  if (timeZone === null) return { ok: false, reason: 'unavailable' };
  const deadlineAtMs = resolveSmartTaskRequestDeadline(request, timeZone, nowMs);
  return deadlineAtMs === null ? { ok: false, reason: 'invalid_ready_by' } : { ok: true, deadlineAtMs, timeZone };
}

/**
 * An accepted preview, its deadline and scheduled hours labelled in the Homey
 * timezone, so a client displays them verbatim without its own time zone.
 */
export function acceptedSmartTaskPreview(
  estimate: DeferredObjectivePlanPreviewEstimate, deadlineAtMs: number, nowMs: number, timeZone: string,
): Extract<SettingsUiSmartTaskPreviewResponse, { ok: true }> {
  return {
    ok: true,
    deadlineAtMs,
    deadlineLabel: formatSmartTaskDeadlineLong(deadlineAtMs, nowMs, timeZone),
    scheduledWindowLabel: formatScheduledHoursWindow(estimate.scheduledHours, timeZone),
    estimate,
  };
}

/**
 * Preview a new task. Read-only: refuses a device with an open task (the write
 * would), and a read that cannot tell is the retryable `write_conflict`, never
 * a preview of a create that may land over a task the read missed.
 */
export const previewNewSmartTask = (
  ports: SmartTaskCreateLanePorts,
  body: unknown,
): SettingsUiSmartTaskPreviewResponse => {
  const admitted = admitSmartTaskRequest(ports, body);
  if (!admitted.ok) return previewReject(admitted.reason);
  const { request, host } = admitted;
  const nowMs = Date.now();
  const open = readSmartTaskOpen(ports.store, request.deviceId, nowMs);
  if (open === 'open') return previewReject('task_exists');
  if (open === 'unavailable') return previewReject('write_conflict');
  const scopeReject = rejectForSmartTaskHomeScope(host.resolveSmartTaskHomeScope(request.deviceId));
  if (scopeReject !== null) return previewReject(scopeReject);

  const deadline = resolveSmartTaskPreviewDeadline(request, ports.clock, nowMs);
  if (!deadline.ok) return previewReject(deadline.reason);
  const candidate = buildValidSmartTaskCandidate(request, deadline.deadlineAtMs);
  if (!candidate) return previewReject('invalid_candidate');
  const estimate = host.previewDeferredObjectivePlan(request.deviceId, candidate);
  if (estimate.status === 'rejected') return previewReject(estimate.reason);
  return acceptedSmartTaskPreview(estimate, deadline.deadlineAtMs, nowMs, deadline.timeZone);
};

/**
 * Create the previewed task. Persists the deadline the preview showed (echoed
 * back) after checking it is still ahead; the app refuses a device that has an
 * open task against its own read of the stored entry.
 */
export const createNewSmartTask = (
  ports: SmartTaskCreateLanePorts,
  body: unknown,
): SettingsUiSmartTaskUpdateResponse => {
  const admitted = admitSmartTaskRequest(ports, body);
  if (!admitted.ok) return createReject(admitted.reason);
  const { request, host } = admitted;
  const scopeReject = rejectForSmartTaskHomeScope(host.resolveSmartTaskHomeScope(request.deviceId));
  if (scopeReject !== null) return createReject(scopeReject);

  const deadline = resolveSmartTaskWriteDeadline(request, ports.clock, Date.now());
  if (!deadline.ok) return createReject(deadline.reason);
  const candidate = buildValidSmartTaskCandidate(request, deadline.deadlineAtMs);
  if (!candidate) return createReject('invalid_candidate');
  const result = host.createNewDeferredObjective(request.deviceId, candidate);
  if (result.ok) return { ok: true };
  if (result.reason === 'task_exists') return createReject('task_exists');
  return createReject(mapSmartTaskAppReason(result.reason));
};
