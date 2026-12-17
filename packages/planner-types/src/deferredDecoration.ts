import type { DailyBudgetUiPayload } from '../../contracts/src/dailyBudgetTypes.js';
import type { PlanInputDevice } from './planInputDevice.js';
import type { TemperatureHoldsByDevice } from './temperatureSetpoints.js';
import type { StorageDischargeObservation } from './storageDischarge.js';

/** The task's real booked operating power and its separately permitted future ceiling. */
export type ChargingPhaseTaskRequirement = { admissionKw: number; permittedMaxKw: number };

/**
 * Per-cycle plan intent for a planned binary restore or an idle-bucket release.
 * Binary-controlled devices map to `binary_restore` / `binary_release` (the
 * dedicated binary executor path); everything else maps to `shed_release`.
 * Terminal fallback is lifecycle-clock-owned and never enters this contract.
 *
 * Defined here (planner I/O package) so both the producing smart-task controller
 * (`lib/objectives`) and the consuming planner (`lib/plan`) agree on the type
 * without the consumer importing the controller. Mirrors the inline union on
 * `DevicePlanDevice.deferredReleaseIntent`.
 */
export type DeferredReleaseIntent = 'binary_restore' | 'binary_release' | 'shed_release';

/** Whether an EV Smart task holds a planned interval this cycle, before any battery pause applies. */
export type EvTaskBooking = 'booked' | 'not_booked';

/**
 * The battery owner's EV answer for one decoration cycle (`lib/battery/continuousBatteryEvHold.ts`).
 *
 * - `devices`: the plan input with the owner's EV hold applied to the batteries it holds now.
 * - `dischargeStopsForEv`: every battery set to pause its scheduled discharge for EV
 *   charging that has a discharge planned now. Its discharge stops for the car, so it
 *   is never a reason to pause an EV task, whether or not the hold applies this cycle.
 */
export type EvBatteryStrategy = {
  devices: PlanInputDevice[];
  dischargeStopsForEv: ReadonlySet<string>;
};

/** Asked once per decoration cycle, after objectives establish the EV booking. */
export type ResolveEvBatteryStrategy = (devices: PlanInputDevice[], booking: EvTaskBooking) => EvBatteryStrategy;

/**
 * Why a smart task holds its device in an hour it released. `cheaper_hours`: the
 * task still has energy to deliver and waits for the hours it booked.
 * `task_done`: the task reached its target and holds the device until its
 * ready-by time. Defined here for the same reason as `DeferredReleaseIntent`.
 */
export type DeferredHoldCause = 'cheaper_hours' | 'task_done' | 'battery_discharging' | 'departure_wait' | 'departure_interim';

/**
 * The per-cycle planner context the smart-task controller needs to decorate the
 * device list. `dailyBudgetSnapshot` is passed in (rather than read from a
 * getter) so the controller and the planner's shedding lane see the exact same
 * snapshot within one cycle; storage discharge observations are shared with
 * surplus allocation for the same reason. The remaining household context (power tracker,
 * price-optimization flag, hard cap) is read live by the controller through its
 * own construction-time getters.
 */
export type DeferredDecorationInput = {
  devices: PlanInputDevice[];
  /** Whole-home observations, including batteries outside the managed roster. */
  storageDischargeObservations: ReadonlyMap<string, StorageDischargeObservation>;
  dailyBudgetSnapshot: DailyBudgetUiPayload | null;
  temperatureHolds: TemperatureHoldsByDevice;
  nowTs: number;
};

/**
 * The decorated planner input the smart-task controller returns. The planner
 * consumes this bundle and stays smart-task-agnostic:
 *
 * - `admittedDevices`: the device list with deferred-objective admission applied
 *   (devices PELS has no standing authority over gain `commandAuthority` for the
 *   cycle, budget exemptions,
 *   forced boost, deadline thermostat floors stamped on as flat fields).
 * - `forceShedSet`: device ids the shedding lane must seed into its shed-set
 *   (idle-hour holds).
 * - `deferredHoldCauseByDeviceId`: devices whose task's admission decision this
 *   cycle is `idle` (a released hour), with why the task holds them. The task
 *   holds these devices, so the planner renders the task's reason ("Waiting for
 *   cheaper hours", or the done line once the task reached its target) rather
 *   than blaming a capacity or daily-budget limit.
 * - `deferredReleaseIntentByDeviceId`: planned restores and idle-bucket release
 *   intents for the executor; terminal fallback stays off the plan path.
 * - `admittedDeviceIds`: flat set of devices whose deferred objective is
 *   currently governing them (a `planned` or `idle` admission decision this
 *   cycle — not `inactive`). The planner's surplus dump-load hold excludes
 *   these ids so a standing "Run on solar surplus" hold can never fight an
 *   active smart task (smart-task precedence, plan-side).
 * - `drivingDeviceIds`: devices whose task books this hour (`planned`), with or
 *   without energy promised for it. This is the task's demand signal
 *   for diagnostics, including binary loads such as EV chargers that have no
 *   thermostat-style standing-demand fact.
 * - `lentAuthorityDeviceIds`: devices PELS holds no authority over of its own,
 *   to which a task lends it this cycle (any decision but `inactive`, unless
 *   "Leave off until turned on again" holds the device in an hour the task does
 *   not book). A shed made under a lent authority is the task's: its lifecycle
 *   clock decides what happens when the task lets go, so the planner never
 *   records it as one PELS undoes.
 * - `externalOffHoldLiftedDeviceIds`: held devices whose task books this hour.
 *   A smart task wins over "Leave off until turned on again", so the planner
 *   records these on `PlanEngineState` and the executor's hold gate lets them run.
 */
export type DeferredDecorationBundle = {
  /** Earliest expiry of temporary authority that affected this plan. */
  authorityValidUntilMs?: number;
  /** Percentage tasks holding the charger while at its target or waiting for its level. */
  chargeTargetTaskHoldIds?: ReadonlySet<string>;
  /** Local admission power the task booked in the current native interval. */
  bookedPowerKwByDeviceId?: ReadonlyMap<string, number>;
  chargingPhaseRequirements: ReadonlyMap<string, ChargingPhaseTaskRequirement>;
  admittedDevices: PlanInputDevice[];
  forceShedSet: Set<string>;
  deferredHoldCauseByDeviceId: ReadonlyMap<string, DeferredHoldCause>;
  deferredReleaseIntentByDeviceId: Record<string, DeferredReleaseIntent>;
  admittedDeviceIds: ReadonlySet<string>;
  drivingDeviceIds: ReadonlySet<string>;
  /** Deye’s booking-only trigger, captured before the charger pause is applied. */
  evTaskBooking: EvTaskBooking;
  lentAuthorityDeviceIds: ReadonlySet<string>;
  externalOffHoldLiftedDeviceIds: ReadonlySet<string>;
};
