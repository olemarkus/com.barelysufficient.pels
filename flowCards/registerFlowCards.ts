import type { SnapshotRefreshOptions } from '../lib/device/snapshotRefreshScheduler';
import { registerDeviceLimitCards } from './deviceLimitCards';
import { PriceLevel } from '../lib/price/priceLevels';
import type { PriceLevelChangesRead, PriceLevelLookahead } from '../lib/price/priceLevelUtils';
import type {
  DecoratedDeviceSnapshot,
  DeviceDescriptorRead,
  HomeBatteryControlCapability,
} from '../packages/contracts/src/types';
import type { DeferredObjectiveActivePlansV2 } from '../packages/contracts/src/deferredObjectiveActivePlans';
import type { FlowHomeyLike } from '../lib/utils/types';
import type { ReportSteppedLoadActualStepResult } from '../lib/executor/steppedCommandState';
import { registerExpectedPowerCard } from './expectedPower';
import { registerEvChargingPhaseCard } from './evChargingPhaseCard';
import { registerEvCarAssociationCards } from './evCarAssociationCards';
import type { SettingsUiRecommendationCarsRead } from '../packages/contracts/src/settingsUi/carLink';
import type { HeadroomCardQuery, HeadroomForDeviceDecision } from '../lib/plan/planHeadroomDevice';
import type { ObservedHeadroom } from '../lib/power/lastTotalPower';
import type { FlowInventoryDevice, FlowReportedCapabilityId } from '../lib/device/transport/flowReportedCapabilities';
import type { FlowBackedCapabilityReportOutcome } from '../lib/device/flowBackedCapabilityReport';
import { startRuntimeSpan } from '../lib/utils/runtimeTrace';
import type { CombinedHourlyPrice } from '../lib/price/priceTypes';
import type { Logger as PinoLogger } from '../lib/logging/logger';
import {
  registerBudgetExemptionCards,
  registerBudgetExemptionCondition,
  registerCapacityControlCondition,
  registerDeviceCapacityControlCards,
  registerManagedDeviceCondition,
} from './deviceSettingsCards';
import { registerCapacityShortfallSustainedTrigger } from './capacityShortfallCards';
import { registerPhaseCurrentCards } from './phaseCurrentCards';
import type { PhaseReadingTracker } from '../lib/power/phaseReading';
import type { PhaseMeter } from '../lib/power/mainFusePhaseSource';
import { registerFlowBackedDeviceCards } from './flowBackedDeviceCards';
import { registerDeadlineObjectiveCards } from './deadlineObjectiveCards';
import { registerAllowSmartTaskRescueCard } from './smartTaskRescueCard';
import { registerCapacityAndModeCards, registerOperatingModeChangedTrigger } from './modeCards';
import {
  registerFlowPriceCards,
  registerLowestPriceCards,
  registerPriceLevelCards,
} from './priceFlowCards';
import { registerEvSocCard, registerHeadroomForDeviceCard } from './headroomAndEvSocCards';
import { registerSteppedLoadCards } from './steppedLoadFlowCards';
import { registerTemperatureSettingsCards } from './temperatureSettingsCards';
import type { DeviceModeTargetEdit, ModeTargetSelection } from '../lib/home/modeDeviceTargetWrite';
import type { SmartTaskInProgressRead } from '../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type {
  DeferredObjectiveEndedBus,
  DeferredObjectiveHoursRemainingBus,
  DeferredObjectiveHoursRemainingTracker,
  DeferredObjectivePlanRevisionBus,
  DeferredObjectiveStatusBus,
} from '../lib/objectives/deferredObjectives';
import type { SmartTaskCommandPort } from '../lib/objectives/deferredObjectives/smartTaskCommands';

