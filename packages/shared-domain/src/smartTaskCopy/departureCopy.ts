import type { DeferredObjectiveDepartureTail } from '../../../contracts/src/deferredObjectiveActivePlans';
import type { EvDepartureMode } from '../../../contracts/src/deferredObjectiveSettings';

export const EV_DEPARTURE_MODE_LABEL = 'When to charge';
export const EV_DEPARTURE_MODE_OPTIONS = [
  ['ordinary', 'Cheapest times'],
  ['latest', 'Close to ready-by'],
  ['preheat', 'Final charge near ready-by'],
] as const;

export const getEvDepartureModeHint = (mode: EvDepartureMode, supportsPreheat: boolean): string | null => {
  if (mode === 'latest') return 'Uses later charging times when they can meet the goal.';
  if (mode === 'preheat') {
    return supportsPreheat
      ? 'Reserves a small final charge at low current. Turn on preheating in your car separately.'
      : 'This charger cannot schedule a final low-current charge right now.';
  }
  return null;
};

export const resolveDepartureFallbackLine = (tail: DeferredObjectiveDepartureTail | undefined): string | null => {
  if (tail?.kind === 'fallback') return 'No final low-current window fits. PELS uses its usual price-based schedule.';
  if (tail?.kind === 'lost') {
    return 'The final low-current window no longer fits. PELS uses its usual price-based schedule.';
  }
  return null;
};

export const resolveDepartureWindow = (
  tail: DeferredObjectiveDepartureTail | undefined,
  deadlineAtMs: number,
  formatTime: (time: number) => string,
): string | undefined => tail?.kind === 'scheduled'
  ? `Final low-current window reserved ${formatTime(tail.startsAtMs)}–${formatTime(deadlineAtMs)}.`
  : undefined;

export const DEPARTURE_PERIOD_LINE = 'Final low-current charge';

export type DepartureNotice = { line: string; tone: 'info' | 'warn' };

export const resolveDepartureNotice = (
  tail: DeferredObjectiveDepartureTail | undefined,
  deadlineAtMs: number,
  formatTime: (time: number) => string,
): DepartureNotice | undefined => {
  const fallback = resolveDepartureFallbackLine(tail);
  if (fallback !== null) return { line: fallback, tone: 'warn' };
  const window = resolveDepartureWindow(tail, deadlineAtMs, formatTime);
  return window === undefined ? undefined : { line: window, tone: 'info' };
};
