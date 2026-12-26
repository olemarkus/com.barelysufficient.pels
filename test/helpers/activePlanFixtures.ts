import {
  resolveSmartTaskAssessment, resolveSmartTaskListStatus,
} from '../../packages/shared-domain/src/smartTaskCopy/listStatus';
import type {
  DeferredObjectiveActivePlanTrajectory,
  DeferredObjectiveActivePlanV1,
  DeliveredEnergyReader,
  ResolvedDeferredObjectiveActivePlanV1,
  ResolvedDeferredObjectiveActivePlansV2,
  TaskAllocationRevisionContext,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { toResolvedActivePlan } from '../../packages/shared-domain/src/deferredActivePlanResolvedView';

/**
 * A stored plan as a test writes it, optionally with the live trajectory the
 * UI assembler stitches on from the plan-history recorder. Resolved by
 * `resolveActivePlanFixture` exactly as the assembler resolves a plan.
 */
export type ActivePlanFixture = DeferredObjectiveActivePlanV1 & Partial<DeferredObjectiveActivePlanTrajectory>;

/** No energy delivered yet: the delivery count for a run it has not opened. */
export const nothingDelivered: DeliveredEnergyReader = () => 0;

export const resolveActivePlanFixture = (
  fixture: ActivePlanFixture,
  readDeliveredEnergy: DeliveredEnergyReader = nothingDelivered,
): ResolvedDeferredObjectiveActivePlanV1 => {
  const { startProgressValue, progressSamples, ...plan } = fixture;
  const trajectory = startProgressValue === undefined && progressSamples === undefined
    ? null
    : { startProgressValue: startProgressValue ?? null, progressSamples: progressSamples ?? [] };
  return toResolvedActivePlan(plan, readDeliveredEnergy, trajectory);
};

export const resolveActivePlanFixtures = (
  plansByDeviceId: Record<string, ActivePlanFixture>,
  readDeliveredEnergy: DeliveredEnergyReader = nothingDelivered,
): ResolvedDeferredObjectiveActivePlansV2 => ({
  version: 2,
  plansByDeviceId: Object.fromEntries(
    Object.entries(plansByDeviceId).map(([deviceId, plan]) => [
      deviceId,
      resolveActivePlanFixture(plan, readDeliveredEnergy),
    ]),
  ),
});

export const fixtureListStatus = (
  plan: Parameters<typeof resolveSmartTaskAssessment>[0] & Pick<Parameters<typeof resolveSmartTaskListStatus>[0], 'latest'>,
  nowMs: number,
) => resolveSmartTaskListStatus({ latest: plan.latest, report: resolveSmartTaskAssessment(plan) }, nowMs);

export const allocationContextFixture = (objectiveSignature: string): TaskAllocationRevisionContext => ({
  kind: 'revision', operating: null, capacity: null, higherClaims: [],
  roster: [{ deviceId: 'device', priority: 1, objectiveSignature, goalKeys: [objectiveSignature], usableEvBatteryKWh: null }],
});
