import type { SettingsPort, FlowPort, ApiPort } from '../ports/homeyRuntime';
import type { CarIdentificationState } from '../../packages/contracts/src/evCarLink';
import type { SteppedSettleDevice } from '../observer/steppedSettleSnapshot';
import type { Logger as PinoLogger } from '../logging/logger';
import type { SettingsUiPlanDeviceSnapshot } from '../../packages/contracts/src/settingsUi/plan';
import type { DeviceOverviewLogRecorder } from '../diagnostics/deviceActivityRecorder';
import type { PendingBinaryLiveDevice } from '../ports/controlCommandConfirmation';
import type {
  HomeBatteryCardRead,
  PlanServiceObservedReads,
} from '../observer/observedDeviceStateProjection';
import type { PelsStatus } from './pelsStatus';
import type { UnusedBuiltInControl } from '../device/builtInControlFlowGate';
import type { PriceLevel } from '../price/priceLevels';
import type { PlanEngine } from './planEngine';
import type { PlanInputDevice } from './planTypes';
import type {
  EvChargingState,
  DeviceControlAdapterSnapshot,
  SteppedLoadProfile,
} from '../../packages/contracts/src/types';
import type { SnapshotWarmupGate } from './snapshotWarmupGate';
import type { HomeId } from '../utils/settingsKeys';
import type { DevicePowerSetupRequirement } from '../ports/deviceConfigurationRead';

type PlanServicePlanEngine = Pick<
  PlanEngine,
  | 'getDeviceExecutionStates'
  | 'readChargingPhaseControl'
  | 'readChargingPhaseEnvelopes'
  | 'readChargingPhaseExecutionGate'
  | 'state'
  | 'buildDevicePlanSnapshot'
  | 'computePhysicalPowerLimit'
  | 'computeShortfallThreshold'
  | 'handleShortfall'
  | 'handleShortfallCleared'
  | 'applyPlanActions'
  | 'hasDischargeHoldReleaseWork'
  | 'isInverterReleaseRecoveryReady'
  | 'getPendingInverterReleaseCount'
  | 'hasPendingSharedChargingPause'
  | 'shouldApplyStablePlanActions'
  | 'hasExecutionWorkOutstanding'
  | 'getObservationRevision'
  | 'syncPendingTargetCommands'
  | 'syncPendingBinaryCommands'
  | 'syncSteppedCommands'
  | 'syncStorageCommands'
  | 'readStorageClaimHeld'
  | 'prunePendingTargetCommands'
  | 'retainContestedCommands'
  | 'observeRelayShed'
  | 'decoratePlanWithPendingTargetCommands'
  | 'hasPendingTargetCommands'
  | 'hasPendingBinaryCommands'
  | 'hasLastResortOffOwnership'
  | 'evaluateHeadroomForDevice'
  | 'syncHeadroomCardState'
  | 'syncHeadroomUsageObservation'
>;

/**
 * Injection contract owned by `PlanService` and shared with the rebuild
 * orchestration slice to keep their dependency edge acyclic. Setup callers
 * must provide the stable owning home and live service dependencies.
 *
 * Every queued operation establishes `homeId` in AsyncLocalStorage so
 * descendant planner/executor logs inherit it; see `notes/logging/README.md`.
 * Re-exported from `planService.ts` so existing importers retain one seam.
 */
