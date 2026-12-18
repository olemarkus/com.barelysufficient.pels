import type {
  ResolvedDeferredObjectiveActivePlansV2,
  ResolvedDeferredObjectiveActivePlanV1,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveKwhPerUnitProvenanceV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  ResolvedDeferredObjectivePlanHistoryEntry,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import type {
  SettingsUiDeferredObjectivePlanHistoryPayload,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import type { TargetDeviceSnapshot } from '../../../packages/contracts/src/types';
import { formatDeliveredEnergyOfTarget } from '../../../packages/shared-domain/src/smartTaskCopy/liveDetailCopy';
import { bookingStartMs, hoursWithPlannedEnergy } from '../../../packages/shared-domain/src/deferredPlanBookedHours';
import { resolveRemainingEnergyKWh } from '../../../packages/shared-domain/src/energyQuantities';
import {
  resolveLiveRemainingEnergy,
  type LiveRemainingEnergy,
} from '../../../packages/shared-domain/src/deferredActivePlanLiveRemaining';
import { resolveActivePlanChartData } from '../../../lib/objectives/deferredObjectives/deferredActivePlanChartData';
import {
  resolveSmartTaskRowFacts,
  smartTaskScheduleNoLongerGoverns,
  type SmartTaskRowFacts,
} from '../../../packages/shared-domain/src/smartTaskRowFacts';
import {
  formatPlanHistoryDeliveryReason,
  formatPlanHistoryProgressLine,
  formatPlanHistoryReachedAtLine,
  getPlanHistoryOutcomeLabel,
  getPlanHistoryOutcomeTone,
  formatPlanHistoryPostmortem,
} from '../../../packages/shared-domain/src/deferredPlanHistory';
import {
  type DeferredPlanHistoryChartData,
  resolveHistoryDetailChartData,
} from '../../../packages/shared-domain/src/deferredPlanHistoryChartData';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import {
  formatLocalHHMM,
  formatSmartTaskDeadlineLong,
} from '../../../packages/shared-domain/src/smartTaskDeadlineFormat';
import { deadlineLabels } from '../../../packages/shared-domain/src/smartTaskCopy/deadlineLabels';
import {
  formatSmartTaskListConfidenceChipLabel,
  resolveChipConfidence,
  resolveSmartTaskLearning,
} from '../../../packages/shared-domain/src/smartTaskCopy/estimateConfidence';
import {
  resolveSmartTaskWidgetEtaVerb,
  resolveSmartTaskWidgetTargetActionVerb,
  SMART_TASK_WIDGET_TARGET_NOUN,
} from '../../../packages/shared-domain/src/smartTaskCopy/listCopy';
import {
  SMART_TASK_WIDGET_STATUS_LABELS,
  resolveSmartTaskCarLimitLine,
  type SmartTaskListStatusId,
} from '../../../packages/shared-domain/src/smartTaskCopy/listStatus';
import {
  resolveMissedHistoryCarHint,
  resolveMissedHistoryRecourse,
} from '../../../packages/shared-domain/src/smartTaskCopy/missedHistoryRecourse';
import {
  isSmartTaskPricePaused,
  resolveCurrentSmartTaskPendingReason,
  suppressesSmartTaskConfidenceChip,
} from '../../../packages/shared-domain/src/smartTaskCopy/pendingReasons';
import {
  RECOURSE_CANNOT_MEET_BUDGET,
  RECOURSE_CANNOT_MEET_DEVICE,
} from '../../../packages/shared-domain/src/smartTaskCopy/shortfallCauses';
import {
  resolveSmartTaskWidgetDetailCopy,
  SMART_TASK_WIDGET_EMPTY_HINT,
  SMART_TASK_WIDGET_EMPTY_SUBTITLE,
  SMART_TASK_WIDGET_PLAN_META_LABEL_PREFIX,
} from '../../../packages/shared-domain/src/smartTaskCopy/widgetCopy';
import { getStartOfDayInTimeZone } from '../../../packages/shared-domain/src/utils/dateUtils';
import type {
  SmartTasksWidgetEmptyPayload,
  SmartTasksWidgetEndedRow,
  SmartTasksWidgetPayload,
  SmartTasksWidgetRow,
  SmartTasksWidgetTone,
} from './smartTasksWidgetTypes';

export const ROW_CAP = 3;
// Recently-ended tasks shown below the active rows. Capped so the 220 px panel
// stays scannable and the payload bounded; newest-finalized first.
export const ENDED_ROW_CAP = 5;
// A task counts as "recently ended" when it finalized within this window.
export const ENDED_WINDOW_MS = 24 * 60 * 60 * 1000;

const STATUS_TIER: Record<SmartTaskListStatusId, number> = {
  cannot_meet: 0,
  at_risk: 1,
  unavailable: 2,
  paused_unplugged: 2,
  paused_unmanaged: 2,
  paused_temperature_hold: 2,
  paused_prices_off: 2,
  building_plan: 2,
  queued: 3,
  on_track: 3,
  device_idle: 3,
  satisfied: 99,
};

const STATUS_TONE: Record<SmartTaskListStatusId, SmartTasksWidgetTone> = {
  cannot_meet: 'danger',
  at_risk: 'warn',
  unavailable: 'warn',
  paused_unplugged: 'muted',
  paused_unmanaged: 'muted',
  paused_temperature_hold: 'muted',
  paused_prices_off: 'muted',
  building_plan: 'muted',
  queued: 'ok',
  on_track: 'ok',
  device_idle: 'muted',
  satisfied: 'ok',
};

// The widget only ever draws the `trajectory` shape; the history producer's
// `legacy_kwh` fallback (a kWh bar chart for old history entries) has no widget
// renderer. Map it to null at the boundary so `row.chart` is non-null EXACTLY
// when there's a trajectory to draw — matching the field's "null when nothing
// chartable" doc and letting the renderer skip a legacy branch.
const toWidgetChart = (chart: DeferredPlanHistoryChartData): DeferredPlanHistoryChartData | null => (
  chart.mode === 'trajectory' ? chart : null
);

const resolvePlannerEtaMs = (plan: ResolvedDeferredObjectiveActivePlanV1): number | null => {
  // The last hour the device is planned to run; a trailing 0 kWh booking promises nothing.
  const last = hoursWithPlannedEnergy(plan.latest?.hours ?? []).at(-1);
  return last === undefined ? null : last.endsAtMs;
};

const formatDurationFromHours = (hours: number): string => {
  if (!Number.isFinite(hours) || hours <= 0) return '';
  const totalMinutes = Math.max(1, Math.round(hours * 60));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
};

const formatKwh = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) return '';
  const rounded = Math.round(value * 10) / 10;
  return `${rounded.toFixed(1)} kWh`;
};

