import type { DeviceStateOfChargeSnapshot, EvChargingState } from '../../../packages/contracts/src/types';

/** What the fold reads off a charger's transport snapshot. */
export type SessionHighSource = {
  evChargingState?: EvChargingState;
  stateOfCharge?: DeviceStateOfChargeSnapshot;
};

type SessionHigh = { sessionStartedAtMs: number; percent: number };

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
 * Folded when read, not on every write: the level arrives on several write
 * seams (realtime capability, Flow report, the associated car, full parse), and
 * every consumer reads it through here. The planner reads it at every build, so
 * every level a plan decided on is counted. In memory only: an app restart
 * forgets it, which costs at most one top-up from just below the target.
 */
export class StateOfChargeSessionHighs {
  private readonly highs = new Map<string, SessionHigh>();

  read(deviceId: string, source: SessionHighSource | undefined): number | undefined {
    const stateOfCharge = hasSession(source) ? source.stateOfCharge : undefined;
    if (!stateOfCharge) {
      this.highs.delete(deviceId);
      return undefined;
    }
    const sessionStartedAtMs = stateOfCharge.sessionStartedAtMs ?? 0;
    const held = this.highs.get(deviceId);
    const current = held?.sessionStartedAtMs === sessionStartedAtMs ? held : undefined;
    const { level } = stateOfCharge;
    if (level.kind !== 'known') {
      if (!current) this.highs.delete(deviceId);
      return current?.percent;
    }
    const percent = Math.max(current?.percent ?? level.percent, level.percent);
    this.highs.set(deviceId, { sessionStartedAtMs, percent });
    return percent;
  }
}
