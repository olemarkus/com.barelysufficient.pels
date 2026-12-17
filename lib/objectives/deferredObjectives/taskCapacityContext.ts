import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';

/** A tariff policy is part of the commitment's allocation context, not a live
 * reading of the target. Its stable identity includes all dated transitions. */
export function taskCapacityFingerprint(limits: ScheduledPowerLimits): string | undefined {
  if (!limits.capacityEnabled && limits.gridImportLimitKw === null) return undefined;
  const choice = limits.monthlyCapacityChoice;
  // The measured month peak is a changing observation, never a policy change.
  return JSON.stringify([
    limits.capacityEnabled, limits.limitKw, limits.marginKw, limits.periodMinutes, limits.gridImportLimitKw,
    choice?.startsAtMs, choice?.endsAtMs, choice?.limitKw, limits.tariffSchedule?.fingerprint,
  ]);
}

export const TARIFF_CAPACITY_CONTEXT = 'tariff_capacity';

function storedCapacityFingerprint(signature: string | undefined): string | undefined {
  if (!signature?.includes(TARIFF_CAPACITY_CONTEXT)) return undefined;
  try {
    const context: unknown = JSON.parse(signature);
    if (!Array.isArray(context)) return undefined;
    if (context[0] === 'reviewed' && typeof context[1] === 'string') return storedCapacityFingerprint(context[1]);
    if (typeof context[0] !== 'string') return undefined;
    const roster: unknown = JSON.parse(context[0]);
    if (!Array.isArray(roster)) return undefined;
    const entry: unknown = roster.find((item: unknown) => Array.isArray(item)
      && item.length === 2 && item[0] === TARIFF_CAPACITY_CONTEXT);
    return Array.isArray(entry) && typeof entry[1] === 'string' ? entry[1] : undefined;
  } catch {
    return undefined;
  }
}

export const matchesTaskCapacityContext = (
  signature: string | undefined,
  limits: ScheduledPowerLimits,
): boolean => storedCapacityFingerprint(signature) === taskCapacityFingerprint(limits);

/** Price-only Main tasks do not consume any metered household limit policy. */
export const taskPlanningPowerLimits = (
  limits: ScheduledPowerLimits,
  priceOnly: boolean,
): ScheduledPowerLimits => priceOnly ? {
  limitKw: limits.limitKw, marginKw: limits.marginKw, periodMinutes: limits.periodMinutes,
  capacityEnabled: false, gridImportLimitKw: null,
} : limits;
