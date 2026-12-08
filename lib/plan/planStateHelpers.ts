import { isPendingBinaryCommandActive } from '../observer/pendingBinaryCommandTypes';
import type { PlanEngineState } from './planState';
import type { OvershootIncidentRead } from './overshootIncident';
import type { ActuationHistoryRead } from '../ports/actuationHistory';
type ActuationPendingRead = Pick<ActuationHistoryRead, 'hasInFlight'>;

export type PlanConvergenceState = {
  overshoot: OvershootIncidentRead;
  actuation: ActuationPendingRead;
} & Pick<PlanEngineState, 'pendingTargetCommands' | 'pendingBinaryCommands' | 'storageLeverByDevice'>;

export type PlanConvergenceOptions = {
  /**
   * Last plan snapshot proved nothing can be shed AND nothing further reduced
   * (`isPlanUnactionable` on the latest plan-capacity summary). Required so a
   * caller cannot silently fall back to the pre-fix semantics where any active
   * overshoot bypassed the scheduler's anti-storm guards.
   */
  unactionable: boolean;
};

const hasPendingPlanWork = (planState: PlanConvergenceState): boolean => (
  planState.actuation.hasInFlight()
  || Object.keys(planState.pendingTargetCommands).length > 0
  || Object.values(planState.pendingBinaryCommands).some((pending) => isPendingBinaryCommandActive({ pending }))
);

/**
 * A battery PELS holds on its continuous policy sets its power from the meter
 * (it covers the house, stores spare solar, or sells within the export
 * ceiling), so it follows the meter only as often as the plan rebuilds. Each
 * meaningful meter change is work for it, as an in-flight command is.
 */
const hasMeterFollowingBattery = (planState: PlanConvergenceState): boolean => (
  Object.values(planState.storageLeverByDevice).some((lever) => (
    lever.purpose === 'continuous' && lever.ownMode !== true && lever.reading.kind === 'read'
  ))
);

/**
 * "Actively converging" lets the rebuild scheduler bypass its anti-storm guards
 * (unrecoverable-shortfall skip, unactionable throttle, tight-unactionable floor),
 * so it must only be true while a rebuild can still change something. Pending
 * in-flight commands always qualify. An active overshoot qualifies only while
 * the last plan proved something is still actionable: an unwinnable overshoot
 * (all managed devices shed, remaining draw unmanaged) otherwise keeps this
 * flag true for the whole clamp window, defeats every guard, and rebuilds ~1.6s
 * of plan on every power sample until Homey's cpuwarn watchdog kills the app.
 * A held battery that follows the meter (`hasMeterFollowingBattery`) qualifies
 * outside such an overshoot even when no managed load is left to shed: the
 * summary counts sheddable load, not a battery's discharge, and an unmanaged
 * load starting is exactly what the battery has to follow.
 */
export function isPlanActivelyConverging(
  planState: PlanConvergenceState,
  options: PlanConvergenceOptions,
): boolean {
  if (hasPendingPlanWork(planState)) return true;
  const overshootActive = planState.overshoot.isActive();
  if (options.unactionable) return !overshootActive && hasMeterFollowingBattery(planState);
  return overshootActive || hasMeterFollowingBattery(planState);
}
