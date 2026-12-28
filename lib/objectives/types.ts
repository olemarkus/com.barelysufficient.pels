import type { DeferredObjectiveSettingsKind } from '../../packages/contracts/src/deferredObjectiveSettings';
import type {
  DeviceControlModel,
  ExpectedPowerSource,
  ObservedStateOfCharge,
  SteppedLoadProfile,
  ThermalDirection,
} from '../../packages/contracts/src/types';
import type { ObjectiveProfileProgressDirection } from '../../packages/contracts/src/objectiveProfileTypes';
import type { ChargingPhaseEnvelope } from '../../packages/planner-types/src/chargingPhases';
import type { DeviceControlPosture, PlanInputDeviceBase } from '../../packages/planner-types/src/planInputDevice';

export type {
  DeviceObjectiveProfile,
  DeviceObjectiveProfileSample,
  ObjectiveProfileBand,
  ObjectiveProfileConfidence,
  ObjectiveProfileSampleObservation,
  ObjectiveProfileStat,
} from '../../packages/contracts/src/objectiveProfileTypes';

export type ObjectiveProgressDirection = ObjectiveProfileProgressDirection;
export type ObjectiveProgressDirectionRead = ObjectiveProgressDirection | 'unknown';

export const isDeferredObjectiveKind = (value: unknown): value is DeferredObjectiveSettingsKind => (
  value === 'temperature' || value === 'ev_soc' || value === 'energy'
);

// A battery level and an amount of energy delivered only ever rise; only a
// temperature can be driven down (a cooling thermostat).
export const resolveObjectiveProgressDirection = (params: {
  objectiveKind: DeferredObjectiveSettingsKind;
  thermalDirection: ThermalDirection;
}): ObjectiveProgressDirection => (
  params.objectiveKind !== 'temperature' || params.thermalDirection === 'heating'
    ? 'increasing'
    : 'decreasing'
);

export const resolveObjectiveProgressDirectionRead = (params: {
  objectiveKind: DeferredObjectiveSettingsKind;
  thermalDirection: ThermalDirection | 'unknown';
}): ObjectiveProgressDirectionRead => {
  if (params.objectiveKind !== 'temperature') return 'increasing';
  if (params.thermalDirection === 'unknown') return 'unknown';
  return resolveObjectiveProgressDirection({
    objectiveKind: params.objectiveKind,
    thermalDirection: params.thermalDirection,
  });
};

/**
 * Narrow device-data contract the smart-task controller reads to compute
 * lifecycle (progress, hours-remaining, feasibility, step power). It is the
 * subset of planner device data the controller actually consumes, declared
 * independently so the controller does not import `lib/plan` — the precondition
 * for relocating it out of the planner into a leafward peer
 * (`no-objectives-to-peer-except-power`). The objective boundary selects devices
 * with a power reading and attaches the observer-resolved thermal direction;
 * source devices therefore do not satisfy this contract by width-subtyping.
 *
 * **The boundary projection is load-bearing: every required field must be
 * resolved there, and every forwarded field must survive its source contract.**
 * An optional source field can still be stripped without a type error and then
 * read as `undefined` forever. That is exactly how the `evChargingState` read
 * died silently once `toPlanDevice` began stripping the raw plug-state — tsc
 * saw a satisfied contract while an unplugged charger went a whole night
 * reported as a stale reading. Prefer a producer-resolved answer
 * (`objectiveSessionInactive`, `steppedLadderMissing`)
 * over a raw observed value, and never widen this type on the strength of a
 * comment upstream: check the producer.
 *
 * Kept deliberately separate from `PlanInputDevice` per the architecture
 * boundary (AGENTS.md: accept duplication when consolidation would cross a
 * layering boundary). `stepPowerCalibration` carries the one learned figure per
 * step, and it sizes objective ENERGY only (`usefulPowerKw`, planning speed).
 * Physical capacity is reserved at the step's nameplate (`admissionPowerKw`), the
 * same price the planner puts on the rung; this layer is now the field's only
 * reader.
 *
 * See notes/state-management/deferred-objective-lifecycle-carveout.md.
 */
