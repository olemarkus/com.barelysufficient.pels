import type {
  DeviceDiagnosticsSummary,
  DeviceDiagnosticsStarvationCountingCause,
  DeviceDiagnosticsStarvationPauseReason,
  DeviceDiagnosticsStarvationSummary,
  DeviceDiagnosticsWindowKey,
  SettingsUiDeviceDiagnosticsPayload,
} from '../../../../contracts/src/deviceDiagnosticsTypes.ts';
import { SETTINGS_UI_DEVICE_DIAGNOSTICS_PATH } from '../../../../contracts/src/settingsUi/paths.ts';
import {
  PLAN_STATE_AWAITING_PELS_START_STATUS,
  PLAN_STATE_AWAITING_SOLAR_SURPLUS_STATUS,
  PLAN_STATE_DAILY_BUDGET_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_AVOID_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_SATISFIED_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_BATTERY_DISCHARGE_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_WAITING_FOR_PLAN_STATUS,
  PLAN_STATE_HOURLY_BUDGET_SPENT,
  PLAN_STATE_RESERVED_FOR_START_STATUS,
} from '../../../../shared-domain/src/planStateLabels.ts';
import {
  RESTORE_THROTTLED_REASON_LABEL,
  TIMED_REASON_LABELS,
} from '../../../../shared-domain/src/planReasonFormatting.ts';
import { PLAN_REASON_CODES } from '../../../../shared-domain/src/planReasonSemanticsCore.ts';
import {
  formatStarvationTarget,
  STARVATION_WAITING_FOR_POWER_COPY,
} from '../../../../shared-domain/src/planStarvation.ts';
import { HOME_SCOPE_DIAGNOSTICS_NOT_MEASURED } from '../homeScopeCopy.ts';
import {
  deviceDetailDiagnosticsCards,
  deviceDetailDiagnosticsDisclosure,
  deviceDetailDiagnosticsStatus,
} from '../dom.ts';
import { isDeviceInMeterArea } from '../homeBadges.ts';
import { getApiReadModel, getHomeyTimezone } from '../homey.ts';
import { logSettingsError } from '../logging.ts';

const DIAGNOSTICS_WINDOW_LABELS: Record<DeviceDiagnosticsWindowKey, string> = {
  '1d': '1 day',
  '7d': '7 days',
  '21d': '21 days',
};

let diagnosticsRequestSeq = 0;

const formatHours = (durationMs: number): string => {
  if (durationMs <= 0) return '0m';
  const hours = durationMs / (60 * 60 * 1000);
  if (hours >= 10) return `${hours.toFixed(0)}h`;
  if (hours >= 1) return `${hours.toFixed(1)}h`;
  // Whole minutes below the hour, seconds below the minute — "1.3m" is not a
  // duration anyone reads.
  const minutes = durationMs / (60 * 1000);
  if (minutes >= 1) return `${Math.round(minutes)}m`;
  return `${Math.round(durationMs / 1000)}s`;
};

// Cycle metrics count different populations: a limited→resumed average needs a
// completed cycle inside the window, while resumed→limited intervals can exist
// without one (a device already limited when the window opened). "None in
// window" keeps the empty label from contradicting a populated neighbour.
const formatCycleDuration = (durationMs: number | null): string => {
  if (durationMs === null || !Number.isFinite(durationMs)) return 'None in window';
  if (durationMs < 60 * 1000) return `${Math.round(durationMs / 1000)}s`;
  if (durationMs < 60 * 60 * 1000) return `${Math.round(durationMs / (60 * 1000))}m`;
  return `${(durationMs / (60 * 60 * 1000)).toFixed(1)}h`;
};

const formatStarvationDuration = (durationMs: number): string => formatHours(durationMs);

const getDateTimePart = (partsByType: Record<string, string>, type: string): string => partsByType[type] ?? '00';

const formatStarvationTimestamp = (timestamp: number | null): string => {
  if (timestamp === null || !Number.isFinite(timestamp)) return 'None';

  const partsByType = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: getHomeyTimezone(),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(timestamp)).map((part) => [part.type, part.value]),
  );

  return [
    [
      getDateTimePart(partsByType, 'year'),
      getDateTimePart(partsByType, 'month'),
      getDateTimePart(partsByType, 'day'),
    ].join('-'),
    [
      getDateTimePart(partsByType, 'hour'),
      getDateTimePart(partsByType, 'minute'),
      getDateTimePart(partsByType, 'second'),
    ].join(':'),
  ].join(' ');
};

type StarvationReason = DeviceDiagnosticsStarvationCountingCause | DeviceDiagnosticsStarvationPauseReason;

