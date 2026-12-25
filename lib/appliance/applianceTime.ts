import { scheduleInstant } from '../../packages/shared-domain/src/scheduleTime';
import { getDateKeyInTimeZone, shiftDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import type { ApplianceTimeOfDay } from '../../packages/shared-domain/src/settings/applianceSettings';

/**
 * The next time `at` comes round in `timeZone`, after `nowMs`: today's when
 * it is still ahead, else tomorrow's. A local time skipped by a clock change
 * moves to the day after.
 */
export function nextApplianceTimeOfDay(at: ApplianceTimeOfDay, nowMs: number, timeZone: string): number {
  const today = getDateKeyInTimeZone(new Date(nowMs), timeZone);
  for (let day = 0; day <= 2; day += 1) {
    const instant = scheduleInstant(shiftDateKey(today, day), at, timeZone);
    if (instant !== undefined && instant > nowMs) return instant;
  }
  throw new Error(`No occurrence of ${at} in ${timeZone}`);
}