// The energy a row's meta line quotes: the latest revision's figures, brought
// forward to the live reading when the plan allows (`resolveLiveRemainingEnergy`).
// A revision lands about once an hour, so its own figures can trail delivery by
// up to an hour of charging.
type MetaEnergy = { neededKWh: number; expectedKWh: number | null };

const resolveMetaEnergy = (
  revision: DeferredObjectiveActivePlanRevisionV1,
  live: LiveRemainingEnergy | null,
): MetaEnergy => (
  live ?? { neededKWh: revision.energyNeededKWh, expectedKWh: resolveRemainingEnergyKWh(revision) }
);

const resolveDurationPart = (
  revision: DeferredObjectiveActivePlanRevisionV1,
  energy: MetaEnergy,
  live: boolean,
): string | null => {
  // The revision's own text is the same quotient at its moment; past it, only
  // the live figure is current.
  if (!live && revision.estimatedDurationText) return `≈${revision.estimatedDurationText}`;
  const speed = revision.planningSpeedKw;
  if (speed && speed > 0 && energy.neededKWh > 0) {
    const dur = formatDurationFromHours(energy.neededKWh / speed);
    return dur ? `≈${dur}` : null;
  }
  return null;
};

const resolveSpeedPart = (revision: DeferredObjectiveActivePlanRevisionV1): string | null => {
  const speed = revision.planningSpeedKw;
  if (!speed || speed <= 0) return null;
  return `${(Math.round(speed * 10) / 10).toFixed(1)} kW`;
};

const resolveEnergyPart = ({ neededKWh: needed, expectedKWh: expected }: MetaEnergy): string | null => {
  // A null expected figure collapses the range to the single needed figure,
  // as an absent `energyExpectedKWh` does on the revision itself.
  if (isFiniteNumber(expected) && expected > 0 && needed > 0 && Math.abs(expected - needed) > 0.05) {
    const low = Math.round(Math.min(expected, needed) * 10) / 10;
    const high = Math.round(Math.max(expected, needed) * 10) / 10;
    return `≈${low.toFixed(1)}–${high.toFixed(1)} kWh`;
  }
  if (needed > 0) return `≈${formatKwh(needed)}`;
  return null;
};

