import type {
  CapacityScalarSettings,
  HardCapSource,
  PowerLimitCeiling,
  PowerLimitSettings,
} from '../../packages/contracts/src/capacitySettings';
import type { PlanningCeilingSchedule } from '../ports/planningCeilingSchedule';
import type { PowerTrackerState } from './trackerTypes';
import { resolveCurrentMonthCapacityPeak, type CapacityMonthPeak } from './capacityPeak';
import type { MeterMonthlyPeak } from './meterMonthlyPeak';
import { nextCapacityMonthStartMs } from './capacityQuarterTracking';
import { resolvePlanningCeilingKw, resolvePlanningPowerCeiling } from './capacityModel';
import { capacityLimitKwAt, gridImportCeilingKw } from '../../packages/shared-domain/src/settings/powerLimits';

export type { HardCapSource } from '../../packages/contracts/src/capacitySettings';

/**
 * The power limits live control holds: the control settings with `limitKw` as
 * the held hard cap, which hard cap it is, and the configured one beside it.
 * The margin, the period, Capacity limit and the grid import limit are always
 * the configured ones.
 *
 * Only live control reads these (the plan builder, the capacity guard, the
 * power sample throttle and the plan's meta). Smart-task and battery horizons
 * read the schedule. The Belgian month peak does not rewrite the historical
 * configured cap; tariff history instead uses the target applicable to each hour.
 */
export type HeldPowerLimitSettings = PowerLimitSettings & {
  hardCapSource: HardCapSource;
  configuredLimitKw: number;
  tariffSchedule?: TariffCapacitySchedule;
};

const canFollowMonthPeak = (settings: CapacityScalarSettings): boolean => (
  settings.followMonthPeak && settings.capacityEnabled && settings.periodMinutes === 15
);

/**
 * Hold the hard cap at this month's peak once it is higher than the configured
 * one: a tariff that bills the month's highest quarter has already been charged
 * for that peak, so holding the house below it saves nothing. Only with the
 * owner's switch on, the 15-minute period and Capacity limit on; otherwise, and
 * while the month has no completed quarter, the configured settings stand.
 */
export function resolveHeldPowerLimits(
  scalars: CapacityScalarSettings,
  peak: CapacityMonthPeak,
  tariffSchedule?: TariffCapacitySchedule,
  atMs = Date.now(),
): HeldPowerLimitSettings {
  const { dryRun: _dryRun, followMonthPeak: _followMonthPeak, ...settings } = scalars;
  if (tariffSchedule) {
    const { monthlyCapacityChoice: _choice, ...ordinary } = settings;
    return { ...ordinary, periodMinutes: 60, limitKw: tariffSchedule.at(atMs),
      hardCapSource: 'configured', configuredLimitKw: settings.limitKw, tariffSchedule };
  }
  const follows = canFollowMonthPeak(scalars) && peak.state === 'recorded' && peak.peakKw > settings.limitKw;
  return follows
    ? { ...settings, limitKw: peak.peakKw, hardCapSource: 'month_peak', configuredLimitKw: settings.limitKw }
    : { ...settings, hardCapSource: 'configured', configuredLimitKw: settings.limitKw };
}

/**
 * The configured settings behind held limits: what the tracker records the
 * hourly budget against, whatever cap live control holds.
 */
export const configuredPowerLimits = (held: HeldPowerLimitSettings, atMs = Date.now()): PowerLimitSettings => {
  const { hardCapSource: _hardCapSource, configuredLimitKw, tariffSchedule, ...settings } = held;
  return { ...settings, limitKw: tariffSchedule?.at(atMs) ?? configuredLimitKw };
};

/** An immutable tariff calendar and configured target, with conservative coverage fallback. */
export type TariffCapacitySchedule = {
  at: (atMs: number) => number;
  transitions: (startMs: number, endMs: number) => number[];
  fingerprint: string;
};

/** Configured limits with a dated capacity policy. */
export type ScheduledPowerLimits = PowerLimitSettings & {
  tariffSchedule?: TariffCapacitySchedule;
  monthPeak?: { limitKw: number; endsAtMs: number };
};

export function resolveScheduledPowerLimits(
  scalars: CapacityScalarSettings,
  readMonthPeak: (nowMs: number) => CapacityMonthPeak,
  timeZone: string,
  nowMs: number,
  tariffSchedule?: TariffCapacitySchedule,
): ScheduledPowerLimits {
  const { dryRun: _dryRun, followMonthPeak: _followMonthPeak, ...configured } = scalars;
  if (tariffSchedule) {
    const { monthlyCapacityChoice: _choice, ...ordinary } = configured;
    return { ...ordinary, periodMinutes: 60, tariffSchedule };
  }
  if (!canFollowMonthPeak(scalars)) return configured;
  const held = resolveHeldPowerLimits(scalars, readMonthPeak(nowMs));
  if (held.hardCapSource === 'configured') return configured;
  return {
    ...configured,
    monthPeak: { limitKw: held.limitKw, endsAtMs: nextCapacityMonthStartMs(nowMs, timeZone) },
  };
}

