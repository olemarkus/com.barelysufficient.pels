import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import type { DeviceStatusInput } from './deviceStatusInput';

// A last-resort relay PELS keeps off says why it went: the meter outage, or
// limiting every other device was not enough. A relay waiting for room to turn
// back on keeps the ordinary waiting line.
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

export function resolveLastResortHoldLine(device: DeviceStatusInput): string | null {
  if (!device.lastResort || device.plannedState !== 'shed' || device.currentState !== 'off') return null;
  if (device.reason.code === PLAN_REASON_CODES.meterSilent) return LAST_RESORT_METER_SILENT_LINE;
  return LAST_RESORT_CUT_CODES.has(device.reason.code) ? LAST_RESORT_CUT_LINE : null;
}

