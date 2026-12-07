import type { StorageActuation } from '../ports/storageCommand';
import { toControlBinding } from './batteryClaimStanding';
import { getLogger } from '../logging/logger';
import { normalizeError } from '../utils/errorUtils';
import type { ReleaseReason } from './pendingHandBacks';
import type { BatteryClaimRecord } from './batteryClaimStore';

const logger = getLogger('battery');

/**
 * What stopping a battery writes (owner rulings 2026-11-30 and 2026-12-07).
 * PELS stops commanding a battery it may no longer drive and writes nothing
 * (`none`): turned off by its owner, not responding, its reading gone, absent,
 * on a restart that cannot adopt its claim, or in capacity simulation. One
 * that moved the wrong way gets a single 0 W (`zero`): it would otherwise keep
 * running against PELS's last command. Only a meterless price schedule with
 * no command (`idle`) still returns the battery to its own mode
 * (`hand_back`): without a meter PELS cannot cover the house between commands.
 * A `retry` is a failed hand-back tried again, so it hands back too.
 */
export type StopWrite = 'none' | 'zero' | 'hand_back';
export const resolveStopWrite = (reason: ReleaseReason): StopWrite => {
  if (reason === 'idle' || reason === 'retry') return 'hand_back';
  return reason === 'sign_inverted' ? 'zero' : 'none';
};

/** A record a previous run left mid hand-back finishes it: only a hand-back persists that mark. */
export const resolveRetryReason = (reason: ReleaseReason, record: BatteryClaimRecord | undefined): ReleaseReason => (
  reason === 'boot_recovery' && record?.releasePending ? 'retry' : reason
);

/**
 * Write the single 0 W a stop asks for (`resolveStopWrite`), once: a battery
 * PELS cannot reach (`writable` false) keeps its last command either way. A
 * legacy record names no binding to write through. Never rejects.
 */
export const writeStopZero = async (
  actuation: StorageActuation,
  deviceId: string,
  record: BatteryClaimRecord | undefined,
  reason: ReleaseReason,
  writable: boolean,
): Promise<'none' | 'written' | 'not_written'> => {
  if (resolveStopWrite(reason) !== 'zero' || !record || record.kind === 'legacy_app_actions') return 'none';
  if (!writable) return 'not_written';
  try {
    const control = toControlBinding(record);
    const outcome = await actuation.apply({ kind: 'storage_power', deviceId, setpointW: 0, control });
    return outcome.requested ? 'written' : 'not_written';
  } catch (error) {
    logger.warn({ event: 'battery_control_stop_zero_failed', deviceId, err: normalizeError(error) });
    return 'not_written';
  }
};