const formatPlanMetaLabel = (
  revision: DeferredObjectiveActivePlanRevisionV1,
  live: LiveRemainingEnergy | null,
): string | null => {
  const energy = resolveMetaEnergy(revision, live);
  const parts = [
    resolveDurationPart(revision, energy, live !== null),
    resolveSpeedPart(revision),
    resolveEnergyPart(energy),
  ].filter((part): part is string => part !== null && part !== '');
  if (parts.length === 0) return null;
  // Prefix (from shared-domain so smart-task copy stays single-sourced) names the
  // dense duration · power · energy run-on as a forward estimate; the renderer lifts
  // this line to full text contrast to match.
  return `${SMART_TASK_WIDGET_PLAN_META_LABEL_PREFIX} ${parts.join(' · ')}`;
};

const resolveConfidenceLabel = (
  provenance: DeferredObjectiveKwhPerUnitProvenanceV1 | undefined,
  statusId: SmartTaskListStatusId,
): string | null => (
  formatSmartTaskListConfidenceChipLabel(
    resolveChipConfidence(provenance),
    statusId,
    resolveSmartTaskLearning(provenance),
  )
);

export type SmartTasksWidgetInput = {
  activePlans: ResolvedDeferredObjectiveActivePlansV2 | null;
  // Finalized plan history (all devices). The "Recently ended" section is built
  // from entries that finalized within `ENDED_WINDOW_MS`. Null/absent when the
  // recorder isn't wired — the section is simply empty.
  history?: SettingsUiDeferredObjectivePlanHistoryPayload | null;
  devices: ReadonlyArray<TargetDeviceSnapshot>;
  nowMs: number;
  timeZone?: string | null;
};

const emptyPayload = (subtitle: string, hint: string | null): SmartTasksWidgetEmptyPayload => ({
  state: 'empty',
  subtitle,
  hint,
});

type Candidate = {
  row: SmartTasksWidgetRow;
  tier: number;
  etaMs: number | null;
  deadlineMs: number;
};

const compareCandidates = (a: Candidate, b: Candidate): number => {
  if (a.tier !== b.tier) return a.tier - b.tier;
  const aEta = a.etaMs ?? Number.POSITIVE_INFINITY;
  const bEta = b.etaMs ?? Number.POSITIVE_INFINITY;
  if (aEta !== bEta) return aEta - bEta;
  if (a.deadlineMs !== b.deadlineMs) return a.deadlineMs - b.deadlineMs;
  return 0;
};

// The producer-resolved copy/visibility decisions for one row, split out of
// `buildRow` so that function stays under the complexity bar.
type RowCopy = {
  planMetaLabel: string | null;
  confidenceLabel: string | null;
  whyLabel: string | null;
  recourseHint: string | null;
};

const resolveRowCopy = (
  plan: ResolvedDeferredObjectiveActivePlanV1,
  facts: SmartTaskRowFacts,
  firstPlannedTimeLabel: string | null,
): RowCopy => {
  const { statusId } = facts;
  const pendingReason = resolveCurrentSmartTaskPendingReason(plan.diagnosticReasonCode) ?? plan.pendingReason;
  const pricePaused = isSmartTaskPricePaused(plan);
  const detail = resolveSmartTaskWidgetDetailCopy({
    statusId,
    pendingReason,
    diagnosticReasonCode: plan.diagnosticReasonCode,
    floorShortfallCause: plan.latest?.floorShortfallCause,
    ...(plan.latest?.budgetContributedToShortfall === true
      ? { budgetContributedToShortfall: true as const }
      : {}),
    firstPlannedTimeLabel,
  });
  // Suppress the receipt-flavoured plan-meta line on a failing task: the
  // diagnosis ("why" + recourse) is what the distressed visitor came for, and
  // dropping the meta keeps the 220 px detail panel from pushing the recourse
  // below the fold (asymmetric-treatment thesis, notes/smart-task-ui).
  const suppressPlanMeta = pricePaused || statusId === 'cannot_meet'
    || smartTaskScheduleNoLongerGoverns(statusId);
  // "Estimating" alongside a pending "why" line reads as two conflicting
  // blocked states; those reasons own the row. Routed through the shared
  // resolver so a record with no `pendingReason` is judged by the same rule the
  // copy above used — comparing the raw field here let the two disagree.
  const suppressConfidence = pricePaused || smartTaskScheduleNoLongerGoverns(statusId)
    || (statusId === 'building_plan' && suppressesSmartTaskConfidenceChip(pendingReason));
  const plannedMetaLabel = suppressPlanMeta || !plan.latest
    ? null : formatPlanMetaLabel(plan.latest, resolveLiveRemainingEnergy(plan, facts.currentValue));
  return {
    planMetaLabel: statusId === 'device_idle' && plan.objectiveKind === 'energy'
      ? formatDeliveredEnergyOfTarget(plan.deliveredKWh, plan.targetValue) : plannedMetaLabel,
    confidenceLabel: suppressConfidence
      ? null
      : resolveConfidenceLabel(plan.kwhPerUnitProvenance, statusId),
    whyLabel: detail.whyLabel,
    recourseHint: detail.recourseHint,
  };
};