export type ObjectiveDeviceInput = {
  usableEvBatteryKWh?: number;
  associatedCar?: PlanInputDeviceBase['associatedCar'];
  /** Future permissions set admission geometry. A sole matching live rung supplies learned delivery. */
  permittedChargingEnvelopes?: readonly ChargingPhaseEnvelope[];
  controlAdapter?: PlanInputDeviceBase['controlAdapter'];
  chargingPhaseControl?: import('../../packages/contracts/src/chargingPhases').ChargingPhaseRead;
  id: string;
  name: string;
  // Both are read only through the shared kind predicates — `isEvDevice` and
  // `isTemperatureControlDevice` (`objectiveSteps` / `planningSpeed`). Required,
  // as on `PlanInputDevice`: when the EV identity was an optional class it went
  // missing from planner input and nothing noticed.
  isEvCharger: boolean;
  deviceType: 'temperature' | 'onoff';
  /** The projected relay and sized-load facts allow an energy task to watch for an idle load. */
  energyIdleCapable: boolean;
  steppedLoadProfile?: SteppedLoadProfile;
  /** Set while the ladder ends in a step the charger has not reached; see `PlanInputDevice`. */
  highestReachedPowerKw?: number;
  /** The ladder future bookings use while the live one is cut to the car's present draw; see `PlanInputDevice`. */
  bookingLoadProfile?: SteppedLoadProfile;
  /**
   * Producer-resolved "there is no creditable session to make progress in",
   * structurally assignable from `PlanInputDevice`. A plain boolean carrying no
   * reason code and no device-kind vocabulary, so this layer never asks what a
   * plug is — see the twin docblock on `PlanInputDevice` for why it is this
   * question and not `commandableNow`.
   *
   * REQUIRED, and that is the point. It replaced a read of `evChargingState`,
   * which this type declared as optional and documented as "forwarded unchanged
   * on the `PlanInputDevice` that reaches this layer". That was false —
   * `toPlanDevice` strips the raw plug-state — and because `PlanInputDevice` is
   * assigned here structurally, the stripped optional field simply read
   * `undefined` forever instead of failing to compile. The branch was dead and
   * an unplugged charger reported `objective_progress_stale` for whole task
   * windows. Every field here must be one the producer resolves, and one whose
   * absence tsc would catch.
  */
  objectiveSessionInactive: boolean;
  /** Device owner reports a connected charger waiting to identify a selected car. */
  waitingForCarAssociation: boolean;
  /** Observer-resolved direction of temperature demand, attached at the objective boundary. */
  thermalDirection: ThermalDirection;
  /**
   * Producer-resolved step-ladder gap, structurally assignable from
   * `PlanInputDevice`: `true` when the device is configured as a stepped load but
   * no live ladder resolved this cycle. The smart-task stack must tell that apart
   * from "never stepped" — a stepped device without its ladder has no rate to
   * plan against, so `resolveObjectiveSteps` answers "no steps" and
   * `resolvePlanningSpeedKw` answers "no speed", and a COMMITTED task is served
   * its frozen plan instead of collapsing to `unknown`.
   */
  steppedLadderMissing?: true;
  /**
   * Producer-resolved draw when running, structurally assignable from
   * `PlanInputDevice`. Required, like it is there: `estimatePower` ends its
   * ladder on a default, so a smart task never has to invent a rate for a
   * device nobody described.
   */
  expectedPowerKw: number;
  planningPowerKw?: number;
  /**
   * What PELS may do with the device, structurally assignable from
   * `PlanInputDevice`. A device with no standing command authority (Power limit
   * off, or a battery or panel) draws as background, which the forecast already
   * holds, so a lower task reserves nothing more for it.
   */
  control: DeviceControlPosture;
  /**
   * Producer-resolved current draw, structurally assignable from the plan
   * input's power axis (`MeteredPlanInputKind`). Required: a smart task plans
   * energy, so only a device with a power reading is an objective device —
   * `selectObjectiveDevices` below is where a plan's devices are narrowed to it.
   */
  currentDrawKw: number;
  currentTemperature?: number;
  // The RESOLVED level, not the transport's working state. This layer reads only
  // `level.kind`/`percent`; declaring the whole bag let it reach `report` and the
  // session bookkeeping it has no business with, and made a transport-internal
  // change look like an objectives-layer change.
  stateOfCharge?: ObjectiveStateOfCharge;
  /**
   * The producer-resolved highest known level this plug session, structurally
   * assignable from `PlanInputDevice`. A percentage task reads it only through
   * `resolveEvRemainingPercent`, so a car that reached the task's target holds
   * there within the resume margin, as it does at the charger's own target.
   */
  stateOfChargeSessionHighPercent?: number;
  // No observation timestamp anywhere on this input. Freshness and trust are
  // settled at the observer; the progress resolvers ask value questions only,
  // and every time question in this layer is asked on its own clock.
  stepPowerCalibration?: Record<string, number>;
};

