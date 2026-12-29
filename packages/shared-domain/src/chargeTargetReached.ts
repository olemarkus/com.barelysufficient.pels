import type { ChargeSessionEvidence } from '../../contracts/src/evCarLink';
import type { DeviceStateOfChargeSnapshot, EvChargeTargetConfig } from '../../contracts/src/types';
import { resolveChargerStopPercent } from './everydayTarget';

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

/**
 * Where a car on a charger stops toward a target: the lower of the target and
 * the car's own charge limit. `atCarLimit` when the car reports a limit at or
 * below the target, so the car is what stops it: raising the target alone would
 * change nothing. The limit is the one the car's Homey app, the charger or a
 * Flow reports with the level (`carChargeLimitPercent`); a limit inferred from
 * the car's own stops never caps a charge.
 */
export type EvChargeStop = { percent: number; atCarLimit: boolean };

/** A battery level PELS knows, with the car's charge limit when it is reported. */
export type KnownChargeLevel = Extract<DeviceStateOfChargeSnapshot['level'], { kind: 'known' }>;

/** A resolved battery level, as every carrier of one states it. */
type ChargeLevelProbe = { kind: string; carChargeLimitPercent?: number };

export const resolveEvChargeStop = (
  level: ChargeLevelProbe | undefined, targetPercent: number,
): EvChargeStop => {
  const limitPercent = level?.kind === 'known' ? level.carChargeLimitPercent : undefined;
  return limitPercent === undefined
    ? { percent: targetPercent, atCarLimit: false }
    : { percent: Math.min(targetPercent, limitPercent), atCarLimit: limitPercent <= targetPercent };
};

/**
 * The car limit that holds a charger off, or `undefined` when none does: the car
 * is at the limit it reports, that limit is at or below the charger's own
 * setting (a setting that is off or at 100% asks for a full car), and it is below
 * 100%. A car that stopped itself just short of its limit has reached it, by the
 * margin a reached target resumes on. The planner's hold and the charger's
 * device page both answer from here.
 */
export const resolveReachedCarLimitPercent = (
  level: KnownChargeLevel,
  config: Pick<EvChargeTargetConfig, 'targetPercent'> | undefined,
  session: ChargeSessionEvidence | undefined,
): number | undefined => {
  const stop = resolveEvChargeStop(level, resolveChargerStopPercent(config) ?? FULL_PERCENT);
  if (!stop.atCarLimit || stop.percent >= FULL_PERCENT) return undefined;
  const { highPercent = level.percent, carStoppedAtLimitPercent = level.percent } = session ?? {};
  const sessionHigh = Math.max(highPercent, carStoppedAtLimitPercent);
  return isChargeTargetReached(stop.percent, level.percent, sessionHigh) ? stop.percent : undefined;
};