const buildRow = (
  deviceId: string,
  plan: ResolvedDeferredObjectiveActivePlanV1,
  device: TargetDeviceSnapshot | undefined,
  facts: SmartTaskRowFacts,
  nowMs: number,
  timeZone: string | null,
): SmartTasksWidgetRow => {
  const { statusId, firstActionAtMs, currentValue } = facts;
  const pricePaused = isSmartTaskPricePaused(plan);
  const firstPlannedTimeLabel = firstActionAtMs === null || pricePaused
    ? null : formatLocalHHMM(firstActionAtMs, timeZone);
  const copy = resolveRowCopy(plan, facts, firstPlannedTimeLabel);
  return {
    deviceId,
    deviceName: device?.name ?? plan.deviceName ?? deviceId,
    kind: plan.objectiveKind,
    unitSymbol: deadlineLabels(plan.objectiveKind).targetUnit,
    currentValue,
    targetValue: plan.targetValue,
    finishLabel: formatLocalHHMM(plan.deadlineAtMs, timeZone),
    statusLabel: SMART_TASK_WIDGET_STATUS_LABELS[statusId],
    tone: STATUS_TONE[statusId],
    etaVerb: resolveSmartTaskWidgetEtaVerb(
      pricePaused || statusId === 'cannot_meet' || smartTaskScheduleNoLongerGoverns(statusId),
    ),
    targetActionVerb: resolveSmartTaskWidgetTargetActionVerb(plan.objectiveKind),
    targetNoun: SMART_TASK_WIDGET_TARGET_NOUN,
    deadlineLongLabel: formatSmartTaskDeadlineLong(plan.deadlineAtMs, nowMs, timeZone),
    planMetaLabel: copy.planMetaLabel,
    confidenceLabel: copy.confidenceLabel,
    // A row the detail copy has no "why" for still says where the car's own
    // reported limit stops the task ("Car stops at 70%"), as the list card does.
    whyLabel: copy.whyLabel ?? resolveSmartTaskCarLimitLine(statusId, facts.carChargeLimit),
    recourseHint: copy.recourseHint,
    // A committed plan may still carry a cached trajectory after the device left
    // the planned set. Suppress it: those hours no longer govern.
    chart: pricePaused || smartTaskScheduleNoLongerGoverns(statusId)
      ? null
      : resolveActivePlanChartData(plan, { nowMs, currentValue }),
  };
};

const showActivePlan = (plan: ResolvedDeferredObjectiveActivePlanV1, nowMs: number): boolean => (
  plan.liveCompletion.kind !== 'device_idle' || plan.deadlineAtMs > nowMs
);

const buildCandidate = (
  deviceId: string,
  plan: ResolvedDeferredObjectiveActivePlanV1,
  device: TargetDeviceSnapshot | undefined,
  nowMs: number,
  timeZone: string | null,
): Candidate | null => {
  if (!showActivePlan(plan, nowMs)) return null;
  const facts = resolveSmartTaskRowFacts(plan, device, nowMs);
  if (facts.statusId === 'satisfied') return null;
  const row = buildRow(deviceId, plan, device, facts, nowMs, timeZone);
  return {
    row,
    tier: STATUS_TIER[facts.statusId],
    etaMs: smartTaskScheduleNoLongerGoverns(facts.statusId) ? null : resolvePlannerEtaMs(plan),
    deadlineMs: plan.deadlineAtMs,
  };
};

const resolveEndedTarget = (entry: ResolvedDeferredObjectivePlanHistoryEntry): number | null => (
  // Target is resolved to a single unit-agnostic value on the producer boundary;
  // `objectiveKind` only picks the display unit symbol downstream.
  isFiniteNumber(entry.targetValue) ? entry.targetValue : null
);