export function powerLimitsAt(
  limits: ScheduledPowerLimits,
  atMs: number,
): Omit<PowerLimitSettings, 'monthlyCapacityChoice'> {
  const { monthPeak, monthlyCapacityChoice, tariffSchedule, ...settings } = limits;
  if (tariffSchedule) return { ...settings, limitKw: tariffSchedule.at(atMs) };
  // An explicit monthly capacity choice (hourly periods only) and a held month peak (15-minute only) never coincide.
  if (monthlyCapacityChoice) return { ...settings, limitKw: capacityLimitKwAt(limits, atMs) };
  return monthPeak && atMs < monthPeak.endsAtMs ? { ...settings, limitKw: monthPeak.limitKw } : settings;
}

function transitionCandidates(limits: ScheduledPowerLimits, startMs: number, endMs: number): number[] {
  if (limits.tariffSchedule) return limits.tariffSchedule.transitions(startMs, endMs);
  if (limits.monthlyCapacityChoice) {
    return [limits.monthlyCapacityChoice.startsAtMs, limits.monthlyCapacityChoice.endsAtMs];
  }
  return limits.monthPeak ? [limits.monthPeak.endsAtMs] : [];
}

/** Actual capacity within one planning interval, as an average rate. */
export function planningPowerCeilingOver(
  limits: ScheduledPowerLimits, startMs: number, endMs: number,
): PowerLimitCeiling | null {
  const first = resolvePlanningPowerCeiling(powerLimitsAt(limits, startMs), startMs);
  if (first === null) return null;
  const cuts = planningCeilingSchedule(limits).transitions(startMs, endMs);
  if (cuts.length === 0) return first;
  let cursor = startMs;
  let current = first;
  let weightedKw = 0;
  let capacityBinds = first.limit === 'capacity';
  for (const boundary of cuts) {
    weightedKw += current.kw * (boundary - cursor) / (endMs - startMs);
    const next = resolvePlanningPowerCeiling(powerLimitsAt(limits, boundary), boundary);
    // The schedule changes targets, never which limit switches are enabled.
    if (next === null) throw new Error('Enabled power limits changed within a schedule');
    current = next;
    capacityBinds ||= current.limit === 'capacity';
    cursor = boundary;
  }
  weightedKw += current.kw * (endMs - cursor) / (endMs - startMs);
  // With capacity never binding, every piece is the grid ceiling, which a schedule never changes.
  return { limit: capacityBinds ? 'capacity' : current.limit, kw: weightedKw };
}

/** Daily budget and its weather advice do not follow a Belgian billed peak. */
export function configuredPlanningPowerCeilingOver(
  limits: ScheduledPowerLimits, startMs: number, endMs: number,
): PowerLimitCeiling | null {
  const { monthPeak: _heldMonthPeak, ...configured } = limits;
  return planningPowerCeilingOver(configured, startMs, endMs);
}

/** A ceiling read and all effective transitions strictly inside an interval. */
export function planningCeilingSchedule(limits: ScheduledPowerLimits): PlanningCeilingSchedule {
  const at = (atMs: number) => resolvePlanningCeilingKw(powerLimitsAt(limits, atMs));
  return {
    at,
    fingerprint: limits.tariffSchedule
      ? JSON.stringify([
        limits.tariffSchedule.fingerprint, limits.capacityEnabled, limits.marginKw,
        gridImportCeilingKw(limits.gridImportCeiling),
      ])
      : undefined,
    transitions: (startMs: number, endMs: number): number[] => {
      const candidates = transitionCandidates(limits, startMs, endMs);
      return [...new Set(candidates)]
        .filter((ms) => ms > startMs && ms < endMs && at(ms - 1) !== at(ms))
        .sort((a, b) => a - b);
    },
  };
}

/**
 * One home's reads behind its held limits: its resolved scalars, its tracker,
 * its meter's own month peak and the time zone.
 */
export type HeldCapacityLimitPorts = {
  readScalars: () => CapacityScalarSettings;
  readTracker: () => PowerTrackerState;
  readMeterPeak: () => MeterMonthlyPeak | null;
  readTimeZone: () => string;
};

/**
 * The held limits as a live read: every call resolves the home's current
 * scalars against this month's peak at that moment, so a quarter that has just
 * completed (or a month that has just rolled over) is in the next read.
 */
export const createHeldCapacityLimitRead = (ports: HeldCapacityLimitPorts): () => HeldPowerLimitSettings => (
  () => resolveHeldPowerLimits(
    ports.readScalars(),
    resolveCurrentMonthCapacityPeak(ports.readTracker(), ports.readMeterPeak(), ports.readTimeZone(), Date.now()),
  )
);
