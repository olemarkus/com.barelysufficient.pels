/**
 * Whether a charger's car has reached its charge target, the one rule the
 * planner input (`lib/planInput/chargeTargetHold.ts`, which holds the charger),
 * the charger's device page (`deviceDetail/evChargeTarget.ts`, which says so)
 * and a percentage smart task (`resolveEvRemainingPercent`, which decides its
 * progress and completion) answer from. The module header of `chargeTargetHold.ts` says why the
 * session high decides it.
 *
 * Browser-safe: no Homey SDK types, no runtime imports.
 */

const FULL_PERCENT = 100;

/**
 * How far, in percentage points, a car that reached its charge target may fall
 * below it before the charger charges again. A parked car loses a little charge,
 * and a whole-percent level then reads the target and one point under it in
 * turn; without a margin each dip restarts the charger for a minute's top-up.
 * With an 80% target the car is held down to 77% and charges again at 76%.
 */
export const CHARGE_TARGET_RESUME_MARGIN_PERCENT = 3;

/**
 * The car's level is at or above the target, or (for a target below 100%) the
 * car reached the target earlier in this plug session (`sessionHighPercent`,
 * the highest known level since it was plugged in) and has not fallen below
 * target minus the resume margin since. A 100% target is the car's own limit and has no margin.
 */
export const isChargeTargetReached = (
  targetPercent: number,
  levelPercent: number,
  sessionHighPercent: number | undefined,
): boolean => (
  levelPercent >= targetPercent
  || (targetPercent < FULL_PERCENT && sessionHighPercent !== undefined && sessionHighPercent >= targetPercent
    && levelPercent >= targetPercent - CHARGE_TARGET_RESUME_MARGIN_PERCENT)
);
