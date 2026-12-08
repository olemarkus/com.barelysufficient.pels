import type { DeferredObjectiveDepartureTail } from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import {
  resolveDepartureWindow as formatDepartureWindow,
} from '../../../shared-domain/src/smartTaskCopy/departureCopy.ts';
import { formatHourLabel } from './deadlinePlanFormatters.ts';

export {
  DEPARTURE_PERIOD_LINE, resolveDepartureFallbackLine,
} from '../../../shared-domain/src/smartTaskCopy/departureCopy.ts';

export const resolveDepartureWindow = (
  tail: DeferredObjectiveDepartureTail | undefined,
  deadlineAtMs: number,
  formatTime = formatHourLabel,
): string | undefined => formatDepartureWindow(tail, deadlineAtMs, formatTime);
