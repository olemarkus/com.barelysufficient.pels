import type { ContestedSetting } from '../../packages/contracts/src/controlContest';
import { getDebugEmitter } from '../logging/logger';
import type { ControlValue, TemperatureCommandPurpose } from '../ports/controlContest';
import type { ExecutorCommandContext } from './executorCommandContext';

const emitExecutorDebug = getDebugEmitter('executor', 'plan');

/**
 * Whether a send of `value` waits because the device just reported away from
 * that same value (`ControlContestRecord.reassertHoldUntilMs`). The plan's
 * decision stands; only the re-send waits, so PELS does not fight a device,
 * Flow, app or schedule that keeps moving the setting back.
 */
export const isReassertHeld = (
  ctx: Pick<ExecutorCommandContext, 'execution'>,
  device: { id: string; name: string },
  setting: ContestedSetting,
  value: ControlValue,
  temperaturePurpose?: TemperatureCommandPurpose,
): boolean => {
  const nowMs = Date.now();
  const untilMs = ctx.execution.controlContests.reassertHoldUntilMs(device.id, setting, value, temperaturePurpose);
  if (untilMs === undefined || nowMs >= untilMs) return false;
  emitExecutorDebug({
    event: 'contested_reassert_held',
    deviceId: device.id,
    deviceName: device.name,
    setting,
    value,
    remainingMs: untilMs - nowMs,
  });
  return true;
};
