import type {
  DeferredObjectiveActivePlanStatusV1, DeferredObjectivePlanInterval,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ModePreparationPlanDevice } from '../../../packages/contracts/src/schedules';
import type {
  ModePreparationOccurrence, ModePreparationPreviewParticipant,
  ModePreparationReadiness, ModePreparationReadinessTarget,
} from '../../ports/modePreparation';
import { actionHours, type RecordedDevicePlan, type RecordedDevicePlans } from './deviceCommitment';

export type { ModePreparationModeReads } from './modePreparationMilestones';

const preparationRisk = (atRisk: boolean, planStatus?: DeferredObjectiveActivePlanStatusV1): { atRisk?: true } => (
  atRisk || planStatus === 'at_risk' || planStatus === 'cannot_meet' ? { atRisk: true } : {}
);

export const readModePreparationReadiness = (
  targets: readonly ModePreparationReadinessTarget[],
  readTemperature: (deviceId: string) => number | undefined,
): ModePreparationReadiness => ({
  total: targets.length,
  ready: targets.filter(({ deviceId, targetC }) => {
    const current = readTemperature(deviceId);
    return current !== undefined && current >= targetC - 0.5;
  }).length,
});

function preparationBooking(
  plan: RecordedDevicePlan | undefined,
  occurrence: ModePreparationOccurrence,
  goalKey: string | undefined,
): { planStatus?: DeferredObjectiveActivePlanStatusV1; hours: readonly DeferredObjectivePlanInterval[] } | undefined {
  if (!plan?.latest || plan.pending) return undefined;
  const { authority, latest } = plan;
  if (authority && authority.goals.length > 1) {
    const projection = authority.preparationProjections?.find(
      ({ goalIndex }) => authority.goals[goalIndex] === goalKey,
    );
    if (!projection) return undefined;
    const hours = actionHours({ ...authority, actions: projection.actionIndices.map((i) => authority.actions[i]!) });
    return { planStatus: projection.planStatus, hours };
  }
  if (goalKey !== undefined && authority?.goals[0] !== goalKey) return undefined;
  if (plan.preparation?.scheduleId !== occurrence.scheduleId || plan.deadlineAtMs !== occurrence.atMs
    || plan.preparation.mode !== occurrence.mode) return undefined;
  return latest;
}

export const readSmartModePreparationPreview = (
  participants: readonly ModePreparationPreviewParticipant[],
  occurrence: ModePreparationOccurrence,
  plans: RecordedDevicePlans,
  modeTargets: Readonly<Record<string, number>>,
  nowMs: number,
): ModePreparationPlanDevice[] => participants.flatMap<ModePreparationPlanDevice>((participant) => {
  const { deviceId, deviceName, targetC, atRisk, goalKey } = participant;
  const fromC = modeTargets[deviceId];
  if (fromC === undefined) return [];
  const row = { deviceId, name: deviceName, fromC, targetC };
  const pending = { ...row, ...preparationRisk(atRisk), state: 'awaiting_booking' as const };
  const plan = preparationBooking(plans.plansByDeviceId[deviceId], occurrence, goalKey);
  if (!plan) return [pending];
  const plannedRow = { ...row, ...preparationRisk(atRisk, plan.planStatus) };
  const slot = plan.hours.find((hour) => hour.endsAtMs > nowMs && hour.plannedKWh > 0);
  if (!slot) return [{ ...plannedRow, state: 'awaiting_booking' }];
  return slot.startsAtMs > nowMs
    ? [{ ...plannedRow, state: 'estimated', startAtMs: slot.startsAtMs }]
    : [{ ...plannedRow, state: 'preparing' }];
});

/** Show which temperature policy is in force for each preparation row right now. */
export const applySmartPreparationTemperatureHolds = (
  rows: readonly ModePreparationPlanDevice[],
  readHold: (deviceId: string) => 'override' | 'manual_temperature_hold' | undefined,
): ModePreparationPlanDevice[] => rows.map((row) => {
  const { deviceId, name, fromC, targetC } = row;
  const state = readHold(deviceId);
  return state === undefined ? row : { deviceId, name, fromC, targetC, state };
});