/**
 * The observer's resolved charge level without its report time: smart tasks
 * never see observation timestamps. `ObservedStateOfCharge` is assignable to it.
 */
export type ObjectiveStateOfCharge = {
  level:
    | { kind: 'known'; percent: number; carId: string | null; carChargeLimitPercent?: number }
    | Extract<ObservedStateOfCharge['level'], { kind: 'unavailable' }>;
};

/** The standing settings that decide what a device does between its Smart task's bookings. */
export type EverydayControlDevice = Pick<PlanInputDeviceBase,
  'id' | 'targets' | 'control' | 'startPolicyInForce' | 'chargeTargetHold' | 'surplusOnly' | 'surplusTracking'>;

/** Whether a task's target asks for more than the active mode's, answered by the thermostat owner. */
export type TaskAddsModeDemand = (device: Pick<EverydayControlDevice, 'id' | 'targets'>, targetC: number) => boolean;

/** Planner device data before metering and observer direction are resolved. */
export type ObjectiveDeviceSource = Omit<
  ObjectiveDeviceInput, 'currentDrawKw' | 'thermalDirection' | 'energyIdleCapable'
> & { controlModel?: DeviceControlModel; expectedPowerSource: ExpectedPowerSource };

/** The device a Smart task is evaluated for: what it plans with, and its everyday settings. */
export type TaskDeviceSource = ObjectiveDeviceSource & EverydayControlDevice;

/** Future physical permission reaches every objective consumer without replacing live device geometry. */
export function withPermittedChargingEnvelopes<T extends ObjectiveDeviceSource>(
  devices: readonly T[],
  envelopes: ReadonlyMap<string, readonly ChargingPhaseEnvelope[]>,
): T[] {
  return devices.map((device) => {
    const permitted = envelopes.get(device.id);
    return permitted ? { ...device, permittedChargingEnvelopes: permitted } : device;
  });
}

/**
 * The devices a smart task can plan for: those with a power reading. A
 * temperature device planned without one still gets its mode and price
 * setpoints from the planner, but there is no measured draw to plan energy
 * against, so it is not an objective device.
 *
 * The predicate duplicates `isMeteredPlanDevice` (`lib/plan/planMeteredDevice.ts`)
 * because this layer may not import `lib/plan` (`no-objectives-to-peer-except-power`
 * in `.dependency-cruiser.cjs`). Both key on the presence of the producer-resolved
 * `currentDrawKw`, so they cannot disagree.
 */
export const isMeteredObjectiveDevice = <T extends ObjectiveDeviceSource>(
  device: T,
): device is T & Pick<ObjectiveDeviceInput, 'currentDrawKw'> => (
  'currentDrawKw' in device && typeof device.currentDrawKw === 'number'
);

export const selectObjectiveDevices = <T extends ObjectiveDeviceSource>(
  devices: readonly T[],
): Array<T & Pick<ObjectiveDeviceInput, 'currentDrawKw'>> => (
  devices.filter(isMeteredObjectiveDevice<T>)
);

/** Resolve the device's task capabilities from metering, control and planning input. */
export const resolveObjectiveDeviceInputs = <T extends ObjectiveDeviceSource>(
  devices: readonly T[],
  getThermalDirection: (deviceId: string) => ThermalDirection,
): ObjectiveDeviceInput[] => (
  selectObjectiveDevices(devices).map((source) => {
    const { controlModel, expectedPowerSource, ...device } = source;
    return {
      ...device,
      thermalDirection: getThermalDirection(device.id),
      energyIdleCapable: !device.isEvCharger && controlModel === 'binary_power'
        && device.expectedPowerKw > 0 && expectedPowerSource !== 'default',
    };
  })
);
