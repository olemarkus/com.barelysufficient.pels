import type { ModePriorityOrder } from '../../../packages/shared-domain/src/settings/modePriorities';
import type {
  DeferredObjectivePreparationOrigin,
  DeferredObjectiveRoster,
  DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeliveredEnergyReader } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { EnergyTaskIdleState } from '../../../packages/contracts/src/taskDelivery';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import type { DeviceHourlyEnergySource } from '../../ports/deviceHourlyEnergy';
import type { ObjectiveProfiles } from '../profileLadder';
import type { ObjectiveDeviceInput } from '../types';
import type { DrawsBetweenBookings } from './admission';
import type { TaskAllocationRosterSnapshot } from './taskAllocationRoster';
import type { TaskReservationReader } from './taskDeliveryState';
import type { BudgetOverlay } from './taskBudgetOverlay';
import type { TariffBackgroundForecast } from './policyHorizon';
import type { RecordedDevicePlans } from './deviceCommitment';
import type { ChargingContinuityAllowance, ChargingContinuityPreference } from './priorityAllocation';
import type { ResolveObjectiveDeviceExclusion } from './deviceExclusion';
import type { TaskDeviceConstraint } from '../../../packages/contracts/src/taskDelivery';
import type {
  BuildPriceHorizon, DeferredObjectiveStallClassificationReader, TaskPriceBasis,
} from './diagnosticTypes';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';

// What a task evaluation reads: the cycle's snapshot and the lane's readers.
// The coordinator and the evaluation steps below it share these shapes, so
// they live apart from every evaluation implementation.

export type StampedPreparationGoal = StoredObjectiveEntry & {
  goalIdentity: GoalIdentity;
  preparation: DeferredObjectivePreparationOrigin;
};

export type EnergyTaskIdleReader = (
  deviceId: string, deadlineAtMs: number, identity?: GoalIdentity,
) => EnergyTaskIdleState | undefined;

/** The shared facts used to order goals and validate their committed actions. */
export type TaskAllocationSnapshot = {
  operatingGeneration?: number;
  nativePriceRevision?: string;
  allocationRoster: TaskAllocationRosterSnapshot;
  nowMs: number;
  devices: ObjectiveDeviceInput[];
  settings: DeferredObjectiveRoster;
  preparationGoals?: ReadonlyMap<string, readonly StampedPreparationGoal[]>;
  profiles: ObjectiveProfiles;
  activePlans: RecordedDevicePlans;
  // Configured limits and the active month-end override used by the policy
  // horizon and reservation ledger.
  powerLimits: ScheduledPowerLimits;
};

// What one evaluation cycle observed, shared by every task evaluated in it.
export type TaskEvaluationSnapshot = TaskAllocationSnapshot & {
  priceBasis: TaskPriceBasis;
  drawsBetweenBookings: DrawsBetweenBookings;
  timeZone: string;
  budgetOverlays: readonly BudgetOverlay[];
  tariffBackground?: TariffBackgroundForecast;
  priceOptimizationEnabled: boolean;
  // Whether the home has solar production; see `DeferredObjectivePolicyHorizonInputs`.
  hasSolarProduction: boolean;
};

// The readers an evaluation consults, supplied once by the lane that owns them.
export type TaskEvaluationReaders = {
  prefersContinuousCharging: (deviceId: string) => ChargingContinuityPreference;
  getPlanPriceCostDisplay: () => ChargingContinuityAllowance['costDisplay'];
  // Price-layer source for the allocation horizon (price + grid). The snapshot's
  // daily budget is only the optional budget overlay.
  buildPriceHorizon: BuildPriceHorizon;
  // Current mode-catalog priority producer. The batch allocator projects its
  // complete visible-plus-grace roster to unique relative ranks on every read.
  getPrioritiesForDevices: (deviceIds: readonly string[]) => ModePriorityOrder;
  // Idle-classifier reader. A task whose device is parked at its target holds
  // no timed task booking; the device returns to ordinary control, where its
  // maximum known step is reserved for lower-priority tasks. Every allocation
  // path passes the reader so lifecycle, decoration and preview agree on that
  // transition. Reporting projects the resolved completion separately.
  getStallClassification: DeferredObjectiveStallClassificationReader;
  // The device's own report that it stopped taking energy (the car behind a
  // charger stopping at its limit or on its own), from the device layer.
  getDeviceConstraint: (deviceId: string) => TaskDeviceConstraint;
  // History has observed this exact obligation, whether or not prices permitted allocation.
  hasObservedTask: (deviceId: string, objective: DeferredObjectiveSettingsEntry) => boolean;
  // The goal has claimed a period, so its heating has started (`continuousHeating.ts`).
  hasClaimedPeriod: (deviceId: string, objective: DeferredObjectiveSettingsEntry) => boolean;
  // Durable device-exclusion resolver (this leafward subsystem reads neither
  // home membership nor the managed-device map itself). A non-null answer
  // short-circuits the diagnostic to `unknown` with that exclusion's dedicated
  // code (see `deviceExclusion.ts`); answering `null` everywhere changes nothing.
  resolveDeviceExclusion: ResolveObjectiveDeviceExclusion;
  // What each device normally uses by local hour, adjusted for outdoor
  // temperature: a task's step leaves this to the devices ranked below it.
  deviceHourlyEnergy: Pick<DeviceHourlyEnergySource, 'read'>;
  getDeliveredEnergyKWh: DeliveredEnergyReader;
  isReservationSuppressed: TaskReservationReader;
  getEnergyIdleState: EnergyTaskIdleReader;
};
