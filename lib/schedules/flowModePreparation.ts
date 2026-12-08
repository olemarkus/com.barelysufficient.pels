import { createHash } from 'node:crypto';
import type { Schedule } from '../../packages/contracts/src/schedules';

// A Flow request is one one-off schedule per destination mode and day, like a schedule saved by hand.
const FLOW_MODE_PREPARATION_PREFIX = 'flow-mode-';
// Releases before per-mode Flow requests kept every request in this one schedule.
const LEGACY_FLOW_MODE_PREPARATION_ID = '5f7c0330-fee9-4c97-89e5-4225140fe063';

/** The one-off schedule a Flow request saves; `destination` is the resolved mode name. */
export const flowModePreparationSchedule = (
  mode: string, destination: string, readyBy: string, date: string,
): Schedule => ({
  id: `${FLOW_MODE_PREPARATION_PREFIX}${date}-${createHash('sha256').update(destination).digest('hex').slice(0, 16)}`,
  name: `${destination} from Flow`, enabled: true, at: readyBy,
  repeat: { type: 'once', date }, condition: { type: 'any' },
  action: { type: 'mode', mode, prepare: true },
});

/** A Flow request whose day ended before `today`. */
export const isExpiredFlowModePreparation = (schedule: Schedule, today: string): boolean => (
  (schedule.id === LEGACY_FLOW_MODE_PREPARATION_ID || schedule.id.startsWith(FLOW_MODE_PREPARATION_PREFIX))
  && schedule.repeat.type === 'once' && schedule.repeat.date < today
);