// Device-scoped objective writes the Flow cards delegate to. Both write the
// target device's OWN settings key + run the shared notify/flush
// chokepoint in `lib/objectives/deferredObjectives/objectiveWrite.ts` (wired with the
// app's recorders in appInit). A per-key write touches only that one device, so
// it cannot clobber a sibling task. An upsert can still REFUSE (an untrustworthy
// absence read, or a device outside the main home), so it forwards the
// `ObjectiveWriteOutcome`; the Flow cards throw on a refusal so Homey surfaces
// it rather than a silent (false) success. A clear never refuses.
export type ClearDeferredObjectiveForDevice = (params: {
  deviceId: string;
  deviceName: string | null;
}) => void;

export type FlowCardDeps = SmartTaskCommandPort & {
  homey: FlowHomeyLike;
  areFlowBackedCardsAvailable: () => boolean;
  structuredLog: {
    info: (payload: Record<string, unknown>) => void;
  };
  resolveModeName: (mode: string) => string;
  getAllModes: () => Set<string>;
  getCurrentOperatingMode: () => string;
  handleOperatingModeChange: (rawMode: string) => Promise<void>;
  getCurrentPriceLevel: () => PriceLevel;
  getPriceLevelChangesWithin: (window: PriceLevelLookahead) => PriceLevelChangesRead;
  recordPowerSample: (powerW: number) => Promise<void>;
  /**
   * Live headroom against the enabled capacity/grid ceiling, resolved by the
   * power owner (`resolveObservedHeadroom`): unmeasured, unlimited, or a
   * measured amount, each with the reading and limit behind it. The headroom
   * cards decide on this alone, and log the figures it carries.
   */
  getHeadroom: () => ObservedHeadroom;
  // Decorated: the runtime snapshot carries the app-layer step-command
  // decoration (`desiredStepId`) that the clamp-deviation check reads. The
  // runtime already returns decorated objects; the type just stops narrowing
  // them away.
  getSnapshot: () => Promise<DecoratedDeviceSnapshot[]>;
  /**
   * Identity + config, for the cards that select and configure a device rather
   * than read what it is doing. Separate from `getSnapshot` so a card asking
   * "which devices can take this setting" cannot reach an observation.
   */
  getDeviceDescriptors: () => Promise<DeviceDescriptorRead[]>;
  onSteppedLoadFlowCardUpdate: () => void;
  /**
   * The runtime-held Power-limit control map (`controllable_devices`), the one
   * the planner reads: already resolved, so a malformed stored value never
   * reads as a fresh, all-absent map.
   */
  getControllableDevices: () => Readonly<Record<string, boolean>>;
  confirmCarAssociation: (chargerId: string, carId: string) => void;
  isWaitingForCarAssociation: (chargerId: string) => boolean;
  getCarAssociationCarIds: (chargerId: string) => readonly string[];
  readCarAssociationCandidates: () => SettingsUiRecommendationCarsRead;
  /** Whether PELS can drive this home battery now (the battery control owner's `readControlCapability`). */
  readBatteryControl: (deviceId: string) => HomeBatteryControlCapability | 'not_battery';
  /** The modes a device's target temperature can be set in; `null` when they cannot be read. */
  listDeviceTargetModes: (deviceId: string) => string[] | null;
  /** Saves a device's target temperature in a mode of its own home's catalog. */
  setDeviceModeTarget: (deviceId: string, selection: ModeTargetSelection, targetC: number) => DeviceModeTargetEdit;
  /** Whether the device has a Smart task in progress, as a read that can say it could not tell. */
  readSmartTaskInProgress: (deviceId: string) => SmartTaskInProgressRead;
  /**
   * A temperature snapped to the device's own target range and step, as the
   * executor would write it. Throws for a device with no temperature target.
   */
  normalizeTemperatureTarget: (deviceId: string, temperatureC: number) => number;
  refreshSnapshot: (options?: SnapshotRefreshOptions) => Promise<void>;
  getHomeyDevicesForFlow: () => Promise<FlowInventoryDevice[]>;
  getHomeyDeviceForFlow: (deviceId: string) => Promise<FlowInventoryDevice | undefined>;
  reportFlowBackedCapability: (
    deviceId: string,
    capabilityId: FlowReportedCapabilityId,
    value: boolean | number | string,
  ) => FlowBackedCapabilityReportOutcome;
  reportSteppedLoadActualStep: (
    deviceId: string,
    stepId: string,
    planningPowerW?: number,
  ) => Promise<ReportSteppedLoadActualStepResult> | ReportSteppedLoadActualStepResult;
  setExpectedOverride: (deviceId: string, kw: number) => boolean;
  storeFlowPriceData: (kind: 'today' | 'tomorrow', raw: unknown) => {
    dateKey: string;
    storedCount: number;
    missingHours: number[];
  };
  // Required — the deadline / clear / rescue cards write each device's own
  // settings key through these (a per-key write cannot clobber a sibling).
  // Non-optional so a missing wiring is a build error, not a silent no-op.
  // Production always wires these via appInit.
  clearDeferredObjectiveForDevice: ClearDeferredObjectiveForDevice;
  // Durable multi-home membership used by the live `deadline_status_is`
  // guard. A transient Main-authority fence must not erase the status of an
  // existing task; only confirmed separate-meter membership returns false.
  isDeviceInMainHome: (deviceId: string) => boolean;
  // Current Main-home smart-task authority used by the task-creating card
  // autocompletes. This is stricter than durable membership: a transient
  // unresolved authority read returns false so a new task is not offered
  // while its enforcing write would be refused.
  hasMainHomeSmartTaskAuthority: (deviceId: string) => boolean;
  getDeferredObjectiveActivePlans: () => DeferredObjectiveActivePlansV2 | null;
  deferredObjectiveStatusBus: DeferredObjectiveStatusBus;
  deferredObjectivePlanRevisionBus: DeferredObjectivePlanRevisionBus;
  deferredObjectiveEndedBus: DeferredObjectiveEndedBus;
  deferredObjectiveHoursRemainingBus: DeferredObjectiveHoursRemainingBus;
  deferredObjectiveHoursRemainingTracker: DeferredObjectiveHoursRemainingTracker;
  evaluateHeadroomForDevice: (query: HeadroomCardQuery) => HeadroomForDeviceDecision;
  getCombinedHourlyPrices: () => CombinedHourlyPrice[];
  getTimeZone: () => string;
  getNow: () => Date;
  phaseReadings: PhaseReadingTracker | undefined;
  readPhaseMeter: () => PhaseMeter | null;
  getStructuredLogger: (component: string) => PinoLogger;
};