export type PlanServiceDeps = {
  /**
   * Stable owner of this plan-operation queue. Every caller must supply it so
   * queued descendant logs can inherit `homeId` through AsyncLocalStorage.
   */
  homeId: HomeId;
  /** Main's device-only learning clock. Meter areas have no independent device sampler. */
  samplePriceOnlyDevices?: (nowMs: number) => void;
  homey: { settings: SettingsPort; flow: FlowPort; api: ApiPort };
  publishPelsStatus: (status: PelsStatus) => void;
  planEngine: PlanServicePlanEngine;
  getPlanDevices: () => PlanInputDevice[];
  /**
   * The observer's per-device reads, from their canonical owner rather than the
   * plan device: the accepted record for idle evidence (one device, without
   * projecting the whole home), and the settings-UI overview's plug state,
   * battery level, temperature and thermal direction. The plan device carries
   * the decisions made from these (`boostActive`), never the readings: there is
   * no raw `evChargingState` on it, and a temperature-control-disabled device,
   * projected to the planner as binary, still shows its external target and
   * measured temperature through this seam.
   */
  observed: PlanServiceObservedReads;
  /**
   * Whether the owner has granted PELS standing command authority over a
   * device: Power-limit control, or "Only PELS starts this device". Answers for
   * a device the plan does not carry, which the plan itself cannot.
   */
  hasStandingCommandGrant: (deviceId: string) => boolean;
  /** Whether the owner enabled Power-limit control for this managed device. */
  isCapacityControlEnabled: (deviceId: string) => boolean;
  /** The device owner's power setup requirement, for the Overview only. */
  getDevicePowerSetupRequirement: (deviceId: string) => DevicePowerSetupRequirement | null;
  // Minimal observer projection for binary confirmation; never raw transport
  // snapshots or plan devices.
  getSettleDevices: () => PendingBinaryLiveDevice[];
  /** The stepped axis's settle evidence; see `lib/observer/steppedSettleSnapshot.ts`. */
  getSteppedSettleDevices: () => readonly SteppedSettleDevice[];
  /**
   * The plug state reported by the CAR associated with this charger, when the
   * user has ticked one and the probe matched it. Absent means PELS has no car
   * to ask — which is a different thing from the car saying nothing, and the
   * card copy depends on the distinction (`notes/ev-charger-state-copy.md`).
   */
  getAssociatedCarChargingState: (deviceId: string) => EvChargingState | undefined;
  /** The charger was started and its car has taken no power since (`lib/device/evNoDrawWatch.ts`). */
  isCarNotTakingPower: (deviceId: string) => boolean;
  /** The charger's car charges on clearly less than it is offered (`lib/device/evOfferResponseWatch.ts`). */
  isCarDrawingBelowOffer: (deviceId: string) => boolean;
  /** Live device-owned wait state, used only for presentation and Activity. */
  getCarIdentificationState: (deviceId: string, nowMs: number) => CarIdentificationState;
  getCarAssociationCarIds: (deviceId: string) => readonly string[];
  /**
   * A home battery's card facts for the settings-UI overview: its control
   * surface from the transport and its own power and level from the observer.
   * `none` for every other device.
   */
  getHomeBatteryCard: (deviceId: string) => HomeBatteryCardRead;
  /** Live adapter-owned presentation; the plan's copy may predate a device event. */
  getDeviceControlAdapter: (deviceId: string) => DeviceControlAdapterSnapshot | undefined;
  /**
   * Why PELS does not set this device's level itself although it could
   * (`lib/device/builtInControlFlowGate.ts`). Presentation only.
   */
  getUnusedBuiltInControl: (deviceId: string) => UnusedBuiltInControl;
  /**
   * Whether the device's app refused Homey's control of its watt target, so
   * PELS plans it through its switch alone until the claim is retried
   * (`lib/device/targetPowerControlClaims.ts`). Presentation only.
   */
  isTargetPowerControlRefused: (deviceId: string) => boolean;
  /**
   * Whether the device's setup offers last resort, so its card asks for a
   * Maximum power rather than a Homey Energy figure. Presentation only.
   */
  isLastResortAvailable: (deviceId: string) => boolean;
  // Producer `deviceType` map for the settings-UI control-mode card selection
  // (the planner no longer carries `controlModel`). Built once per serialize from
  /** Confirmed producer profile for UI; excludes any planner-only probe rung. */
  getSteppedLoadProfileById: () => Map<string, SteppedLoadProfile>;
  /**
   * The EFFECTIVE (membership-gated) dry-run this home actuates on. Drives the
   * rebuild outcome AND the `dryRunEffective` the status blob publishes — there
   * used to be a second dep for the latter, supplied for meter areas and left
   * off for the main home, which is how the blob ended up encoding home kind in
   * a field's presence.
   */
  getCapacityDryRun: () => boolean;
  /**
   * The owner's Simulation setting, for presentation only. Card wording follows
   * the flag the owner switched and the Overview hero reads, not the effective
   * no-actuation posture above, which also folds in transient write fences.
   */
  readSimulationSetting: () => boolean;
  // The current hour's RESOLVED price level from ONE combined-series build;
  // see `PriceService.getCurrentHourPriceLevel`.
  getCurrentHourPriceLevel: () => PriceLevel;
  /** The tracker's sample stamp — gated consumers only, so it always exists. */
  getLastPowerUpdate: () => number;
  schedulePostActuationRefresh: () => void;
  structuredLog: PinoLogger;
  // In-memory recorder for the settings-UI device-log view. Captures the SAME
  // overview-transition change boundary the debug log uses, but is NOT gated
  // on the debug topic, so the view has data without the user enabling debug
  // logging first.
  deviceOverviewLogRecorder: DeviceOverviewLogRecorder;
  deviceDiagnostics?: {
    getOverviewStarvation?: (deviceId: string) => SettingsUiPlanDeviceSnapshot['starvation'] | null;
  };
  // The Overview's rescue gate for the published plan
  // (`SettingsUiPlanSnapshot.rescuableDeviceIds`): Main reads the live starved
  // list; a meter area has no rescue lane and binds none.
  readStarvationRescuableDeviceIds: () => string[];
  // Whether this service drives the shared settings-UI realtime `plan_updated`
  // channel. The settings UI reads ONE `plan_updated` stream (the main home's
  // plan); a sub-home capacity bundle (R7b) must NOT clobber it with its own
  // partitioned plan payload, so it binds `false` and emits a scoped home-id
  // invalidation instead.
  emitsUiRealtime: boolean;
  // Hold the first plan rebuild until the first device snapshot resolves (or
  // a bounded timeout expires). Without the gate, a price/settings/realtime
  // trigger that arrives between `initDeviceManager` and the first snapshot
  // refresh runs the planner against an empty snapshot and publishes a
  // one-cycle `deferred_objective_unknown reasonCode:objective_missing_device`
  // status, which fires a spurious `waiting → unachievable` flow trigger.
  snapshotWarmupGate: SnapshotWarmupGate;
  /**
   * Whether a plan may be built at all this cycle. Owned and answered by the
   * wiring layer; the planner does not know what it is waiting on, and must not
   * grow a branch that asks.
   *
   * It exists so the planner never has to model "there is no measurement":
   * every power value it receives is a real one, so nothing on `PlanContext`
   * needs to be nullable or discriminated for an absence that a closed gate has
   * already excluded. See `lib/power/powerMeasurementGate.ts` for the production
   * implementation and the rule it serves.
   *
   * REQUIRED. It was briefly optional, on the theory that callers predating it
   * wanted the old always-build behavior — but every construction site, in
   * production and in tests, wires one. An optional here buys nothing and costs
   * the guarantee: a `?.isOpen() === false` reads as "unmeasured means build
   * anyway", which is the exact case this gate exists to stop. A test that wants
   * an ungated build says so by passing an always-open gate.
   */
  readOperatingMode: () => import('../../packages/contracts/src/homeOperatingMode').HomeOperatingModeState | null;
  planBuildGate: { isOpen: () => boolean };
};
