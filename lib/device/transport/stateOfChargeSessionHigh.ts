import type { DeviceStateOfChargeSnapshot, EvChargingState } from '../../../packages/contracts/src/types';
import type { ChargeSessionEvidence } from '../../../packages/contracts/src/evCarLink';
import { CHARGE_TARGET_RESUME_MARGIN_PERCENT } from '../../../packages/shared-domain/src/chargeTargetReached';

/** What the fold reads off a charger's transport snapshot. */
export type SessionHighSource = {
  evChargingState?: EvChargingState;
  stateOfCharge?: DeviceStateOfChargeSnapshot;
};

type SessionRecord = {
  sessionStartedAtMs: number;
  /** Absent until the session has a known level. */
  highPercent: number | undefined;
  carStoppedAtLimitPercent: number | undefined;
  /** Whether the charger read the car as stopped at the last fold. */
  carStopped: boolean;
};

/** The charger reports that the car itself ended the charge. */
const isCarStopped = (state: EvChargingState | undefined): boolean => (
  state === 'plugged_in_finished' || state === 'plugged_in_car_stopped'
);

/** The limit a car reports, when its level is within the resume margin below it. */
const resolveLimitStoppedShortOf = (level: DeviceStateOfChargeSnapshot['level']): number | undefined => {
  if (level.kind !== 'known' || level.carChargeLimitPercent === undefined) return undefined;
  const { percent, carChargeLimitPercent: limit } = level;
  return percent < limit && percent >= limit - CHARGE_TARGET_RESUME_MARGIN_PERCENT ? limit : undefined;
};

/** The limit a stopped car answers for: a stop already counted keeps its own, a new one is measured. */
const resolveStoppedAtLimit = (
  level: DeviceStateOfChargeSnapshot['level'], held: SessionRecord | undefined,
): number | undefined => {
  const counted = held?.carStoppedAtLimitPercent;
  return held?.carStopped && counted !== undefined ? counted : resolveLimitStoppedShortOf(level) ?? counted;
};

/** A car is on the cable and the level belongs to a session. */
const hasSession = (
  source: SessionHighSource | undefined,
): source is SessionHighSource & { stateOfCharge: DeviceStateOfChargeSnapshot } => {
  const level = source?.stateOfCharge?.level;
  return level !== undefined && source?.evChargingState !== 'plugged_out'
    && !(level.kind === 'unavailable' && level.reasonCode === 'not_connected');
};

/**
 * The highest known battery level each charger's car has shown this plug
 * session: the fact the charge target's resume margin needs to tell a car that
 * reached its target and drifted a point below it from a car that never got
 * there (`lib/planInput/chargeTargetHold.ts`).
 *
 * Owned here, beside the state-of-charge session it is keyed by
 * (`stateOfCharge.ts`), because the session boundary is this layer's answer.
 * A new session anchor (`sessionStartedAtMs`) starts a new high; a plug-out, a
 * level with no session (`not_connected`) or a charger with no level at all
 * clears it.
 *
 * Beside it, the reported charge limit the car itself stopped at. Cars can stop a
 * point or so short of the limit they report, so a level alone would never say
 * the car is there. When the charger reports that the car ended the charge with
 * its level within the resume margin below that limit, the car has reached it.
 * One stop answers for one limit: raising the limit while the charger still
 * reads that stop does not carry over to the new one, so the car charges again.
 *
 * Folded when read, not on every write: the level arrives on several write
 * seams (realtime capability, Flow report, the associated car, full parse), and
 * every consumer reads it through here. The planner reads it at every build, so
 * every level a plan decided on is counted. In memory only: an app restart
 * forgets it, which costs at most one top-up from just below the target.
 */
export class StateOfChargeSessionHighs {
  private readonly records = new Map<string, SessionRecord>();

  read(deviceId: string, source: SessionHighSource | undefined): ChargeSessionEvidence | undefined {
    if (!hasSession(source)) {
      this.records.delete(deviceId);
      return undefined;
    }
    const { level, sessionStartedAtMs = 0 } = source.stateOfCharge;
    const held = this.records.get(deviceId);
    const current = held?.sessionStartedAtMs === sessionStartedAtMs ? held : undefined;
    const carStopped = isCarStopped(source.evChargingState);
    const record: SessionRecord = {
      sessionStartedAtMs,
      highPercent: level.kind === 'known'
        ? Math.max(current?.highPercent ?? level.percent, level.percent) : current?.highPercent,
      carStoppedAtLimitPercent: carStopped
        ? resolveStoppedAtLimit(level, current) : current?.carStoppedAtLimitPercent,
      carStopped,
    };
    this.records.set(deviceId, record);
    const { highPercent, carStoppedAtLimitPercent } = record;
    return highPercent === undefined ? undefined : { highPercent, carStoppedAtLimitPercent };
  }
}