// A cause one plan reason mints reads as that reason does in the activity log
// (`formatDeviceReasonUserFacing` in `planReasonFormatting.ts`), so the two cannot drift.
const STARVATION_REASON_LABELS: Record<StarvationReason, string> = {
  capacity: STARVATION_WAITING_FOR_POWER_COPY,
  daily_budget: PLAN_STATE_DAILY_BUDGET_STATUS,
  // The status line already states the hold; only the spent-period fact follows.
  hourly_budget: PLAN_STATE_HOURLY_BUDGET_SPENT,
  shortfall: 'Peak demand target may be exceeded',
  swap_pending: 'Waiting for higher-priority device',
  swapped_out: 'Waiting for higher-priority device',
  insufficient_headroom: STARVATION_WAITING_FOR_POWER_COPY,
  cooldown: 'Waiting before retrying',
  restore_throttled: RESTORE_THROTTLED_REASON_LABEL,
  activation_backoff: TIMED_REASON_LABELS[PLAN_REASON_CODES.activationBackoff],
  inactive: 'No active service block',
  keep: 'No active service block',
  restore: TIMED_REASON_LABELS[PLAN_REASON_CODES.restorePending],
  suppression_none: 'No active service block',
  invalid_observation: 'Observation invalid',
  sample_gap: 'Fresh observation missing',
  deferred_objective_avoid: PLAN_STATE_DEFERRED_OBJECTIVE_AVOID_STATUS,
  deferred_objective_departure: 'Waiting for departure charging',
  deferred_objective_satisfied: PLAN_STATE_DEFERRED_OBJECTIVE_SATISFIED_STATUS,
  deferred_objective_battery_discharge: PLAN_STATE_DEFERRED_OBJECTIVE_BATTERY_DISCHARGE_STATUS,
  deferred_objective_waiting_for_plan: PLAN_STATE_DEFERRED_OBJECTIVE_WAITING_FOR_PLAN_STATUS,
  awaiting_solar_surplus: PLAN_STATE_AWAITING_SOLAR_SURPLUS_STATUS,
  awaiting_pels_start: PLAN_STATE_AWAITING_PELS_START_STATUS,
  reserved_for_start: PLAN_STATE_RESERVED_FOR_START_STATUS,
  unknown_suppression_reason: 'Service reason unknown',
};

const formatStarvationReason = (value: StarvationReason | null): string => (
  value ? STARVATION_REASON_LABELS[value] : 'None'
);

const formatStarvationContext = (starvation: DeviceDiagnosticsStarvationSummary): string | null => {
  if (starvation.starvationPauseReason) return formatStarvationReason(starvation.starvationPauseReason);
  if (starvation.starvationCause) return formatStarvationReason(starvation.starvationCause);
  return null;
};

// A temperature device shows its temperature against its target; a charger
// shows only its target battery level, because PELS measures the car against
// it without carrying the level here.
const resolveStarvationTargetMetric = (
  starvation: DeviceDiagnosticsStarvationSummary,
): { label: string; value: string } | null => {
  const target = starvation.intendedTarget;
  if (target?.kind === 'ev_soc') {
    return { label: 'Target battery level', value: formatStarvationTarget(target) };
  }
  if (starvation.currentTemperatureC === null && target === null) return null;
  const value = starvation.currentTemperatureC === null || target === null
    ? 'Unavailable'
    : `${starvation.currentTemperatureC.toFixed(1)} °C / ${target.targetTemperatureC.toFixed(1)} °C`;
  return { label: 'Temperature / target', value };
};

const formatCurrentStarvationStatus = (params: {
  isStarved: boolean;
  starvedMs: number;
}): string => {
  const duration = formatStarvationDuration(params.starvedMs);
  if (params.isStarved) {
    return params.starvedMs > 0 ? `Held back for ${duration}` : 'Held back';
  }
  return 'Not held back';
};

const createDiagnosticsMetric = (label: string, value: string) => {
  const row = document.createElement('div');
  const dt = document.createElement('dt');
  const dd = document.createElement('dd');
  dt.textContent = label;
  dd.textContent = value;
  row.append(dt, dd);
  return row;
};

const renderDeviceDiagnosticsEmpty = (statusText: string) => {
  if (deviceDetailDiagnosticsStatus) {
    deviceDetailDiagnosticsStatus.textContent = statusText;
  }
  if (deviceDetailDiagnosticsCards) {
    deviceDetailDiagnosticsCards.innerHTML = '';
  }
};

