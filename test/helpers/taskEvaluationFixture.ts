import { collectBudgetOverlays } from '../../lib/objectives/deferredObjectives/taskBudgetOverlay';
import type { DailyBudgetUiPayload } from '../../packages/contracts/src/dailyBudgetTypes';
import { TaskPlanningTurns } from '../../lib/objectives/deferredObjectives/taskPlanningTurns';
import { taskReaderDefaults } from './taskEvaluationDefaults';
import { buildDeferredObjectiveDiagnostics } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import type {
  TaskEvaluationSnapshot, TaskEvaluationReaders,
} from '../../lib/objectives/deferredObjectives/taskEvaluationInputs';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { resolveObjectiveDeviceInputs, type ObjectiveDeviceInput, type ObjectiveDeviceSource } from '../../lib/objectives/types';
import type { PowerTrackerState } from '../../lib/power/tracker';

import type { TaskEvaluationLane } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';

export const SERVING_LANE = { kind: 'serving' } as const;

// The flat shape specs build a cycle from: its snapshot and readers together,
// with a shared roster owner for multi-cycle scenarios. Runtime keeps
// the snapshot, readers and lane apart; a fixture is easier to read and override in one literal.
export type TaskEvaluationFixture = Omit<TaskEvaluationSnapshot,
  'allocationRoster' | 'devices' | 'priceBasis' | 'drawsBetweenBookings' | 'budgetOverlays' | 'profiles'>
& Omit<TaskEvaluationReaders, 'prefersContinuousCharging'
  | 'getPlanPriceCostDisplay' | 'deviceHourlyEnergy' | 'getEnergyIdleState' | 'hasClaimedPeriod' | 'getDeviceConstraint'> & {
  // Omitted: the device sets no constraint of its own.
  getDeviceConstraint?: TaskEvaluationReaders['getDeviceConstraint'];
  // Omitted: no history, so a lower-ranked device keeps its maximum step.
  deviceHourlyEnergy?: TaskEvaluationReaders['deviceHourlyEnergy'];
  // Omitted: no goal has started heating.
  hasClaimedPeriod?: TaskEvaluationReaders['hasClaimedPeriod'];
  getEnergyIdleState?: TaskEvaluationReaders['getEnergyIdleState'];
  powerTracker: PowerTrackerState;
  dailyBudgetSnapshot: DailyBudgetUiPayload | null;
  priceBasis?: TaskEvaluationSnapshot['priceBasis'];
  // Omitted: every task holds its device between its bookings.
  drawsBetweenBookings?: TaskEvaluationSnapshot['drawsBetweenBookings'];
  devices: readonly (ObjectiveDeviceInput
    | (ObjectiveDeviceSource & Pick<ObjectiveDeviceInput, 'currentDrawKw' | 'thermalDirection'>))[];
  prefersContinuousCharging?: TaskEvaluationReaders['prefersContinuousCharging'];
  // Omitted: a roster that has seen nothing, as on a fresh runtime.
  allocationRosterOwner?: TaskAllocationRoster;
  // Omitted: nothing asked yet, as on a fresh runtime.
  currentPeriodNeedChecks?: CurrentPeriodNeedChecks;
};

/** Evaluate one real planning turn by default. Multi-cycle fixtures reuse their queue. */
export const buildFixtureDiagnostics = (
  fixture: TaskEvaluationFixture,
  lane: TaskEvaluationLane = { kind: 'scheduled', turns: new TaskPlanningTurns() },
): ReturnType<typeof buildDeferredObjectiveDiagnostics> => {
  const {
    prefersContinuousCharging = () => false,
    buildPriceHorizon,
    getPrioritiesForDevices,
    resolveDeviceExclusion,
    getStallClassification,
    hasObservedTask,
    hasClaimedPeriod = taskReaderDefaults.hasClaimedPeriod,
    getDeliveredEnergyKWh,
    isReservationSuppressed,
    getEnergyIdleState = taskReaderDefaults.getEnergyIdleState,
    getDeviceConstraint = taskReaderDefaults.getDeviceConstraint,
    deviceHourlyEnergy = taskReaderDefaults.deviceHourlyEnergy,
    allocationRosterOwner,
    currentPeriodNeedChecks = new CurrentPeriodNeedChecks(),
    devices,
    dailyBudgetSnapshot,
    powerTracker,
    ...snapshot
  } = fixture;
  const objectiveDevices = devices.flatMap((device) => 'energyIdleCapable' in device
    ? [device] : resolveObjectiveDeviceInputs([device], () => device.thermalDirection));
  const { objectiveProfiles, carObjectiveProfiles } = powerTracker;
  const owner = allocationRosterOwner ?? new TaskAllocationRoster(() => new Date(snapshot.nowMs));
  if (lane.kind !== 'preview') {
    owner.observe(objectiveDevices, snapshot.nowMs, (deviceId) => resolveDeviceExclusion(deviceId) !== null);
    owner.retainObjectiveDeviceIds(new Set(Object.keys(snapshot.settings.objectivesByDeviceId)));
  }
  return buildDeferredObjectiveDiagnostics(
    {
      priceBasis: 'planning', drawsBetweenBookings: () => false, ...snapshot, devices: objectiveDevices, allocationRoster: owner.read(snapshot.nowMs),
      profiles: { objectiveProfiles, carObjectiveProfiles },
      budgetOverlays: snapshot.priceBasis === 'import' ? [] : collectBudgetOverlays(dailyBudgetSnapshot),
    },
    {
      ...taskReaderDefaults,
      prefersContinuousCharging,
      buildPriceHorizon,
      getPrioritiesForDevices,
      resolveDeviceExclusion,
      getStallClassification,
      hasObservedTask,
      hasClaimedPeriod,
      getDeliveredEnergyKWh,
      isReservationSuppressed,
      getEnergyIdleState,
      getDeviceConstraint,
      deviceHourlyEnergy,
    },
    lane.kind === 'preview' ? lane : { ...lane, needChecks: currentPeriodNeedChecks },
  );
};