export function registerFlowCards(deps: FlowCardDeps): void {
  const stopSpan = startRuntimeSpan('flow_cards_register');
  try {
    registerExpectedPowerCard(deps);

    registerOperatingModeChangedTrigger(deps);
    registerPriceLevelCards(deps);
    registerHeadroomForDeviceCard(deps);
    registerCapacityAndModeCards(deps);
    registerEvSocCard(deps);
    if (deps.areFlowBackedCardsAvailable()) {
      registerFlowBackedDeviceCards(deps);
    }
    registerSteppedLoadCards(deps);
    registerEvChargingPhaseCard(deps);
    registerDeviceCapacityControlCards(deps);
    registerBudgetExemptionCards(deps);
    registerTemperatureSettingsCards(deps);
    registerManagedDeviceCondition(deps);
    registerCapacityControlCondition(deps);
    registerBudgetExemptionCondition(deps);
    registerFlowPriceCards(deps);
    registerLowestPriceCards(deps);
    registerDeadlineObjectiveCards(deps);
    registerAllowSmartTaskRescueCard(deps);
    // Last on purpose: this block is unguarded, so a registration that throws
    // takes out every card after it. The newest one goes at the end.
    registerCapacityShortfallSustainedTrigger(deps);
    registerEvCarAssociationCards(deps);
    registerPhaseCurrentCards(
      deps.homey.flow, deps.phaseReadings, deps.readPhaseMeter, deps.getNow, deps.getStructuredLogger('power'),
    );
  } finally {
    stopSpan();
  }
  registerDeviceLimitCards(deps);
}
