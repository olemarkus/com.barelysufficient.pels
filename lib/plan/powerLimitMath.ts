import type { PlanContext } from './planContext';
import { SHEDDING_CLEAR_THRESHOLD_KW } from './planConstants';

export const spendPowerHeadroom = (availableKw: number | null, neededKw: number): number | null => (
  availableKw === null ? null : availableKw - neededKw
);

/** The shared recovery band remains attainable even on a small grid connection. */
export const resolveSheddingClearThresholdKw = (context: PlanContext): number => (
  context.grid.kind === 'off'
    ? SHEDDING_CLEAR_THRESHOLD_KW
    : Math.min(SHEDDING_CLEAR_THRESHOLD_KW, context.grid.targetKw * 0.1)
);
