import { isDeepStrictEqual } from 'node:util';
import type {
  TaskAllocationContext, TaskCapacityContext,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';

/** Policy configured for the commitment. Live month-peak changes do not revise it. */
export function taskCapacityContext(limits: ScheduledPowerLimits): TaskCapacityContext | null {
  const { capacityEnabled, limitKw, marginKw, periodMinutes, gridImportCeiling, monthlyCapacityChoice } = limits;
  if (!capacityEnabled && gridImportCeiling.kind === 'off') return null;
  // Match JSON's canonical representation of a configured zero after restart.
  return {
    capacityEnabled, limitKw: limitKw + 0, marginKw: marginKw + 0, periodMinutes,
    gridImportLimitKw: gridImportCeiling.kind === 'on' ? gridImportCeiling.limitKw + 0 : null,
    monthlyChoice: monthlyCapacityChoice ? {
      startsAtMs: monthlyCapacityChoice.startsAtMs + 0,
      endsAtMs: monthlyCapacityChoice.endsAtMs + 0,
      limitKw: monthlyCapacityChoice.limitKw + 0,
    } : null,
    tariffFingerprint: limits.tariffSchedule?.fingerprint ?? null,
  };
}

export const sameTaskAllocationContext = (
  left: TaskAllocationContext | undefined,
  right: TaskAllocationContext | undefined,
): boolean => isDeepStrictEqual(left, right);

export const matchesTaskCapacityContext = (
  context: TaskAllocationContext | undefined,
  limits: ScheduledPowerLimits,
): boolean => isDeepStrictEqual(context?.capacity ?? null, taskCapacityContext(limits));

/** Price-only Main tasks do not consume any metered household limit policy. */
export const taskPlanningPowerLimits = (
  limits: ScheduledPowerLimits,
  priceOnly: boolean,
): ScheduledPowerLimits => priceOnly ? {
  limitKw: limits.limitKw, marginKw: limits.marginKw, periodMinutes: limits.periodMinutes,
  capacityEnabled: false, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' },
} : limits;