// Use the shared recorded-cause recourse; the widget adds its compact hint. A
// run the car held back has no PELS recourse, only the car-side action.
const resolveEndedRecourse = (entry: ResolvedDeferredObjectivePlanHistoryEntry): string | null => {
  const recourse = resolveMissedHistoryRecourse(entry);
  if (recourse === null) return resolveMissedHistoryCarHint(entry);
  return recourse.targetTab === 'budget' ? RECOURSE_CANNOT_MEET_BUDGET : RECOURSE_CANNOT_MEET_DEVICE;
};

// A run met at the car's own reported limit below its target names that limit,
// so "Met" under an 80% target that ended at 70% does not read as a mistake.
const resolveCarLimitMetReason = (
  entry: ResolvedDeferredObjectivePlanHistoryEntry,
  timeZone: string | null,
): string | null => (
  entry.outcome === 'met' && entry.metReason === 'observed_limit'
    ? formatPlanHistoryPostmortem(entry, timeZone ?? 'UTC').sentence : null
);

const buildEndedRow = (
  entry: ResolvedDeferredObjectivePlanHistoryEntry,
  devicesById: Map<string, TargetDeviceSnapshot>,
  nowMs: number,
  timeZone: string | null,
): SmartTasksWidgetEndedRow | null => {
  const targetValue = resolveEndedTarget(entry);
  if (targetValue === null) return null;
  return {
    id: entry.id,
    deviceId: entry.deviceId,
    deviceName: devicesById.get(entry.deviceId)?.name ?? entry.deviceName ?? entry.deviceId,
    unitSymbol: deadlineLabels(entry.objectiveKind).targetUnit,
    targetValue,
    targetActionVerb: resolveSmartTaskWidgetTargetActionVerb(entry.objectiveKind),
    outcomeLabel: getPlanHistoryOutcomeLabel(entry.outcome),
    // The history tone vocabulary ('ok' | 'warn' | 'muted') is a subset of the
    // widget tone union, so it maps straight through with no 'danger' case.
    outcomeTone: getPlanHistoryOutcomeTone(entry.outcome),
    finishedLabel: formatSmartTaskDeadlineLong(entry.finalizedAtMs, nowMs, timeZone),
    // Canonical history copy — same helpers the settings-UI history list/detail
    // use, so wording stays single-sourced.
    progressLabel: formatPlanHistoryProgressLine(entry),
    reachedAtLabel: formatPlanHistoryReachedAtLine(entry, timeZone ?? 'UTC'),
    whyLabel: formatPlanHistoryDeliveryReason(entry) ?? resolveCarLimitMetReason(entry, timeZone),
    recourseHint: resolveEndedRecourse(entry),
    chart: toWidgetChart(resolveHistoryDetailChartData(entry)),
  };
};

// Collect tasks that finalized within `ENDED_WINDOW_MS` across all devices,
// newest-finalized first, capped at `ENDED_ROW_CAP`. The history payload is
// already sorted newest-first per device, but entries from different devices
// must be re-merged, so we sort the flattened list explicitly.
const buildEndedRows = (
  history: SettingsUiDeferredObjectivePlanHistoryPayload | null | undefined,
  devicesById: Map<string, TargetDeviceSnapshot>,
  nowMs: number,
  timeZone: string | null,
): SmartTasksWidgetEndedRow[] => {
  const byDevice = history?.entriesByDeviceId;
  if (!byDevice) return [];
  const cutoffMs = nowMs - ENDED_WINDOW_MS;
  const recent = Object.values(byDevice)
    .flat()
    .filter((entry) => isFiniteNumber(entry.finalizedAtMs)
      && entry.finalizedAtMs >= cutoffMs
      && entry.finalizedAtMs <= nowMs);
  // Filter unrenderable entries (null target) BEFORE the cap so a junk entry in
  // the newest slots can't displace a valid older row out of the capped list.
  return [...recent]
    .sort((a, b) => b.finalizedAtMs - a.finalizedAtMs)
    .map((entry) => buildEndedRow(entry, devicesById, nowMs, timeZone))
    .filter((row): row is SmartTasksWidgetEndedRow => row !== null)
    .slice(0, ENDED_ROW_CAP);
};

