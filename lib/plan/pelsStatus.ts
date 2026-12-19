import { isSmartTaskHoldReason } from '../planContract/planDecisionSemantics';
import { PriceLevel } from '../price/priceLevels';
import { capacityPeriodEnergyKWh } from '../../packages/shared-domain/src/settings/capacityPeriod';
import { PLAN_REASON_CODES, type DeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import {
  computeProjectedPeriodEnergyKWh,
  isProjectedOverHardCap,
} from '../../packages/shared-domain/src/hourEnergyProjection';
import type { SoftLimitSource } from '../../packages/contracts/src/settingsUi/plan';
import type { PelsLimitReason } from '../../packages/contracts/src/settingsUi/power';
import type { DevicePlan, MeteredPlanMeta, PlanMeta } from './planTypes';
import { NEUTRAL_STARTUP_HOLD_REASON } from './restore/devices';

/**
 * The live status of a home, published by its plan service into
 * `planStatusRegistry.ts` and read by the settings-UI API, the headroom widget
 * and the Insights driver. It is held in memory and nothing outside the app
 * reads it (`planStatusRegistry.ts`). The Insights driver's capabilities
 * mirror the fields named in its `STATUS_CAPABILITY_MAP`; the capability ids,
 * not these field names, are what a dashboard or a Flow sees.
 */
export type PelsStatus = {
  operatingMode?: 'price_only';
  /**
   * JSON-omitted when the plan behind this status had no measurement
   * (`powerKnown: false`): the blob carries no headroom then rather than a
   * stand-in number an automation could compare against (owner ruling
   * 2026-09-02). The same goes for the other measured figures below. Omission
   * is how this blob spells "not measured" (`totalKw` included);
   * `powerNowKw` is the one field whose `null` spelling predates that and stays.
   */
  headroomKw?: number;
  /**
   * The binding power limit (`meta.softLimitKw`): the lowest of the enabled
   * capacity pace, daily budget pace and grid import target. `null` when none
   * is enabled — a real state, not a missing figure: the headroom widget shows
   * its "power limits off" state, and the Insights driver clears
   * `pels_hourly_limit_kw` (which mirrors this field) and `pels_headroom`.
   */
  powerLimitKw: number | null;
  /** Held target only while the plan has an active capacity constraint. */
  peakDemandTargetKw?: number;
  hourlyUsageKwh?: number;
  /** Both budget readings are omitted when this plan has no daily pace. */
  dailyBudgetRemainingKwh?: number;
  dailyBudgetExceeded?: boolean;
  limitReason?: PelsLimitReason;
  capacityShortfall?: boolean;
  /**
   * `null` when Capacity limit is off: no capacity period, no threshold
   * (`resolveShortfallThresholdKw`). This and the two headroom figures below
   * are read by no PELS surface; they stay because `SettingsUiPowerStatus`
   * (`packages/contracts/src/settingsUi/power.ts`) declares them, so the settings
   * API's `ui_power` response and its `power_updated` push promise them.
   */
  shortfallBudgetThresholdKw: number | null;
  shortfallBudgetHeadroomKw?: number | null;
  hardCapHeadroomKw?: number | null;
  projectedOverHardCap?: boolean;
  /**
   * The measured draw under a second name (see `resolveMeasuredStatusFields`).
   * Not declared in `SettingsUiPowerStatus` and read by nothing in this repo:
   * it reaches the `ui_power` response and the `power_updated` push only
   * because both serve this object whole.
   */
  totalKw?: number;
  controlledKw?: number;
  uncontrolledKw?: number;
  /** Planned, funded surplus use by managed loads while the meter is reporting. */
  solarSurplusKw?: number;
  powerNowKw?: number | null;
  powerKnown?: boolean;
  priceLevel: PriceLevel;
  devicesOn: number;
  devicesOff: number;
  /**
   * Always a number on every write this app makes: a status is computed from a
   * plan, a plan exists only behind the measurement gate, and the gate implies
   * a stamped sample. (Old persisted blobs may carry `null`; readers of the
   * PERSISTED shape classify that at their own adapter.)
   */
  lastPowerUpdate: number | null;
  /**
   * The dry-run the writing home gates on, and it is effective for every home:
   * the owner's persisted intent OR a home-wide fence that holds for the whole
   * cycle. A meter area folds in its membership and source-epoch gates; Main
   * folds in the cycle-stable half of its actuation fence (torn down, ownership
   * not yet trustworthy).
   *
   * Main used to publish the persisted intent alone, so this read "active"
   * inside its boot fence window for a home that could not actuate. What stays
   * outside the field, for both homes, is the condition that can change DURING
   * an apply — a superseded plan generation — because that is resolved per
   * write at the actuator, not once per cycle.
   */
  dryRunEffective: boolean;
};

export function buildPelsStatus(
  plan: DevicePlan,
  /**
   * Producer-resolved (`PriceService.getCurrentHourPriceLevel`), including the
   * `UNKNOWN` case. This used to arrive as two raw flags plus the combined-price
   * blob, which the status then shape-checked to decide whether a level existed
   * at all — a consumer re-deriving what the price service already knew, and the
   * reason the status had to read the (uncached) price store to build at all.
   */
  priceLevel: PriceLevel,
  lastPowerUpdate: number | null,
  /**
   * The dry-run this home gates on — `getCapacityDryRun()`, which folds the
   * boot-window readiness fence into the persisted flag for EVERY home, so a
   * home that is persisted-live but not yet allowed to actuate reads Simulating
   * on its Limits card rather than Active. The main home used to pass
   * `undefined` here, which made one optional boolean carry two orthogonal
   * meanings — actuation posture AND home kind — and left main's own posture
   * flips invisible to the write-forcing that exists for that transition.
   */
  dryRunEffective: boolean,
): PelsStatus {
  const summary = summarizePlanForStatus(plan);
  if (plan.meta.operatingMode === 'price_only') {
    return { operatingMode: 'price_only', powerKnown: false, powerNowKw: null,
      powerLimitKw: null, shortfallBudgetThresholdKw: null,
      devicesOn: summary.devicesOn, devicesOff: summary.devicesOff,
      dryRunEffective, priceLevel, lastPowerUpdate: null };
  }
  const limitReason = resolveLimitReason(plan.meta, summary);
  return {
    ...resolveMeasuredStatusFields(plan.meta),
    powerLimitKw: plan.meta.softLimitKw,
    ...(plan.meta.capacitySoftLimitKw === null ? {} : { peakDemandTargetKw: plan.meta.hardCapLimitKw }),
    hourlyUsageKwh: plan.meta.hourUsedKWh,
    ...(plan.meta.dailySoftLimitKw === null ? {} : {
      dailyBudgetRemainingKwh: plan.meta.dailyBudgetRemainingKWh,
      dailyBudgetExceeded: plan.meta.dailyBudgetExceeded,
    }),
    limitReason,
    capacityShortfall: plan.meta.capacityShortfall,
    shortfallBudgetThresholdKw: plan.meta.shortfallBudgetThresholdKw,
    priceLevel,
    devicesOn: summary.devicesOn,
    devicesOff: summary.devicesOff,
    lastPowerUpdate,
    dryRunEffective,
  };
}

/**
 * The status blob's measured figures, from the meta's measured variant — the
 * one branch on the signal this writer makes. An unmeasured plan contributes
 * nothing here, so the persisted blob spells "no measurement" by JSON omission
 * (its existing convention — `totalKw` too) and never by a
 * number; `powerNowKw` keeps its published `null` spelling.
 *
 * `hardCapHeadroomKw` and `shortfallBudgetHeadroomKw`: no PELS surface reads
 * them (the headroom widget moved to `projectedOverHardCap`); they are kept
 * because the settings-UI power API contract (`SettingsUiPowerStatus`)
 * declares them.
 */
function resolveMeasuredStatusFields(
  meta: PlanMeta,
): Pick<
  PelsStatus,
  | 'powerNowKw' | 'powerKnown' | 'headroomKw' | 'shortfallBudgetHeadroomKw'
  | 'hardCapHeadroomKw' | 'controlledKw' | 'uncontrolledKw' | 'totalKw'
  | 'projectedOverHardCap' | 'solarSurplusKw'
> {
  // `powerNowKw` is the status's "measured draw or null" and `powerKnown` its
  // backward-compatible twin; the driver and the widget were built against
  // both, so both keep their published spelling.
  if (!meta.powerIsMeasured) return { powerNowKw: null, powerKnown: false };
  const projectedOverHardCap = resolveProjectedOverHardCap(meta);
  return {
    powerNowKw: meta.totalKw,
    powerKnown: true,
    // Same figure as `powerNowKw`, under the name the blob has published for a
    // meter area since R7b. No PELS surface reads it — the per-home Limits card
    // reads `powerNowKw` — and, unlike `hardCapHeadroomKw` below, the settings
    // API's contract (`SettingsUiPowerStatus`) does not declare it: it reaches
    // `ui_power` and `power_updated` only because they serve the status whole.
    // What DID change is that it used to be resolved out in `buildPelsStatus`
    // from `dryRunEffective !== undefined` — i.e. from home kind — which both
    // overloaded that boolean and published the figure on a meter area's
    // UNMEASURED plan.
    totalKw: meta.totalKw,
    // A projection FROM the reading, so it stands or falls with the reading. On
    // the silent-meter fail-closed pass `meta.totalKw` is the carried pre-outage
    // kW, and publishing a cap-trajectory verdict derived from it — beside a blob
    // that withholds every figure it was derived from — is the same stand-in an
    // automation could compare against that the omission ruling (2026-09-02)
    // keeps out, wearing a boolean instead of a number. The silence block stops
    // rebuilding after that pass, so such a verdict would sit frozen in the blob
    // for the whole outage with nothing scheduled to correct it.
    ...(projectedOverHardCap === undefined ? {} : { projectedOverHardCap }),
    headroomKw: meta.headroomKw ?? undefined,
    shortfallBudgetHeadroomKw: meta.shortfallBudgetHeadroomKw,
    hardCapHeadroomKw: meta.hardCapHeadroomKw,
    controlledKw: meta.controlledKw,
    uncontrolledKw: meta.uncontrolledKw,
    ...(meta.solarSurplusKw === undefined ? {} : { solarSurplusKw: meta.solarSurplusKw }),
  };
}

// "Above hard cap" is a trajectory judgement: the configured capacity period
// is on pace to land past the cap's energy allowance. Never derived from
// instantaneous kW vs the cap — the cap is an average tariff-step ceiling, and
// no control path treats a
// momentary excursion as a breach to correct directly (instantaneous over-cap
// only escalates plan-rebuild urgency and shortfall-detection timing — see
// `lib/plan/rebuildScheduler`, `lib/power/capacityGuard.ts`;
// `notes/ui-terminology.md` § "Hard cap is a capacity-period ceiling"). Consumed by
// the headroom widget's danger state so it reconciles with the Overview
// hero's chip, which computes the same projection and predicate live via the
// shared helpers.
function resolveProjectedOverHardCap(meta: PlanMeta): boolean | undefined {
  if (meta.capacitySoftLimitKw === null) return undefined;
  const {
    totalKw,
    usedKWh,
    minutesRemaining,
    hardCapLimitKw,
    capacityPeriodMinutes,
  } = meta;
  if (!meta.capacityPeriodCoverageComplete) return undefined;
  if (typeof totalKw !== 'number' || typeof usedKWh !== 'number'
    || typeof minutesRemaining !== 'number' || typeof hardCapLimitKw !== 'number') {
    return false;
  }
  // In Simulation mode the trajectory is the one live control would be on.
  const basis = meta.withControlOn ?? { usedKWh, drawKw: totalKw };
  const projectedKWh = computeProjectedPeriodEnergyKWh(
    basis.usedKWh,
    basis.drawKw,
    minutesRemaining,
  );
  return isProjectedOverHardCap({
    projectedKWh,
    hardCapKWh: capacityPeriodEnergyKWh(hardCapLimitKw, capacityPeriodMinutes),
  });
}

type PlanStatusSummary = {
  devicesOn: number;
  devicesOff: number;
  hasUnattributedShedDevices: boolean;
  hasHourlyReason: boolean;
  hasDailyReason: boolean;
  hasGridReason: boolean;
};

// The `|| limitSource === 'both'` arms these used to carry were dead: the
// producer (`resolveSoftLimitSource`) answers `'capacity'` when the two paces
// coincide, never a third "both" state. Not to be confused with `limitReason`
// below, whose `'both'` is real: more than one limit at once.
function isDailySourceActive(limitSource: SoftLimitSource): boolean {
  return limitSource === 'daily';
}

function isCapacitySourceActive(limitSource: SoftLimitSource): boolean {
  return limitSource === 'capacity';
}

function isGridSourceActive(limitSource: SoftLimitSource): boolean {
  return limitSource === 'grid';
}

function isRestoreHoldShedReason(reason: DeviceReason): boolean {
  return reason.code === PLAN_REASON_CODES.meterSettling
    || reason.code === PLAN_REASON_CODES.cooldownRestore
    || reason.code === PLAN_REASON_CODES.restoreThrottled
    || reason.code === NEUTRAL_STARTUP_HOLD_REASON.code
    || reason.code === PLAN_REASON_CODES.restorePending;
}

function resolveReasonFlags(reason: DeviceReason): {
  hasHourlyReason: boolean;
  hasDailyReason: boolean;
  hasGridReason: boolean;
} {
  if (reason.code === NEUTRAL_STARTUP_HOLD_REASON.code) {
    return {
      hasHourlyReason: false,
      hasDailyReason: false,
      hasGridReason: false,
    };
  }
  return {
    // A meter-outage hold (`meterSilent`) reports the status it reported while it
    // still carried the `capacity` code: the fail-closed pass is that control's
    // protection while Capacity limit is on, and `resolveHourlyLimited` answers
    // false with it off whatever the reasons say. The status's `limitReason`
    // has no meter-outage member; the Overview banner is the surface that names
    // the outage (`powerReadingsBanner.ts`).
    hasHourlyReason: reason.code === PLAN_REASON_CODES.hourlyBudget
      || reason.code === PLAN_REASON_CODES.capacity
      || reason.code === PLAN_REASON_CODES.meterSilent,
    hasDailyReason: reason.code === PLAN_REASON_CODES.dailyBudget,
    hasGridReason: reason.code === PLAN_REASON_CODES.gridImport || reason.code === PLAN_REASON_CODES.phaseLimit,
  };
}

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
function summarizePlanForStatus(plan: DevicePlan): PlanStatusSummary {
  const summary: PlanStatusSummary = {
    devicesOn: 0,
    devicesOff: 0,
    hasUnattributedShedDevices: false,
    hasHourlyReason: false,
    hasDailyReason: false,
    hasGridReason: false,
  };

  for (const device of plan.devices) {
    if (device.control.commandAuthority) {
      if (device.plannedState === 'shed') {
        summary.devicesOff += 1;
      } else if (device.plannedState === 'keep') {
        summary.devicesOn += 1;
      }
    }

    if (device.plannedState !== 'shed') continue;
    // Held off by "Only PELS starts this device" or its smart task's deferred hour,
    // and by nothing else: no limit is driving it, so it must not make the home
    // report hourly or daily limiting. `nonCapacityHoldShed` says so whatever
    // reason text the device carries; a smart-task hold reason says so for a
    // task hold on a device the task lends authority to, which that flag does not
    // cover.
    if (device.nonCapacityHoldShed === true || isSmartTaskHoldReason(device.reason)) {
      continue;
    }

    const reasonFlags = resolveReasonFlags(device.reason);
    summary.hasHourlyReason = summary.hasHourlyReason || reasonFlags.hasHourlyReason;
    summary.hasDailyReason = summary.hasDailyReason || reasonFlags.hasDailyReason;
    summary.hasGridReason = summary.hasGridReason || reasonFlags.hasGridReason;
    // A hold that names its limit counts for that limit alone. One that names
    // none (a shedding cooldown, say) is put down to whichever limit sets the
    // pace.
    const namesLimit = reasonFlags.hasHourlyReason || reasonFlags.hasDailyReason || reasonFlags.hasGridReason;
    summary.hasUnattributedShedDevices = summary.hasUnattributedShedDevices
      || (!namesLimit && !isRestoreHoldShedReason(device.reason));
  }

  return summary;
}
/* eslint-enable functional/immutable-data */

// A limit holds devices back when a held device names it, or when it sets the
// pace while held devices name no limit or the house is over the pace.
function isPaceLimitHolding(
  hasReason: boolean,
  sourceActive: boolean,
  hasUnattributedShedDevices: boolean,
  headroomNegative: boolean,
): boolean {
  return hasReason || (sourceActive && (hasUnattributedShedDevices || headroomNegative));
}

function isCapacityLimitHolding(
  meta: PlanMeta,
  summary: PlanStatusSummary,
  hasUnattributedShedDevices: boolean,
  headroomNegative: boolean,
): boolean {
  if (meta.operatingMode === 'price_only' || meta.capacitySoftLimitKw === null) return false;
  const sourceActive = isCapacitySourceActive(meta.softLimitSource);
  return Boolean(meta.hourlyBudgetExhausted)
    || isPaceLimitHolding(summary.hasHourlyReason, sourceActive, hasUnattributedShedDevices, headroomNegative)
    // With no pace source resolved, a house over its headroom is put down to
    // the capacity limit.
    || (headroomNegative && meta.softLimitSource === null);
}

function resolveLimitReason(meta: MeteredPlanMeta, summary: PlanStatusSummary): PelsLimitReason {
  // Both claims require a MEASUREMENT this cycle: `headroomKw` exists only on
  // the measured meta, so the narrowing is also what makes it readable.
  const unattributedShed = meta.powerIsMeasured && summary.hasUnattributedShedDevices;
  const headroomNegative = meta.powerIsMeasured && meta.headroomKw !== null && meta.headroomKw < 0;
  const source = meta.softLimitSource;
  const paceHolding = (hasReason: boolean, sourceActive: boolean) => (
    isPaceLimitHolding(hasReason, sourceActive, unattributedShed, headroomNegative)
  );
  const dailyHolding = paceHolding(summary.hasDailyReason, isDailySourceActive(source));
  const gridHolding = paceHolding(summary.hasGridReason, isGridSourceActive(source));
  const holding: PelsLimitReason[] = [
    ...(isCapacityLimitHolding(meta, summary, unattributedShed, headroomNegative) ? ['hourly' as const] : []),
    ...(dailyHolding ? ['daily' as const] : []),
    ...(gridHolding ? ['grid' as const] : []),
  ];
  if (holding.length > 1) return 'both';
  return holding[0] ?? 'none';
}
