import { formatCarLimitReachedStatus } from './carChargeLimitCopy';
import {
  PLAN_REASON_CODES,
  type DeviceReason,
} from './planReasonSemanticsCore';
import {
  PLAN_STATE_AWAITING_BATTERY_LEVEL_STATUS,
  PLAN_STATE_AWAITING_PELS_START_STATUS,
  PLAN_STATE_AWAITING_SOLAR_SURPLUS_STATUS,
  formatAwaitingSolarSurplusNeedStatus,
  PLAN_STATE_EXTERNAL_OFF_HOLD_STATUS,
  PLAN_STATE_DAILY_BUDGET_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_AVOID_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_SATISFIED_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_BATTERY_DISCHARGE_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_WAITING_FOR_PLAN_STATUS,
  PLAN_STATE_CAPACITY_STATUS,
  PLAN_STATE_GRID_IMPORT_STATUS,
  PLAN_STATE_HOURLY_BUDGET_EXHAUSTED_STATUS,
  PLAN_STATE_HOUR_ENDING_STATUS,
  PLAN_STATE_METER_SILENT_STATUS,
  formatChargeTargetReachedStatus,
  formatReservedForStartStatus,
} from './planStateLabels';
import { resolveCommandabilityNextStep } from './commandableNowReason';
import { formatStepDisplayLabel } from './steppedStepLabel';
import { POWER_LIMIT_NAME } from './powerLimitNames';
import { formatGridImportTargetKw } from './settings/powerLimits';

// The two reasons that still carry free text. The five ceiling/hold codes that
// used to sit here (`hourlyBudget`, `dailyBudget`, `capacity`,
// `deferredObjectiveAvoid`, `awaitingSolarSurplus`) lost their `detail` slot:
// every producer passed `null`, so their text is fixed and they now render from
// the static group below.
type DetailReason = Extract<
  DeviceReason,
  | { code: typeof PLAN_REASON_CODES.keep }
  | { code: typeof PLAN_REASON_CODES.inactive }
>;

type TimedReason = Extract<
  DeviceReason,
  | { code: typeof PLAN_REASON_CODES.cooldownShedding }
  | { code: typeof PLAN_REASON_CODES.cooldownRestore }
  | { code: typeof PLAN_REASON_CODES.meterSettling }
  | { code: typeof PLAN_REASON_CODES.activationBackoff }
  | { code: typeof PLAN_REASON_CODES.restorePending }
>;

// Reasons whose whole text is fixed by the code. `dailyBudget`/`capacity`/`shortfall` still
// carry the per-cycle `shortfallKw`/`reserveHolderName` annotations, but neither
// appears in this text — the card ladder reads them directly
// (`planCardReasonLine.ts`).
type StaticReason = Extract<
  DeviceReason,
  | { code: typeof PLAN_REASON_CODES.restoreThrottled }
  | { code: typeof PLAN_REASON_CODES.waitingForOtherDevices }
  | { code: typeof PLAN_REASON_CODES.externalOffHold }
  | { code: typeof PLAN_REASON_CODES.neutralStartupHold }
  | { code: typeof PLAN_REASON_CODES.startupStabilization }
  | { code: typeof PLAN_REASON_CODES.capacityControlOff }
  | { code: typeof PLAN_REASON_CODES.hourlyBudget }
  | { code: typeof PLAN_REASON_CODES.endOfHourDrain }
  | { code: typeof PLAN_REASON_CODES.dailyBudget }
  | { code: typeof PLAN_REASON_CODES.gridImport }
  | { code: typeof PLAN_REASON_CODES.capacity }
  | { code: typeof PLAN_REASON_CODES.shortfall }
  | { code: typeof PLAN_REASON_CODES.meterSilent }
  | { code: typeof PLAN_REASON_CODES.meterSilentHold }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveAvoid }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveDeparture }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveSatisfied }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveBatteryDischarge }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveWaitingForPlan }
  | { code: typeof PLAN_REASON_CODES.awaitingPelsStart }
  | { code: typeof PLAN_REASON_CODES.awaitingBatteryLevel }
  | { code: typeof PLAN_REASON_CODES.carCurrentRangeUnavailable }
>;

export const formatPhaseLimitStatus = (phase: string): string => `Waiting for room on ${phase}`;

function formatSignedKw(value: number, digits: number): string {
  const factor = 10 ** digits;
  const epsilonAdjusted = value >= 0 ? value + Number.EPSILON : value - Number.EPSILON;
  return (Math.round(epsilonAdjusted * factor) / factor).toFixed(digits);
}

