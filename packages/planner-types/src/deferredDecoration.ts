import type { DailyBudgetUiPayload } from '../../contracts/src/dailyBudgetTypes.js';
import type { PlanInputDevice } from './planInputDevice.js';
import type { TemperaturePlanningCycle } from './temperaturePlanningCycle.js';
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
  temperature: Pick<TemperaturePlanningCycle, 'holds' | 'taskAddsModeDemand'>;
  nowTs: number;
};

/** One Smart task's instructions for its own device this cycle. */
export type DeferredDeviceDecision = Readonly<{
  /**
   * Planned tasks drive demand, including bookings with no energy promised.
   * Idle tasks govern their device unless it follows its solar-surplus posture.
   * A charge-target hold enrolls its device in price-only control.
   */
  control?: 'planned' | 'idle' | 'charge_target';
  holdCause?: DeferredHoldCause;
  forceShed?: boolean;
  releaseIntent?: DeferredReleaseIntent;
  lentAuthority?: boolean;
  liftsExternalOffHold?: boolean;
  bookedPowerKw?: number;
  chargingPhaseRequirement?: ChargingPhaseTaskRequirement;
}>;

export type DeferredDecorationBundle = {
  /** Earliest expiry of temporary authority that affected this plan. */
  authorityValidUntilMs?: number;
  admittedDevices: PlanInputDevice[];
  decisionsByDeviceId: ReadonlyMap<string, DeferredDeviceDecision>;
  /** The booking signal for the battery strategy, captured before charger pauses. */
  evTaskBooking: EvTaskBooking;
};