const renderDeviceDiagnosticsSummary = (summary: DeviceDiagnosticsSummary | undefined) => {
  if (!summary) {
    renderDeviceDiagnosticsEmpty('No diagnostics recorded yet.');
    return;
  }
  const { starvation } = summary;
  const starvationStatus = formatCurrentStarvationStatus({
    isStarved: starvation.isStarved,
    starvedMs: starvation.starvedAccumulatedMs,
  });
  const starvationContext = formatStarvationContext(starvation);
  if (deviceDetailDiagnosticsStatus) {
    // "Restart backoff", not "penalty": the counter tracks the failed-restart
    // backoff ladder, and "penalty" read as PELS punishing the device.
    deviceDetailDiagnosticsStatus.textContent = [
      `Restart backoff level: ${summary.currentPenaltyLevel}.`,
      `Status: ${starvationStatus}${starvationContext ? ` — ${starvationContext}` : ''}.`,
    ].join(' ');
  }
  if (!deviceDetailDiagnosticsCards) return;

  deviceDetailDiagnosticsCards.innerHTML = '';
  (Object.keys(DIAGNOSTICS_WINDOW_LABELS) as DeviceDiagnosticsWindowKey[]).forEach((windowKey) => {
    const windowSummary = summary.windows[windowKey];
    const restoreToSetbackLabel = [
      formatCycleDuration(windowSummary.avgRestoreToSetbackMs),
      formatCycleDuration(windowSummary.minRestoreToSetbackMs),
    ].join(' / ');

    const card = document.createElement('section');
    card.className = 'pels-surface-card detail-diagnostics-card';

    const title = document.createElement('h4');
    title.textContent = DIAGNOSTICS_WINDOW_LABELS[windowKey];

    const list = document.createElement('dl');
    list.className = 'detail-diagnostics-list';
    list.append(
      createDiagnosticsMetric('Time not served', formatHours(windowSummary.unmetDemandMs)),
      createDiagnosticsMetric('Time away from target', formatHours(windowSummary.targetDeficitMs)),
      createDiagnosticsMetric('Available power wait', formatHours(windowSummary.blockedByHeadroomMs)),
      createDiagnosticsMetric('Retry wait', formatHours(windowSummary.blockedByCooldownBackoffMs)),
      createDiagnosticsMetric('Failed activations', `${windowSummary.failedActivationCount}`),
      createDiagnosticsMetric('Limited → resumed (avg)', formatCycleDuration(windowSummary.avgShedToRestoreMs)),
      createDiagnosticsMetric('Resumed → limited (avg / shortest)', restoreToSetbackLabel),
      createDiagnosticsMetric(
        'Restart backoff',
        `Highest level ${windowSummary.maxPenaltyLevelSeen} · raised ${windowSummary.penaltyBumpCount}×`,
      ),
    );
    card.append(title, list);
    deviceDetailDiagnosticsCards.appendChild(card);
  });

  const starvationCard = document.createElement('section');
  starvationCard.className = 'pels-surface-card detail-diagnostics-card';

  const starvationTitle = document.createElement('h4');
  starvationTitle.textContent = 'Held-back details';

  const starvationList = document.createElement('dl');
  starvationList.className = 'detail-diagnostics-list';
  starvationList.append(
    createDiagnosticsMetric('State', starvationStatus),
    createDiagnosticsMetric('Held-back time', formatStarvationDuration(starvation.starvedAccumulatedMs)),
  );
  const targetMetric = resolveStarvationTargetMetric(starvation);
  if (targetMetric) {
    starvationList.append(createDiagnosticsMetric(targetMetric.label, targetMetric.value));
  }
  starvationList.append(
    createDiagnosticsMetric(
      'Current reason',
      starvation.starvationCause
        ? formatStarvationReason(starvation.starvationCause)
        : formatStarvationReason(starvation.starvationPauseReason),
    ),
    createDiagnosticsMetric('Started', formatStarvationTimestamp(starvation.starvationEpisodeStartedAt)),
    createDiagnosticsMetric('Resumed', formatStarvationTimestamp(starvation.starvationLastResumedAt)),
  );
  starvationCard.append(starvationTitle, starvationList);
  deviceDetailDiagnosticsCards.appendChild(starvationCard);
};

export const showDeviceDetailDiagnosticsLoading = () => {
  renderDeviceDiagnosticsEmpty('Loading diagnostics…');
};

export const resetDeviceDetailDiagnosticsView = () => {
  if (deviceDetailDiagnosticsDisclosure) {
    deviceDetailDiagnosticsDisclosure.open = false;
  }
  renderDeviceDiagnosticsEmpty('');
};

export const isDeviceDetailDiagnosticsExpanded = () => deviceDetailDiagnosticsDisclosure?.open === true;

export const resetDeviceDetailDiagnosticsRequests = () => {
  diagnosticsRequestSeq += 1;
};

export const refreshDeviceDetailDiagnostics = async (deviceId: string, isCurrentDevice: () => boolean) => {
  const requestSeq = diagnosticsRequestSeq + 1;
  diagnosticsRequestSeq = requestSeq;
  // Honest not-supported state (multi-home locked decision 5): the payload is
  // the MAIN home's diagnostics recorder, which never sees a meter-area
  // device's plan — so for one, "No diagnostics recorded yet" would read as a
  // healthy device nobody is worried about. Say the truth instead, and skip
  // the fetch the answer cannot come from.
  if (isDeviceInMeterArea(deviceId)) {
    renderDeviceDiagnosticsEmpty(HOME_SCOPE_DIAGNOSTICS_NOT_MEASURED);
    return;
  }
  try {
    const payload = await getApiReadModel<SettingsUiDeviceDiagnosticsPayload>(SETTINGS_UI_DEVICE_DIAGNOSTICS_PATH);
    if (!isCurrentDevice() || diagnosticsRequestSeq !== requestSeq) return;
    renderDeviceDiagnosticsSummary(payload.diagnosticsByDeviceId[deviceId]);
  } catch (error) {
    if (!isCurrentDevice() || diagnosticsRequestSeq !== requestSeq) return;
    renderDeviceDiagnosticsEmpty('Diagnostics unavailable.');
    await logSettingsError('Failed to load device diagnostics', error, 'device detail');
  }
};