function formatRemainingSec(remainingSec: number): number {
  return Math.max(0, Math.trunc(remainingSec));
}

const STATIC_REASON_CODES = new Set<string>([
  PLAN_REASON_CODES.restoreThrottled,
  PLAN_REASON_CODES.waitingForOtherDevices,
  PLAN_REASON_CODES.externalOffHold,
  PLAN_REASON_CODES.neutralStartupHold,
  PLAN_REASON_CODES.startupStabilization,
  PLAN_REASON_CODES.capacityControlOff,
  PLAN_REASON_CODES.hourlyBudget,
  PLAN_REASON_CODES.endOfHourDrain,
  PLAN_REASON_CODES.dailyBudget,
  PLAN_REASON_CODES.gridImport,
  PLAN_REASON_CODES.capacity,
  PLAN_REASON_CODES.shortfall,
  PLAN_REASON_CODES.meterSilent,
  PLAN_REASON_CODES.meterSilentHold,
  PLAN_REASON_CODES.deferredObjectiveAvoid,
  PLAN_REASON_CODES.deferredObjectiveDeparture,
  PLAN_REASON_CODES.deferredObjectiveSatisfied,
  PLAN_REASON_CODES.deferredObjectiveBatteryDischarge,
  PLAN_REASON_CODES.deferredObjectiveWaitingForPlan,
  PLAN_REASON_CODES.awaitingPelsStart,
  PLAN_REASON_CODES.awaitingBatteryLevel,
  PLAN_REASON_CODES.carCurrentRangeUnavailable,
]);

function isStaticReason(reason: DeviceReason): reason is StaticReason {
  return STATIC_REASON_CODES.has(reason.code);
}

const STATIC_REASON_TEXT: Record<StaticReason['code'], string> = {
  [PLAN_REASON_CODES.restoreThrottled]: 'restore throttled',
  [PLAN_REASON_CODES.waitingForOtherDevices]: 'waiting for other devices to recover',
  [PLAN_REASON_CODES.externalOffHold]: 'staying off until turned on again',
  [PLAN_REASON_CODES.neutralStartupHold]: 'left off',
  [PLAN_REASON_CODES.startupStabilization]: 'startup stabilization',
  [PLAN_REASON_CODES.capacityControlOff]: 'capacity control off',
  [PLAN_REASON_CODES.hourlyBudget]: 'shed due to capacity-period budget',
  [PLAN_REASON_CODES.endOfHourDrain]: 'held for the end-of-hour drain',
  [PLAN_REASON_CODES.dailyBudget]: 'shed due to daily budget',
  [PLAN_REASON_CODES.gridImport]: 'shed due to grid import limit',
  [PLAN_REASON_CODES.capacity]: 'shed due to capacity',
  [PLAN_REASON_CODES.shortfall]: 'shortfall',
  [PLAN_REASON_CODES.meterSilent]: 'shed while the meter is silent',
  [PLAN_REASON_CODES.meterSilentHold]: 'left as is while the meter is silent',
  [PLAN_REASON_CODES.deferredObjectiveAvoid]: 'waiting for cheaper hours',
  [PLAN_REASON_CODES.deferredObjectiveDeparture]: 'waiting for departure charging',
  [PLAN_REASON_CODES.deferredObjectiveWaitingForPlan]: 'waiting for a plan',
  [PLAN_REASON_CODES.deferredObjectiveSatisfied]: 'smart task reached its target',
  [PLAN_REASON_CODES.deferredObjectiveBatteryDischarge]: 'home battery supplying power',
  [PLAN_REASON_CODES.awaitingPelsStart]: 'waiting for a smart task to start it',
  [PLAN_REASON_CODES.awaitingBatteryLevel]: 'waiting for battery level',
  [PLAN_REASON_CODES.carCurrentRangeUnavailable]: 'no charging level within car current limits',
};

function formatStaticReason(reason: StaticReason): string {
  return STATIC_REASON_TEXT[reason.code];
}

function isDetailReason(reason: DeviceReason): reason is DetailReason {
  return reason.code === PLAN_REASON_CODES.keep
    || reason.code === PLAN_REASON_CODES.inactive;
}

