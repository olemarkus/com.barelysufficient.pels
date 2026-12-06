import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import {
  PLAN_STATE_HELD_FALLBACK_STATUS, PLAN_STATE_METER_SILENT_STATUS,
} from '../../packages/shared-domain/src/planStateLabels';
import type { DeviceStatusInput } from './deviceStatusInput';

const LAST_RESORT_METER_SILENT_LINE = 'Off as a last resort: the household meter stopped reporting';
const LAST_RESORT_CUT_LINE = 'Off as a last resort: limiting other devices wasn’t enough';

const LAST_RESORT_CUT_CODES: ReadonlySet<string> = new Set([
  PLAN_REASON_CODES.capacity,
  PLAN_REASON_CODES.gridImport,
  PLAN_REASON_CODES.hourlyBudget,
  PLAN_REASON_CODES.dailyBudget,
  PLAN_REASON_CODES.phaseLimit,
  PLAN_REASON_CODES.shortfall,
]);

/**
 * A last-resort relay PELS keeps off says why it went, in place of a line that
 * would say no more than that it waits: the meter outage, or limiting every
 * other device was not enough. The same reason codes also hold a relay waiting
 * to restart, so any more specific line (the power it needs, a countdown, power
 * it reported after switch-off) stays.
 */
export function resolveLastResortHoldLine(device: DeviceStatusInput, line: string | null): string | null {
  if (!device.lastResort || device.plannedState !== 'shed' || device.currentState !== 'off') return line;
  const code = device.reason.code;
  if (code === PLAN_REASON_CODES.meterSilent && line === PLAN_STATE_METER_SILENT_STATUS) {
    return LAST_RESORT_METER_SILENT_LINE;
  }
  return LAST_RESORT_CUT_CODES.has(code) && line === PLAN_STATE_HELD_FALLBACK_STATUS ? LAST_RESORT_CUT_LINE : line;
}
