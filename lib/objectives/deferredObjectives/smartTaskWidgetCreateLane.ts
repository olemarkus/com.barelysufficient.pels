import type {
  SettingsUiSmartTaskPreviewResponse,
  SmartTaskWriteRejectReason,
} from '../../../packages/contracts/src/smartTaskEdit';
import type { CreateSmartTaskHostApi } from '../../../packages/contracts/src/widgetHostApi';
import type {
  DeferredObjectivePlanPreviewCandidate, DeferredObjectivePlanPreviewEstimate, SmartTaskQuickTargetsRead,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
import type { SmartTaskCandidateRequest } from '../../../packages/contracts/src/smartTaskEdit';
import { formatLocalHHMM } from '../../../packages/shared-domain/src/smartTaskDeadlineFormat';
import {
  resolveDepartureNotice, type DepartureNotice,
} from '../../../packages/shared-domain/src/smartTaskCopy/departureCopy';
import {
  buildValidSmartTaskCandidate,
  mapSmartTaskAppReason,
  parseSmartTaskQuickTargetsRequest,
  resolveSmartTaskWriteDeadline,
} from './smartTaskCandidateRequest';
import { readTaskTimeZone, type SmartTaskLanePorts } from './smartTaskLanePorts';
import {
  acceptedSmartTaskPreview, admitSmartTaskRequest, rejectForSmartTaskHomeScope, resolveSmartTaskPreviewDeadline,
} from './smartTaskCreateLane';

// The widget create lane (the Create smart task and Device widgets): preview a
// task, then create it. Unlike the settings UI's create, it may replace the
// device's open task (`createDeferredObjective` upserts), and a permission the
// user selects is granted outright (`'always'`) over the device's standing
// set. The widget API binds the ports and forwards.

/** The app as the preview uses it; `null` while the app is not wired. Called as methods: they rely on `this`. */
export type SmartTaskWidgetPreviewHost = Pick<
  CreateSmartTaskHostApi,
  'resolveSmartTaskHomeScope' | 'previewDeferredObjectivePlan' | 'getCreateSmartTaskCandidateDevices'
>;

/** The app as the create uses it; `null` while the app is not wired. Called as methods: they rely on `this`. */
export type SmartTaskWidgetCreateHost = Pick<
  CreateSmartTaskHostApi,
  'resolveSmartTaskHomeScope' | 'createDeferredObjective' | 'getCreateSmartTaskCandidateDevices'
>;

/** What the lane reads and calls: the app and the Homey clock. */
export type SmartTaskWidgetLanePorts<Host> = SmartTaskLanePorts<Host>;

export type SmartTaskWidgetPreviewResult =
  | (Extract<SettingsUiSmartTaskPreviewResponse, { ok: true }> & { departureNotice?: DepartureNotice })
  | { ok: false; reason: SmartTaskWriteRejectReason };

export type SmartTaskWidgetCreateResult =
  | { ok: true }
  | { ok: false; reason: SmartTaskWriteRejectReason };

const reject = (reason: SmartTaskWriteRejectReason): { ok: false; reason: SmartTaskWriteRejectReason } => ({
  ok: false,
  reason,
});

const widgetDepartureNotice = (
  estimate: DeferredObjectivePlanPreviewEstimate,
  deadlineAtMs: number,
  timeZone: string,
): DepartureNotice | undefined => {
  const notice = resolveDepartureNotice(
    estimate.departureTail, deadlineAtMs, (time) => formatLocalHHMM(time, timeZone),
  );
  if (notice || estimate.status === 'satisfied' || estimate.status === 'invalid') return notice;
  return { line: 'Final low-current window is not yet reserved.', tone: 'info' };
};

/** The widget's candidate: the device's standing permissions, with those the request selects granted. */
const widgetCandidate = (
  host: Pick<CreateSmartTaskHostApi, 'getCreateSmartTaskCandidateDevices'>,
  request: SmartTaskCandidateRequest,
  deadlineAtMs: number,
): DeferredObjectivePlanPreviewCandidate | 'unavailable' | 'invalid_candidate' => {
  const devices = host.getCreateSmartTaskCandidateDevices();
  if (devices.state === 'unavailable') return 'unavailable';
  const device = devices.devices.find((entry) => entry.id === request.deviceId);
  if (!device) return 'invalid_candidate';
  return buildValidSmartTaskCandidate(request, deadlineAtMs, device.rescue, 'always') ?? 'invalid_candidate';
};

/** Preview a widget task. Read-only. */
export const previewWidgetSmartTask = (
  ports: SmartTaskWidgetLanePorts<SmartTaskWidgetPreviewHost>,
  body: unknown,
): SmartTaskWidgetPreviewResult => {
  const admitted = admitSmartTaskRequest(ports, body);
  if (!admitted.ok) return reject(admitted.reason);
  const { request, host } = admitted;
  const scopeReject = rejectForSmartTaskHomeScope(host.resolveSmartTaskHomeScope(request.deviceId));
  if (scopeReject !== null) return reject(scopeReject);

  const nowMs = Date.now();
  const deadline = resolveSmartTaskPreviewDeadline(request, ports.clock, nowMs);
  if (!deadline.ok) return reject(deadline.reason);
  const { deadlineAtMs, timeZone } = deadline;
  const candidate = widgetCandidate(host, request, deadlineAtMs);
  if (typeof candidate === 'string') return reject(candidate);
  const estimate = host.previewDeferredObjectivePlan(request.deviceId, candidate);
  if (estimate.status === 'rejected') return reject(estimate.reason);
  const departureNotice = request.departureMode === 'preheat'
    ? widgetDepartureNotice(estimate, deadlineAtMs, timeZone)
    : undefined;
  return {
    ...acceptedSmartTaskPreview(estimate, deadlineAtMs, nowMs, timeZone),
    ...(departureNotice ? { departureNotice } : {}),
  };
};

/** Create a widget task, replacing an open one, with the permissions the request selects granted. */
export const createWidgetSmartTask = (
  ports: SmartTaskWidgetLanePorts<SmartTaskWidgetCreateHost>,
  body: unknown,
): SmartTaskWidgetCreateResult => {
  const admitted = admitSmartTaskRequest(ports, body);
  if (!admitted.ok) return reject(admitted.reason);
  const { request, host } = admitted;
  // Re-check scope on the create request, not only during preview: the device
  // may have moved or global ownership may have become provisional while the
  // user was composing the task.
  const scopeReject = rejectForSmartTaskHomeScope(host.resolveSmartTaskHomeScope(request.deviceId));
  if (scopeReject !== null) return reject(scopeReject);

  const deadline = resolveSmartTaskWriteDeadline(request, ports.clock, Date.now());
  if (!deadline.ok) return reject(deadline.reason);
  const candidate = widgetCandidate(host, request, deadline.deadlineAtMs);
  if (typeof candidate === 'string') return reject(candidate);
  const result = host.createDeferredObjective(request.deviceId, candidate);
  if (result.ok) return { ok: true };
  return reject(mapSmartTaskAppReason(result.reason));
};

export function readWidgetQuickTargets(
  { host, clock }: SmartTaskLanePorts<CreateSmartTaskHostApi>, body: unknown,
): (Extract<SmartTaskQuickTargetsRead, { state: 'ready' }> & { timeZone: string })
  | Extract<SmartTaskQuickTargetsRead, { state: 'unavailable' }>
  | { state: 'rejected'; reason: SmartTaskWriteRejectReason } {
  const request = parseSmartTaskQuickTargetsRequest(body);
  if (!request) return { state: 'rejected', reason: 'invalid_request' };
  if (!host?.previewSmartTaskQuickTargets || !host.resolveSmartTaskHomeScope) {
    return { state: 'rejected', reason: 'unavailable' };
  }
  const scope = rejectForSmartTaskHomeScope(host.resolveSmartTaskHomeScope(request.deviceId));
  if (scope) return { state: 'rejected', reason: scope };
  const timeZone = readTaskTimeZone(clock);
  if (!timeZone) return { state: 'rejected', reason: 'unavailable' };
  const read = host.previewSmartTaskQuickTargets(request.deviceId, request.kind);
  return read.state === 'ready' ? { ...read, timeZone } : read;
}