function formatDetailReason(reason: DetailReason): string {
  switch (reason.code) {
    case PLAN_REASON_CODES.keep:
      return reason.detail ? `keep (${reason.detail})` : 'keep';
    case PLAN_REASON_CODES.inactive:
      return `inactive (${reason.detail})`;
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function isTimedReason(reason: DeviceReason): reason is TimedReason {
  return reason.code === PLAN_REASON_CODES.cooldownShedding
    || reason.code === PLAN_REASON_CODES.cooldownRestore
    || reason.code === PLAN_REASON_CODES.meterSettling
    || reason.code === PLAN_REASON_CODES.activationBackoff
    || reason.code === PLAN_REASON_CODES.restorePending;
}

function formatTimedReason(reason: TimedReason): string {
  if (reason.remainingSec === undefined) return 'meter settling';
  const remainingSec = formatRemainingSec(reason.remainingSec);
  switch (reason.code) {
    case PLAN_REASON_CODES.cooldownShedding:
      return `cooldown (shedding, ${remainingSec}s remaining)`;
    case PLAN_REASON_CODES.cooldownRestore:
      return `cooldown (restore, ${remainingSec}s remaining)`;
    case PLAN_REASON_CODES.meterSettling:
      return `meter settling (${remainingSec}s remaining)`;
    case PLAN_REASON_CODES.activationBackoff:
      return `activation backoff (${remainingSec}s remaining)`;
    case PLAN_REASON_CODES.restorePending:
      return `restore pending (${remainingSec}s remaining)`;
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function formatRestoreNeed(reason: Extract<DeviceReason, { code: typeof PLAN_REASON_CODES.restoreNeed }>): string {
  return `restore ${reason.fromTarget} -> ${reason.toTarget} (need ${formatSignedKw(reason.needKw, 2)}kW)`;
}

function formatNeedSummary(
  reason: Extract<DeviceReason, { code: typeof PLAN_REASON_CODES.insufficientHeadroom }>,
): string {
  const penaltyExtraKw = reason.penaltyExtraKw ?? 0;
  if (penaltyExtraKw > 0) {
    const baseNeedKw = reason.needKw - penaltyExtraKw;
    return `effective need ${formatSignedKw(reason.needKw, 2)}kW `
      + `(base ${formatSignedKw(baseNeedKw, 2)}kW + penalty ${formatSignedKw(penaltyExtraKw, 2)}kW)`;
  }
  return `need ${formatSignedKw(reason.needKw, 2)}kW`;
}

// Null only when the swap path was not in play at all — both fields are set
// together by `buildRestoreHeadroomReason`'s swap callers.
function formatEffectiveSummary(
  reason: Extract<DeviceReason, { code: typeof PLAN_REASON_CODES.insufficientHeadroom }>,
): string | null {
  if (reason.effectiveAvailableKw === null || reason.swapReserveKw === null) return null;
  return `effective ${formatSignedKw(reason.effectiveAvailableKw, 2)}kW after `
    + `${formatSignedKw(reason.swapReserveKw, 2)}kW swap reserve`;
}

function formatInsufficientHeadroom(
  reason: Extract<DeviceReason, { code: typeof PLAN_REASON_CODES.insufficientHeadroom }>,
): string {
  const prefix = 'insufficient headroom to restore';
  const needSummary = formatNeedSummary(reason);
  const availableSummary = `available ${formatSignedKw(reason.availableKw, 2)}kW`;
  const effectiveSummary = formatEffectiveSummary(reason);

  // Two forms, and there is no third. Admission fails exactly when the margin is
  // negative, and every producer builds `admissionMarginKw` off the same figure it puts
  // in `availableKw` (or in `effectiveAvailableKw` on the swap path) — so a
  // rejection always has one of these two short of the need.
  //
  // There used to be an `after reserves` form for the window where raw
  // availability cleared the need but a flat 0.25 kW reserve and a 0.25 kW floor
  // still refused admission. That window closed with those constants; the branch
  // became unreachable from every producer, and the only tests still exercising
  // it were feeding hand-built payloads no producer can emit.
  if (effectiveSummary && reason.effectiveAvailableKw !== null && reason.effectiveAvailableKw < reason.needKw) {
    return `${prefix} (${needSummary}, ${availableSummary}, ${effectiveSummary})`;
  }
  return `${prefix} (${needSummary}, ${availableSummary})`;
}

// The three reasons whose whole payload is "who is this for": swap source, swap target, and a
// startup reservation. Grouped so each formatter handles them in one branch instead of three
// switch cases — same shape as the isStaticReason / isDetailReason / isTimedReason groups above.
// Only `swapPending` still admits a missing name — a swap whose target has not
// been resolved yet is a real, load-bearing state (`executableTargetProjection`,
// `planDecisionSemantics`). `swappedOut` and `reservedForStart` always name a
// device, so their fallbacks are gone.
type TargetNameReason = Extract<
  DeviceReason,
  | { code: typeof PLAN_REASON_CODES.swapPending }
  | { code: typeof PLAN_REASON_CODES.swappedOut }
  | { code: typeof PLAN_REASON_CODES.reservedForStart }
>;

const TARGET_NAME_REASON_CODES = new Set<string>([
  PLAN_REASON_CODES.swapPending,
  PLAN_REASON_CODES.swappedOut,
  PLAN_REASON_CODES.reservedForStart,
]);

const isTargetNameReason = (reason: DeviceReason): reason is TargetNameReason => (
  TARGET_NAME_REASON_CODES.has(reason.code)
);

function formatTargetNameReason(reason: TargetNameReason): string {
  switch (reason.code) {
    case PLAN_REASON_CODES.swapPending:
      return reason.targetName ? `swap pending (${reason.targetName})` : 'swap pending';
    case PLAN_REASON_CODES.reservedForStart:
      return `startup power reserved for ${reason.targetName}`;
    default:
      return `swapped out for ${reason.targetName}`;
  }
}

function formatTargetNameReasonUserFacing(reason: TargetNameReason): string {
  switch (reason.code) {
    case PLAN_REASON_CODES.swapPending:
      return reason.targetName
        ? `Making room for higher-priority device (${reason.targetName})`
        : 'Making room for higher-priority device';
    case PLAN_REASON_CODES.reservedForStart:
      // Shared with the card ladder's `reserveHolderName` branch — same situation,
      // same sentence (`planStateLabels.ts`).
      return formatReservedForStartStatus(reason.targetName);
    default:
      return `Limited so ${reason.targetName} can run`;
  }
}

export function formatDeviceReason(reason: DeviceReason): string {
  if (isStaticReason(reason)) return formatStaticReason(reason);
  if (isDetailReason(reason)) return formatDetailReason(reason);
  if (isTimedReason(reason)) return formatTimedReason(reason);
  if (isTargetNameReason(reason)) return formatTargetNameReason(reason);

  switch (reason.code) {
    case PLAN_REASON_CODES.restoreNeed:
      return formatRestoreNeed(reason);
    case PLAN_REASON_CODES.insufficientHeadroom:
      return formatInsufficientHeadroom(reason);
    case PLAN_REASON_CODES.shedInvariant:
      return `shed invariant: ${reason.fromStep} -> ${reason.toStep} blocked `
        + `(${reason.shedDeviceCount} device(s) shed, max step: ${reason.maxStep})`;
    case PLAN_REASON_CODES.chargeTargetReached:
      return `reached its battery target (${reason.targetPercent}%)`;
    case PLAN_REASON_CODES.carLimitReached:
      return `at the car's own charge limit (${reason.limitPercent}%)`;
    case PLAN_REASON_CODES.lastResortAboveLimit:
      return `last-resort maximum ${reason.maximumKw.toFixed(1)} kW above the ${reason.limitKw.toFixed(1)} kW `
        + `${reason.limit} ceiling`;
    case PLAN_REASON_CODES.phaseLimit:
      return `shed due to main fuse on ${reason.phase}`;
    case PLAN_REASON_CODES.awaitingSolarSurplus:
      return reason.needKw === undefined
        ? 'waiting for solar surplus'
        : `waiting for solar surplus (need ${reason.needKw.toFixed(1)} kW)`;
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

// ─── User-facing reason text ─────────────────────────────────────────────────
//
// `formatDeviceReason` above is the diagnostic/log format. The helpers below
// produce user-facing text per `notes/ui-terminology.md`. They never expose
// internal planner terms (`shed`, `restore`, `headroom`, `shortfall`,
// `backoff`, `invariant`, `soft limit`). `insufficientHeadroom` renders the
// admission-accurate `N kW more needed` (see `resolveRestoreShortfallKw`), never
// a need/available pair: that pair reads as if freeing the difference would
// resume the device, which understates the real gate by the reserve stack.

function normalizeDetailSentence(detail: string): string {
  return detail.length > 0 ? `${detail.charAt(0).toUpperCase()}${detail.slice(1)}` : detail;
}

const readFiniteNumber = (value: unknown): number | null => (
  typeof value === 'number' && Number.isFinite(value) ? value : null
);

// The kW a blocked restore is short by. Admission passes at `marginKw >= 0`
// (`isRestoreAdmitted`, `lib/plan/admission/reserve.ts`); the reason carries that
// resolved result as `admissionMarginKw`, including inflated need and swap
// reserves. Its negation is the gap. Other ceiling holds carry `shortfallKw`.
// Ceil to the 0.1 kW display resolution (with an epsilon guard against float
// noise like 0.799999… → 0.8). Rounding DOWN would contradict the resolver's
// contract: a true gap of 1.04 kW rendered as "1.0" invites freeing exactly
// 1.0 kW and still being 0.04 kW short. Ceiling also kills the
// "0.0 kW more needed" wart for gaps in (0.01, 0.05) — they now render 0.1.
export const ceilToDisplayKw = (gap: number): number | null => (
  gap > 0.01 ? Math.ceil(gap * 10 - 1e-9) / 10 : null
);

export function resolveRestoreShortfallKw(reason: unknown): number | null {
  if (typeof reason !== 'object' || reason === null) return null;
  const r = reason as Record<string, unknown>;
  // A hold that carries a producer-resolved shortfall wins: the producer had the
  // admission metrics this reason code no longer carries (a `dailyBudget`
  // re-attribution, a swap victim, a startup reservation). Already rounded, so
  // it is returned as-is rather than re-ceilinged.
  const carried = readFiniteNumber(r['shortfallKw']);
  if (carried !== null) return carried > 0 ? carried : null;
  if (r['code'] === PLAN_REASON_CODES.insufficientHeadroom) {
    const admissionMarginKw = readFiniteNumber(r['admissionMarginKw']);
    // Raw card helpers accept unknown values. An incomplete reason carries no
    // reliable gap; let the card use its waiting line.
    if (admissionMarginKw === null) return null;
    return ceilToDisplayKw(-admissionMarginKw);
  }
  return null;
}

const SHORTFALL_STATUS = 'Manual action needed. Peak demand may exceed your target.';

// Reads the loosely-typed `detail` slot off a `DeviceReason`-shaped value
// without an `as` cast. The snapshot boundary serialises some reason variants
// with a `detail` field (`keep`, `hourlyBudget`, `dailyBudget`,
// `sheddingActive`, `inactive`, `capacity`) and others without one; callers
// often hold the value as `unknown` after crossing the IPC boundary. This
// helper accepts `unknown`, returns `unknown`, and centralises the narrowing
// so the published contract between settings-ui and the shared-domain
// reason helpers stays typed at the boundary.
export type DeviceReasonWithDetail = { readonly detail?: unknown };
export function readDeviceReasonDetail(reason: unknown): unknown {
  if (typeof reason !== 'object' || reason === null || !('detail' in reason)) return undefined;
  return (reason as DeviceReasonWithDetail).detail;
}

// "Still drawing … kW — this still counts toward your usage" sentence used by
// the Overview device card when a held device is still drawing power — e.g. an
// EV charger that ignored the pause. Lives in shared-domain so logs and UI produce the same
// wording (`feedback_ui_text_shared_with_logs`). The `detail` slot accepts
// `unknown` because the upstream `DeviceReason.detail` field is loosely typed
// at the snapshot boundary; non-string values are dropped silently rather
// than rendered as `[object Object]`.
export function resolveReportedLoadAfterPauseText(
  currentDrawKw: number | undefined,
  reasonDetail: unknown,
  // Simulation mode: PELS never actually paused the device, so the real-mode
  // "after pause" framing would assert an action that did not happen — the
  // exact self-contradiction the simulation-honesty work exists to kill. State
  // the (real) live draw hypothetically instead, with no phantom pause.
  dryRun = false,
): string {
  const measured = typeof currentDrawKw === 'number' && Number.isFinite(currentDrawKw)
    ? currentDrawKw.toFixed(1)
    : '–';
  const detail = typeof reasonDetail === 'string' && reasonDetail.trim().length > 0
    ? reasonDetail.trim()
    : null;
  const stem = dryRun
    ? `Would still draw ${measured} kW`
    : `Still drawing ${measured} kW`;
  // Name the user consequence, not the planner internal: a device that ignores
  // the pause still counts against the household's usage this hour. Canonical
  // "counts toward your usage" vocabulary (notes/ui-terminology.md). A concrete
  // runtime-supplied detail (rare) overrides the generic consequence line. The
  // hypothetical variant carries the trailing `(simulation)` tag — with the
  // 2026-07 card grammar the reason line is the card's only hypothetical
  // carrier, so the tag keeps a scrolled card honest on its own.
  return `${stem} — ${detail ?? 'this still counts toward your usage'}${dryRun ? ' (simulation)' : ''}`;
}

// Reported-load conflict line for a "Run on solar surplus" dump load the user
// just switched on by hand while it is surplus-held: the generic
// `resolveReportedLoadAfterPauseText` ("after pause") is wrong here — a
// baseline-off dump load was never paused, and that copy would displace the
// surplus explanation exactly when the user needs it. This names what PELS is
// doing (switching it off to wait for export) so the reconcile contract reads
// coherently on the card. Shared-domain so logs and UI match.
export function resolveSurplusHoldReportedLoadText(params: {
  currentDrawKw: number | undefined;
  // Simulation mode: PELS never actually switches the dump load off, so the
  // real-mode "switching off" framing would assert an action that did not
  // happen. State it hypothetically instead (simulation-honesty rule).
  dryRun?: boolean;
}): string {
  const measured = typeof params.currentDrawKw === 'number' && Number.isFinite(params.currentDrawKw)
    ? params.currentDrawKw.toFixed(1)
    : '–';
  const action = params.dryRun ? 'would switch off' : 'switching off';
  // Trailing `(simulation)` tag on the hypothetical variant — same rule as
  // `resolveReportedLoadAfterPauseText` above.
  return `Still reporting ${measured} kW — ${action} to wait for solar surplus${params.dryRun ? ' (simulation)' : ''}`;
}

function formatRestoreNeedUserFacing(
  reason: Extract<DeviceReason, { code: typeof PLAN_REASON_CODES.restoreNeed }>,
): string {
  // A resume at the lowest step arrives with fromTarget === toTarget; "Raising
  // target low to low" is a broken sentence, so state the resume instead.
  if (reason.fromTarget === reason.toTarget) {
    return `Turning back on at ${formatStepDisplayLabel(reason.toTarget)}`;
  }
  return `Raising target ${formatStepDisplayLabel(reason.fromTarget)} to ${formatStepDisplayLabel(reason.toTarget)}`;
}

function formatInsufficientHeadroomUserFacing(
  reason: Extract<DeviceReason, { code: typeof PLAN_REASON_CODES.insufficientHeadroom }>,
): string {
  // The suffix names the admission-accurate shortfall ("1.1 kW more needed") —
  // same grammar as the card lines — not the raw need/available pair, which
  // reads as if freeing `need − available` would resume the device and
  // understates the real gate by the reserve stack (see
  // `resolveRestoreShortfallKw`).
  const shortfallKw = resolveRestoreShortfallKw(reason);
  const suffix = shortfallKw !== null ? `${shortfallKw.toFixed(1)} kW more needed` : null;
  return suffix ? `Not enough available power to resume — ${suffix}` : 'Not enough available power to resume';
}

export const TIMED_REASON_LABELS = {
  [PLAN_REASON_CODES.cooldownShedding]: 'Waiting after limiting a device',
  [PLAN_REASON_CODES.meterSettling]: 'Waiting for power meter to stabilise',
  [PLAN_REASON_CODES.activationBackoff]: 'Delaying restart after recent failed attempt',
  [PLAN_REASON_CODES.restorePending]: 'Resume pending',
} as const;

export const RESTORE_THROTTLED_REASON_LABEL = 'Delaying restart to avoid rapid cycling';

const STATIC_REASON_USER_TEXT: Record<StaticReason['code'], string> = {
  [PLAN_REASON_CODES.restoreThrottled]: RESTORE_THROTTLED_REASON_LABEL,
  [PLAN_REASON_CODES.waitingForOtherDevices]: 'Waiting to resume — other devices are ahead',
  [PLAN_REASON_CODES.externalOffHold]: PLAN_STATE_EXTERNAL_OFF_HOLD_STATUS,
  [PLAN_REASON_CODES.neutralStartupHold]: 'Left off after startup',
  [PLAN_REASON_CODES.startupStabilization]: 'Waiting after startup',
  [PLAN_REASON_CODES.capacityControlOff]: 'Power-limit control off',
  // Same strings as the card ladder (`resolveHeldCardReasonLine`) so the
  // activity log and the card cannot drift.
  [PLAN_REASON_CODES.hourlyBudget]: PLAN_STATE_HOURLY_BUDGET_EXHAUSTED_STATUS,
  [PLAN_REASON_CODES.endOfHourDrain]: PLAN_STATE_HOUR_ENDING_STATUS,
  [PLAN_REASON_CODES.dailyBudget]: PLAN_STATE_DAILY_BUDGET_STATUS,
  [PLAN_REASON_CODES.gridImport]: PLAN_STATE_GRID_IMPORT_STATUS,
  [PLAN_REASON_CODES.capacity]: PLAN_STATE_CAPACITY_STATUS,
  [PLAN_REASON_CODES.shortfall]: SHORTFALL_STATUS,
  // Same string as the card: the card ladder reaches it through this
  // formatter, so the card, device detail and the activity log agree.
  [PLAN_REASON_CODES.meterSilent]: PLAN_STATE_METER_SILENT_STATUS,
  // The same line: the device waits for a new reading before PELS plans for it
  // again. Its state word is its own (on or off), never `Limited`.
  [PLAN_REASON_CODES.meterSilentHold]: PLAN_STATE_METER_SILENT_STATUS,
  [PLAN_REASON_CODES.deferredObjectiveAvoid]: PLAN_STATE_DEFERRED_OBJECTIVE_AVOID_STATUS,
  [PLAN_REASON_CODES.deferredObjectiveDeparture]: 'Waiting for departure charging',
  [PLAN_REASON_CODES.deferredObjectiveWaitingForPlan]: PLAN_STATE_DEFERRED_OBJECTIVE_WAITING_FOR_PLAN_STATUS,
  [PLAN_REASON_CODES.deferredObjectiveSatisfied]: PLAN_STATE_DEFERRED_OBJECTIVE_SATISFIED_STATUS,
  [PLAN_REASON_CODES.deferredObjectiveBatteryDischarge]: PLAN_STATE_DEFERRED_OBJECTIVE_BATTERY_DISCHARGE_STATUS,
  // States what the device needs: a smart task to start it. A task holding the
  // device for a cheaper hour gives it that task's reason instead
  // (`getInactiveReason`), so this line covers a missing task and one that
  // cannot run. Shared with the card and device-detail diagnostics.
  [PLAN_REASON_CODES.awaitingPelsStart]: PLAN_STATE_AWAITING_PELS_START_STATUS,
  // States what the charger needs: a battery level. Shared with the card.
  [PLAN_REASON_CODES.awaitingBatteryLevel]: PLAN_STATE_AWAITING_BATTERY_LEVEL_STATUS,
  [PLAN_REASON_CODES.carCurrentRangeUnavailable]: 'No charging level is available within the current limits.',
};

function formatStaticReasonUserFacing(reason: StaticReason): string {
  return STATIC_REASON_USER_TEXT[reason.code];
}

function formatDetailReasonUserFacing(reason: DetailReason): string {
  switch (reason.code) {
    case PLAN_REASON_CODES.keep:
      return reason.detail ? normalizeDetailSentence(reason.detail) : '';
    case PLAN_REASON_CODES.inactive: {
      // Says who the device waits for, and where there is one, what to check or
      // what PELS does next: an off device with no next step reads as held by PELS.
      const nextStep = resolveCommandabilityNextStep(reason.detail);
      return nextStep === null ? `Off for now (${reason.detail})` : `Off for now (${reason.detail}). ${nextStep}`;
    }
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function formatTimedReasonUserFacing(reason: TimedReason): string {
  if (reason.remainingSec === undefined) {
    return 'Waiting for a new power reading';
  }
  if (reason.code === PLAN_REASON_CODES.cooldownRestore) {
    return `Waiting to resume — ${formatRemainingSec(reason.remainingSec)}s`;
  }
  return `${TIMED_REASON_LABELS[reason.code]} (${formatRemainingSec(reason.remainingSec)}s)`;
}

// The stepped fairness rule: a stepped device may not climb above its lowest
// useful step while other devices are still held back. Until 2026-08-02 this
// read "Blocked by safety rule" — jargon, and wrong twice over: it is a fairness
// rule, not a safety one, and it named no cause the owner could act on.
//
// Two things this line must NOT say, both learned from prod:
//
//  - Not "Blocked": the invariant only refuses step *increases*. It never pushes
//    a device down, so a device running happily at its current step is not
//    blocked (prod 2026-07-25: an EV charger `Active` at 1.36 kW read as
//    blocked).
//  - Not `Limited to {maxStep}`: `maxStep` is the invariant's CAP, not where the
//    device is. Prod 2026-07-05 showed "Limited to Low" while the device ran at
//    Medium drawing 1.2 kW. The device's own step is `fromStep`, so the line
//    renders from that. The `'unknown'` guard below is CROSS-BUILD snapshot
//    compatibility only — no current producer can emit it (`selectedStepId` is
//    a required, resolved step id), but a persisted reason written by an older
//    build can still carry the literal, and rendering it would print
//    "Holding at Unknown".
//
// The remedy is also named honestly: those other devices resuming lifts this
// hold, not more available power.
function formatShedInvariantUserFacing(
  reason: Extract<DeviceReason, { code: typeof PLAN_REASON_CODES.shedInvariant }>,
): string {
  return formatSteppedFairnessHoldLine(reason.fromStep, reason.shedDeviceCount);
}

// What the fairness rule waits for, also the need clause of a held-back card's
// "Held 2 h — …" line.
export function formatSteppedFairnessNeed(limitedDeviceCount: number): string {
  const noun = limitedDeviceCount === 1 ? 'device is' : 'devices are';
  return `cannot increase while ${limitedDeviceCount} ${noun} limited`;
}

// The stepped fairness line. The live card supplies its reported level and
// recorded reasons can format the level they carried at decision time.
export function formatSteppedFairnessHoldLine(stepId: string | null, limitedDeviceCount: number): string {
  const tail = formatSteppedFairnessNeed(limitedDeviceCount);
  const currentStep = stepId === null ? '' : formatStepDisplayLabel(stepId);
  return currentStep === '' || stepId === 'unknown'
    ? `Holding — ${tail}`
    : `Holding at ${currentStep} — ${tail}`;
}

/**
 * The relay's configured maximum does not fit under the home's limit, so PELS
 * turns it on only while solar or a battery makes room. Names the two numbers
 * and the setting to change.
 */
export function formatLastResortAboveLimitStatus(
  reason: Extract<DeviceReason, { code: typeof PLAN_REASON_CODES.lastResortAboveLimit }>,
): string {
  const limit = reason.limit === 'capacity'
    ? `your peak demand target (${reason.limitKw.toFixed(1)} kW after the safety margin)`
    : `your ${POWER_LIMIT_NAME[reason.limit]} `
      + `(PELS starts reducing loads near ${formatGridImportTargetKw(reason.limitKw)})`;
  return `Maximum power ${reason.maximumKw.toFixed(1)} kW plus room for its start does not fit under ${limit}, `
    + 'so PELS turns it on only while solar or a battery makes room. Lower it under Power.';
}

export function formatDeviceReasonUserFacing(reason: DeviceReason): string {
  if (isStaticReason(reason)) return formatStaticReasonUserFacing(reason);
  if (isDetailReason(reason)) return formatDetailReasonUserFacing(reason);
  if (isTimedReason(reason)) return formatTimedReasonUserFacing(reason);
  if (isTargetNameReason(reason)) return formatTargetNameReasonUserFacing(reason);

  switch (reason.code) {
    case PLAN_REASON_CODES.restoreNeed:
      return formatRestoreNeedUserFacing(reason);
    case PLAN_REASON_CODES.insufficientHeadroom:
      return formatInsufficientHeadroomUserFacing(reason);
    case PLAN_REASON_CODES.shedInvariant:
      return formatShedInvariantUserFacing(reason);
    case PLAN_REASON_CODES.chargeTargetReached:
      return formatChargeTargetReachedStatus(reason.targetPercent);
    case PLAN_REASON_CODES.carLimitReached:
      return formatCarLimitReachedStatus(reason.limitPercent);
    case PLAN_REASON_CODES.lastResortAboveLimit:
      return formatLastResortAboveLimitStatus(reason);
    case PLAN_REASON_CODES.phaseLimit:
      return formatPhaseLimitStatus(reason.phase);
    // A tracking device names what it needs; a binary dump load has no fixed
    // floor to name and keeps the bare line.
    case PLAN_REASON_CODES.awaitingSolarSurplus:
      return reason.needKw === undefined
        ? PLAN_STATE_AWAITING_SOLAR_SURPLUS_STATUS
        : formatAwaitingSolarSurplusNeedStatus(reason.needKw);
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}
