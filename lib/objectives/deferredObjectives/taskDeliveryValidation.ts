// Shape guards for persisted delivery evidence, read by the plan-history and
// metered-state loaders at the persistence boundary. Runtime-only: the settings
// UI receives history already resolved, so this is not shared-domain code.
// Accepts rows written before `MAX_DELIVERY_INTERVALS` bounded the interval
// list; the next append trims them.
import type {
  EnergyTaskIdleState, RecordedTaskDeliveryCause, TaskDeliveryEvidence, TaskDeliveryExplanation,
} from '../../../packages/contracts/src/taskDelivery';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
const CAUSES: Record<RecordedTaskDeliveryCause, true> = {
  capacity_limited: true, budget_limited: true, priority_limited: true,
  device_not_accepting: true, device_limit: true, device_schedule: true, control_pending: true,
  control_failed: true, uncontrolled: true, observation_unavailable: true,
  progress_unavailable: true, rate_insufficient: true, estimate_uncertain: true,
  delivery_unfulfilled: true, legacy_unrecorded: true,
};
const TIMED_NON_DELIVERY_KINDS: Record<Exclude<TaskDeliveryEvidence['nonDelivery']['kind'], 'none'>, true> = {
  watching: true, confirmed: true, stopped: true, rechecking: true,
};
const isCause = (value: unknown): value is RecordedTaskDeliveryCause => (
  typeof value === 'string' && Object.hasOwn(CAUSES, value)
);
export const isTaskDeliveryExplanation = (raw: unknown): raw is TaskDeliveryExplanation => {
  if (!raw || typeof raw !== 'object') return false;
  const value = raw as Record<string, unknown>;
  if (value.kind === 'legacy_unrecorded') return true;
  if (value.kind !== 'recorded' || !value.primary || typeof value.primary !== 'object') return false;
  const primary = value.primary as Record<string, unknown>;
  return (primary.kind === 'clear' || (primary.kind === 'blocked' && isCause(primary.cause)))
    && Array.isArray(value.contributors) && value.contributors.every(isCause)
    && Array.isArray(value.intervals) && value.intervals.every((interval: unknown) => {
      if (!interval || typeof interval !== 'object') return false;
      const item = interval as Record<string, unknown>;
      return isFiniteNumber(item.fromMs) && isFiniteNumber(item.toMs)
        && item.toMs >= item.fromMs && isCause(item.cause);
    });
};

const isEnergyTaskIdleState = (raw: unknown): raw is EnergyTaskIdleState => {
  if (!raw || typeof raw !== 'object') return false;
  const value = raw as Record<string, unknown>;
  return value.kind === 'accepted' || value.kind === 'uncertain'
    || (value.kind === 'recovering' && isFiniteNumber(value.startedKWh) && value.startedKWh >= 0
      && typeof value.previouslyAccepted === 'boolean')
    || (value.kind === 'reopened' && isFiniteNumber(value.sinceMs) && value.sinceMs >= 0);
};
export const isTaskDeliveryEvidence = (raw: unknown): raw is TaskDeliveryEvidence => {
  if (!raw || typeof raw !== 'object') return false;
  const value = raw as Record<string, unknown>;
  if (!isTaskDeliveryExplanation(value.explanation) || !value.nonDelivery || typeof value.nonDelivery !== 'object') {
    return false;
  }
  const state = value.nonDelivery as Record<string, unknown>;
  return (value.energyIdle === undefined || isEnergyTaskIdleState(value.energyIdle))
    && (state.kind === 'none'
      || (typeof state.kind === 'string' && Object.hasOwn(TIMED_NON_DELIVERY_KINDS, state.kind)
        && isFiniteNumber(state.sinceMs)));
};
