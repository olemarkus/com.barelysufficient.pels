import type {
  DeferredObjectiveActivePlanCarChargeLimitV1,
  DeferredObjectiveActivePlanDiagnosticReason,
  DeferredObjectiveActivePlanV1,
  DeferredObjectiveLiveCompletion,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ActivePlanObservation } from './diagnosticTypes';
import { isCarLimitBinding } from './diagnosticTypes';
import { isTaskDeviceIdle, isTaskMet } from './taskCompletion';
import { isSmartTaskPricePaused } from '../../../packages/shared-domain/src/smartTaskCopy/pendingReasons';
import { effectivePlanStatusOf } from './effectivePlanStatusEvents';

// Live device and policy reason codes that the UI needs to render specific copy
// (e.g. "car unplugged") beyond what `pendingReason` alone can express.
// Surfaced on the active plan even when it carries a cached
// `latest` revision, so the list chip stays honest after a mid-plan transition.
export const resolveDiagnosticReasonCode = (
  diag: ActivePlanObservation,
  current?: DeferredObjectiveActivePlanDiagnosticReason,
): DeferredObjectiveActivePlanDiagnosticReason | undefined => {
  // The device is not in this cycle's plan input, so this diagnostic carries no
  // information about the overlay. HOLD whatever is already persisted: resolving
  // to `undefined` would clear a standing `objective_invalid_session` with no
  // grace, and the user's chip would flip back to a cached "On track" on a
  // momentary gap. A real recovery arrives as a diagnostic that names itself.
  if (diag.reasonCode === 'objective_missing_device') return current;
  if (diag.reasonCode === 'objective_price_feature_disabled') return 'objective_price_feature_disabled';
  if (diag.reasonCode === 'objective_waiting_for_car') return 'objective_waiting_for_car';
  if (diag.reasonCode === 'objective_waiting_for_plan') return 'objective_waiting_for_plan';
  if (diag.reasonCode === 'objective_invalid_session') return 'objective_invalid_session';
  if (diag.reasonCode === 'objective_device_in_sub_home') return 'objective_device_in_sub_home';
  if (diag.reasonCode === 'objective_device_unmanaged') return 'objective_device_unmanaged';
  // Confirmed device-side delivery causes from the live overlay
  // (`deliveryEvidence.ts:reportTaskDeliveryStatus`).
  if (diag.reasonCode === 'objective_not_accepting_energy') return diag.reasonCode;
  if (diag.reasonCode === 'objective_device_limit') return diag.reasonCode;
  if (diag.reasonCode === 'objective_device_schedule') return diag.reasonCode;
  return undefined;
};

// The target the task can reach, while the car's own charge limit holds it below
// the owner's (a car that arrived above its target has nothing to explain). Only
// a diagnostic that carries a reading knows the cap (it rides
// on the car's known level), so one without HOLDS whatever is persisted: the
// charger that ends the session at the car's limit reads unplugged, which is
// exactly when the card should still say why.
export const resolveCarChargeLimitOverlay = (
  diag: ActivePlanObservation,
  current: DeferredObjectiveActivePlanCarChargeLimitV1 | undefined,
): DeferredObjectiveActivePlanCarChargeLimitV1 | undefined => {
  if (diag.currentValue === null) return current;
  if (!isCarLimitBinding(diag)) return undefined;
  // Reached is the task's own completion, so a car that reached its limit
  // stays reached through a dip within the resume margin.
  const { completion } = diag.evaluation;
  return {
    limitValue: diag.reachableTargetValue,
    reached: completion.kind === 'device_stopped' && completion.stop.kind === 'reported_limit',
  };
};

export const sameCarChargeLimit = (
  left: DeferredObjectiveActivePlanCarChargeLimitV1 | undefined,
  right: DeferredObjectiveActivePlanCarChargeLimitV1 | undefined,
): boolean => left?.limitValue === right?.limitValue && left?.reached === right?.reached;

export const withCarChargeLimit = (
  plan: DeferredObjectiveActivePlanV1,
  value: DeferredObjectiveActivePlanCarChargeLimitV1 | undefined,
): DeferredObjectiveActivePlanV1 => {
  const { carChargeLimit: _drop, ...rest } = plan;
  return value === undefined ? rest : { ...rest, carChargeLimit: value };
};

// Return a copy of `plan` with `diagnosticReasonCode` set to `code` (or the key
// dropped when `code` is undefined). Shared by the pending-record refresh and the
// committed-plan refresh so both clear a recovered charger's stale code the same
// way — keeping the persisted JSON shape free of an explicit `undefined` key.
export const withDiagnosticReasonCode = (
  plan: DeferredObjectiveActivePlanV1,
  code: DeferredObjectiveActivePlanDiagnosticReason | undefined,
): DeferredObjectiveActivePlanV1 => {
  const { diagnosticReasonCode: _drop, ...rest } = plan;
  return code === undefined ? rest : { ...rest, diagnosticReasonCode: code };
};

export const resolveLiveCompletion = (diagnostic: ActivePlanObservation): DeferredObjectiveLiveCompletion => {
  const { completion, planning } = diagnostic.evaluation;
  if (isTaskMet(completion)) {
    return { kind: 'satisfied' };
  }
  if (isTaskDeviceIdle(completion)) return { kind: 'device_idle' };
  if (completion.kind === 'inactive' || planning.kind !== 'allocated' || planning.plan.status === 'invalid') {
    return { kind: 'unavailable' };
  }
  if (diagnostic.evaluation.usesAvailablePower === true) return { kind: 'unmet', status: 'at_risk' };
  return { kind: 'unmet', status: planning.plan.status === 'satisfied' ? 'on_track' : planning.plan.status };
};

export const sameLiveCompletion = (
  left: DeferredObjectiveLiveCompletion,
  right: DeferredObjectiveLiveCompletion,
): boolean => {
  if (left.kind !== right.kind) return false;
  return left.kind !== 'unmet' || (right.kind === 'unmet' && left.status === right.status);
};

/** Refresh current diagnostic facts without changing the committed revision. */
export const refreshActivePlanLiveFacts = (
  current: DeferredObjectiveActivePlanV1,
  diagnostic: ActivePlanObservation,
): DeferredObjectiveActivePlanV1 => {
  const reasonCode = resolveDiagnosticReasonCode(diagnostic, current.diagnosticReasonCode);
  const carChargeLimit = resolveCarChargeLimitOverlay(diagnostic, current.carChargeLimit);
  const liveCompletion = resolveLiveCompletion(diagnostic);
  const refreshed = withCarChargeLimit(
    withDiagnosticReasonCode({ ...current, liveCompletion }, reasonCode), carChargeLimit,
  );
  let previousStatus = current.pricePausePreviousStatus;
  if (!isSmartTaskPricePaused(refreshed)) previousStatus = undefined;
  else if (!isSmartTaskPricePaused(current)) previousStatus = effectivePlanStatusOf(current);
  if (current.diagnosticReasonCode === reasonCode
    && sameCarChargeLimit(current.carChargeLimit, carChargeLimit)
    && sameLiveCompletion(current.liveCompletion, liveCompletion)
    && current.pricePausePreviousStatus === previousStatus) return current;
  const { pricePausePreviousStatus: _drop, ...withoutPauseHistory } = refreshed;
  return previousStatus === undefined
    ? withoutPauseHistory
    : { ...withoutPauseHistory, pricePausePreviousStatus: previousStatus };
};
