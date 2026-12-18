import type { StarvationRescueHostApi } from '../../../packages/contracts/src/widgetHostApi';
import { canRescueRunCurrentHour } from './starvationRescueConfirmation';
import {
  buildRescueCandidate,
  mapAppRescueReason,
  parseRescueRequest,
  RESCUE_DEADLINE_HORIZON_MS,
  resolveRescuableDeviceFromList,
} from '../../../packages/shared-domain/src/starvationRescueShared';
import {
  formatScheduledHoursWindow,
  formatSmartTaskDeadlineLong,
} from '../../../packages/shared-domain/src/smartTaskDeadlineFormat';

import { rejectForSmartTaskHomeScope } from './smartTaskCreateLane';
import { readTaskTimeZone, type SmartTaskLanePorts } from './smartTaskLanePorts';
import type {
  SettingsUiStarvationRescueCreateResponse, SettingsUiStarvationRescuePreviewResponse,
} from '../../../packages/contracts/src/starvationRescue';

type RescuePreview = SettingsUiStarvationRescuePreviewResponse & ({ ok: false }
  | { ok: true; scheduledWindowLabel: string | null });

function resolveRescue(host: StarvationRescueHostApi, deviceId: string) {
  if (!host.resolveSmartTaskHomeScope) return { ok: false, reason: 'unavailable' } as const;
  const reason = rejectForSmartTaskHomeScope(host.resolveSmartTaskHomeScope(deviceId));
  if (reason) return { ok: false, reason } as const;
  return resolveRescuableDeviceFromList(host.getStarvedRescueDevices?.() ?? null, deviceId);
}

/** A rescue is a fresh task. Only the live starved list supplies its target. */
export function previewRescue(
  { host, clock }: SmartTaskLanePorts<StarvationRescueHostApi>, body: unknown,
): RescuePreview {
  const request = parseRescueRequest(body);
  if (!request) return { ok: false, reason: 'invalid_request' };
  if (!host?.previewStarvationRescuePlan) return { ok: false, reason: 'unavailable' };
  const rescuable = resolveRescue(host, request.deviceId);
  if (!rescuable.ok) return rescuable;
  const timeZone = readTaskTimeZone(clock);
  if (timeZone === null) return { ok: false, reason: 'unavailable' };
  const nowMs = Date.now();
  const candidate = buildRescueCandidate(rescuable.target, nowMs + RESCUE_DEADLINE_HORIZON_MS);
  const { estimate, deadlineAtMs, dailyBudgetEnabled } = host.previewStarvationRescuePlan(request.deviceId, candidate);
  if (estimate.status === 'rejected') return { ok: false, reason: estimate.reason };
  return {
    ok: true, deadlineAtMs, estimate, dailyBudgetEnabled,
    deadlineLabel: formatSmartTaskDeadlineLong(deadlineAtMs, nowMs, timeZone),
    scheduledWindowLabel: formatScheduledHoursWindow(estimate.scheduledHours, timeZone),
  };
}

/** Recheck eligibility on confirmation. Keep the previewed instant even across an hour boundary. */
export function confirmRescue(
  host: StarvationRescueHostApi | null, body: unknown,
): SettingsUiStarvationRescueCreateResponse {
  const request = parseRescueRequest(body);
  if (!request) return { ok: false, reason: 'invalid_request' };
  if (!host?.rescueDeviceWithBudgetExemption) return { ok: false, reason: 'unavailable' };
  const rescuable = resolveRescue(host, request.deviceId);
  if (!rescuable.ok) return rescuable;
  const nowMs = Date.now();
  const latest = nowMs + RESCUE_DEADLINE_HORIZON_MS;
  const deadlineAtMs = request.deadlineAtMs ?? latest;
  if (deadlineAtMs <= nowMs || deadlineAtMs > latest) return { ok: false, reason: 'deadline_passed' };
  const candidate = buildRescueCandidate(rescuable.target, deadlineAtMs);
  const result = host.rescueDeviceWithBudgetExemption(request.deviceId, candidate);
  if (!result.ok) return { ok: false, reason: mapAppRescueReason(result.reason) };
  const post = host.previewStarvationRescuePlan?.(request.deviceId, candidate);
  const runsCurrentHour = post && post.estimate.status !== 'rejected'
    ? canRescueRunCurrentHour(post.estimate, nowMs) : false;
  return { ok: true, runsCurrentHour };
}