export const buildSmartTasksWidgetPayload = (input: SmartTasksWidgetInput): SmartTasksWidgetPayload => {
  const devicesById = new Map<string, TargetDeviceSnapshot>(
    input.devices.map((device) => [device.id, device]),
  );
  const timeZone = input.timeZone ?? null;
  const endedRows = buildEndedRows(input.history, devicesById, input.nowMs, timeZone);

  const plans = input.activePlans?.plansByDeviceId;
  const candidates = plans
    ? Object.entries(plans)
      .map(([deviceId, plan]) => buildCandidate(deviceId, plan, devicesById.get(deviceId), input.nowMs, timeZone))
      .filter((candidate): candidate is Candidate => candidate !== null)
    : [];

  // Empty only when there is nothing to show in EITHER section.
  if (candidates.length === 0 && endedRows.length === 0) {
    return emptyPayload(SMART_TASK_WIDGET_EMPTY_SUBTITLE, SMART_TASK_WIDGET_EMPTY_HINT);
  }

  const sorted = [...candidates].sort(compareCandidates);
  const top = sorted.slice(0, ROW_CAP);
  const overflowCount = Math.max(0, sorted.length - top.length);

  return {
    state: 'ready',
    rows: top.map((candidate) => candidate.row),
    overflowCount,
    endedRows,
  };
};

/**
 * One device's smart task as the device widget shows it: the running task's
 * row and when its next planned run starts, and the newest task that ended
 * today (local day), so the tile still answers "did it work?" the morning after.
 * The same rows the list renders, so the two widgets word a task identically.
 */
// Where a running task is in its booked hours: inside one now, waiting for the
// next one, or past its last.
export type SmartTaskRunTiming =
  | { kind: 'running_now' }
  | { kind: 'next'; startsAtMs: number }
  | { kind: 'none_ahead' };

export type SmartTaskDeviceView = {
  // The device's open task, satisfied ones included: a task that reached its
  // goal still governs the device until its deadline.
  active: { row: SmartTasksWidgetRow; statusId: SmartTaskListStatusId; run: SmartTaskRunTiming } | null;
  endedToday: SmartTasksWidgetEndedRow | null;
};

// The settled booking bounds decide whether the task is scheduled now.
const resolveRunTiming = (plan: ResolvedDeferredObjectiveActivePlanV1, nowMs: number): SmartTaskRunTiming => {
  if (isSmartTaskPricePaused(plan)) return { kind: 'none_ahead' };
  const booked = hoursWithPlannedEnergy(plan.latest?.hours ?? []);
  if (booked.some((hour) => bookingStartMs(hour) <= nowMs && nowMs < hour.endsAtMs)) {
    return { kind: 'running_now' };
  }
  const next = booked
    .filter((hour) => hour.startsAtMs > nowMs)
    .reduce<number | null>((earliest, hour) => (
      earliest === null || hour.startsAtMs < earliest ? hour.startsAtMs : earliest
    ), null);
  return next === null ? { kind: 'none_ahead' } : { kind: 'next', startsAtMs: next };
};

export const buildSmartTaskDeviceView = (
  input: SmartTasksWidgetInput,
  deviceId: string,
): SmartTaskDeviceView => {
  const devicesById = new Map<string, TargetDeviceSnapshot>(
    input.devices.map((device) => [device.id, device]),
  );
  const timeZone = input.timeZone ?? null;
  const savedPlan = input.activePlans?.plansByDeviceId?.[deviceId];
  const plan = savedPlan && showActivePlan(savedPlan, input.nowMs) ? savedPlan : null;
  const device = devicesById.get(deviceId);
  const facts = plan ? resolveSmartTaskRowFacts(plan, device, input.nowMs) : null;
  const active: SmartTaskDeviceView['active'] = plan && facts
    ? {
      row: buildRow(deviceId, plan, device, facts, input.nowMs, timeZone),
      statusId: facts.statusId,
      run: smartTaskScheduleNoLongerGoverns(facts.statusId)
        ? { kind: 'none_ahead' } : resolveRunTiming(plan, input.nowMs),
    }
    : null;
  const dayStartMs = getStartOfDayInTimeZone(new Date(input.nowMs), timeZone ?? 'UTC');
  const entries = input.history?.entriesByDeviceId?.[deviceId] ?? [];
  const latest = [...entries]
    .filter((entry) => isFiniteNumber(entry.finalizedAtMs)
      && entry.finalizedAtMs >= dayStartMs && entry.finalizedAtMs <= input.nowMs)
    .sort((a, b) => b.finalizedAtMs - a.finalizedAtMs)
    .map((entry) => buildEndedRow(entry, devicesById, input.nowMs, timeZone))
    .find((row): row is SmartTasksWidgetEndedRow => row !== null);
  return { active, endedToday: latest ?? null };
};
