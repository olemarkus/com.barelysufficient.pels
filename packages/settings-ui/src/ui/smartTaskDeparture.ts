import type { DeferredObjectiveDepartureTail } from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import { formatHourLabel } from './deadlinePlanFormatters.ts';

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
  formatTime = formatHourLabel,
): string | undefined => tail?.kind === 'scheduled'
  ? `Final low-current window reserved ${formatTime(tail.startsAtMs)}–${formatTime(deadlineAtMs)}.`
  : undefined;

export const DEPARTURE_PERIOD_LINE = 'Final low-current charge';
