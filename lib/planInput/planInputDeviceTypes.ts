import type { ChargeSessionEvidence } from '../../packages/contracts/src/evCarLink';
import type { ObservedCurrentStateInput } from '../observer/observedState';
import type {
  BinaryCommandabilityProjection,
  BinaryCommandabilityProjectionInput,
} from '../plan/admission/binaryCommandReachability';
import type { DeviceControlSettingsRead } from '../device/deviceControlSettings';
import type { PriceOptimizationConfig } from '../../packages/contracts/src/priceOptimizationSettings';
import type { PowerCalibrationSnapshot } from '../../packages/contracts/src/powerCalibration';
import type { AssociatedCarDecoration } from '../../packages/contracts/src/types';
import type {
  ChargerCurrentHandoffEvidence,
  PlanInputDeviceBase,
  StoragePlanInputKind,
} from '../../packages/planner-types/src/planInputDevice';
import type { StorageLaneBinding } from '../ports/batteryControlOwner';
import type { CarOfferTrial } from '../device/evCarOfferLimits';
import type { PlanInputSnapshotDevice } from './runtimeDeviceRead';
import type { ShedBehavior, SteppedClusterFields } from '../plan/planTypes';
import type { PlanInputDevice } from '../plan/planTypes';
import type { PhaseFootprint } from '../../packages/planner-types/src/phaseFootprint';
import type { ContinuousBatteryPlanRead } from '../../packages/contracts/src/continuousBatteryPlan';

/** Required owner reads used by the planner-input projection. */
export type PlanInputProjectionSource = {
  getNow: () => Date;
  isWaitingForCarAssociation: (deviceId: string) => boolean;
  /** Whether a charger's car has left its running offer unanswered (`DeviceTransport.isCarNotTakingPower`). */
  isCarNotTakingPower: (deviceId: string) => boolean;
  /** Whether a charger's car followed a change of its offer in this connection (`EvCarOfferLimits.followsOffer`). */
  doesCarFollowOffer: (deviceId: string) => boolean;
  /** Where a charger's car's step-ups become trials (`EvCarOfferLimits.readCarOfferTrial`). */
  readCarOfferTrial: (deviceId: string) => CarOfferTrial | undefined;
  readChargerCurrentHandoff: (deviceId: string) => ChargerCurrentHandoffEvidence | undefined;
  /** When an EV charger's current connection started; absent when it is not plugged in. */
  readChargerConnectedAtMs: (deviceId: string) => number | undefined;
  /**
   * What a charger's car has shown this plug session (`DeviceTransport.readChargeSession`):
   * its highest known battery level, and a reported limit it stopped itself at.
   */
  readChargeSession: (deviceId: string) => ChargeSessionEvidence | undefined;
  /** Homey's control of a watt-stepped device, from its owner (`DeviceTransport.getTargetPowerControlClaim`). */
  getTargetPowerControlClaim: (deviceId: string) => 'needed' | 'refused' | undefined;
  /**
   * A charging installation's level in watts on its main's ladder, read from
   * the main by its owner (`ChargingCurrentControl.installationLevelW`);
   * `undefined` when unreadable or for a device that is not a main.
   */
  readChargingInstallationLevelW: (deviceId: string) => number | undefined;
  getPowerCalibrationSnapshot: () => PowerCalibrationSnapshot;
  /**
   * The owner's device-control settings: target-power, boost and charge-target
   * configs, start policies, budget exemptions, and the battery's own
   * Power-limit control gate (`isBatteryPowerLimitEnabled`),
   * never through `isCapacityControlEnabled`, which vetoes every battery.
   */
  deviceControl: DeviceControlSettingsRead;
  getPriceOptimizationSettings: (deviceId: string) => PriceOptimizationConfig | undefined;
  /** The Main home runs without a whole-home meter. */
  isPriceOnly: () => boolean;
  isSurplusPoolReachable: () => boolean;
  /** Whether the home's panels have settled into not producing (`SurplusPoolRead.havePanelsStopped`). */
  havePanelsStopped: () => boolean;
  getShedBehavior: (deviceId: string) => ShedBehavior;
  isCapacityControlEnabled: (deviceId: string) => boolean;
  readContinuousBatteryPlan: (deviceId: string) => ContinuousBatteryPlanRead;
  resolveManagedState: (deviceId: string) => boolean;
  isExternalOffHoldActive: (deviceId: string, device: ObservedCurrentStateInput) => boolean;
  /** What PELS has settled for this device's phases (`lib/phaseFootprint/`), when it has. */
  getLearnedPhaseFootprint: (deviceId: string) => PhaseFootprint | undefined;
};

/** A home battery's storage cluster, or none: "no cluster" is the whole of "no lever". */
export type StorageClusterFields = StoragePlanInputKind | Record<string, never>;

/** Resolved main-home or capacity-only policy for one projection. */
export type ToPlanDeviceOptions = {
  surplusPostureEnabled: boolean;
  /** Home-battery control is Main only: a meter area projects no storage lever. */
  storage: StorageLaneBinding;
  projectCommandability: (params: BinaryCommandabilityProjectionInput) => BinaryCommandabilityProjection;
};

/** Planner input as served (`PlanInputSnapshotDevice`), plus the associated car the producer decorates on. */
export type ToPlanDeviceInput = PlanInputSnapshotDevice & AssociatedCarDecoration
  & Pick<PlanInputDeviceBase, 'chargingInstallationLoad'>;
export type UnrankedPlanInputDevice = Omit<PlanInputDevice, 'priority'>;

/**
 * The planner-input fields the projection resolves from owner reads, already in
 * the contract's own shape (optional flags present only when set), so
 * `assemblePlanInputDevice` lays them over the device rather than re-listing them.
 */
export type ResolvedPlanInputFacts = Pick<PlanInputDeviceBase,
  | 'currentState' | 'confirmedNotDrawing' | 'commandableNow' | 'commandabilityReason'
  | 'objectiveKind' | 'objectiveSessionInactive' | 'waitingForCarAssociation' | 'stateOfChargeSessionHighPercent'
  | 'boostSupported' | 'boostRequested'
  | 'canSetControlResolved' | 'startPolicy' | 'control' | 'startPolicyInForce' | 'chargeTargetHold'
  | 'surplusOnly' | 'surplusTracking' | 'externalOffHoldActive' | 'steppedLadderMissing'
  | 'highestReachedPowerKw' | 'bookingLoadProfile' | 'stepUpSparePowerOnly'
  | 'chargerCurrentHandoff'
  | 'carCurrentRangeUnavailable' | 'targetPowerClaimNeeded' | 'phaseFootprint' | 'chargingDrawPhases'
  | 'stepPowerCalibration' | 'hasStandingDemand' | 'residualKw' | 'budgetExempt' | 'lastResort'>
  & SteppedClusterFields
  // Not `StorageClusterFields`: its empty member is `Record<string, never>`,
  // which no object carrying the fields above can satisfy.
  & (StoragePlanInputKind | { storage?: never });
