import type { DeviceOverviewSnapshot } from '../../contracts/src/deviceOverview';
import { PLAN_REASON_CODES } from './planReasonSemanticsCore';

export type PlanStateKind =
  | 'active'
  | 'idle'
  | 'held'
  | 'resuming'
  | 'manual'
  | 'unavailable';

export type PlanStateTone =
  | 'active'
  | 'idle'
  | 'held'
  | 'resuming'
  | 'neutral'
  | 'warning';

// The status vocabulary has no "Unknown" (notes/ui-terminology.md): a device
// whose state PELS cannot read is unavailable to it.
export const PLAN_STATE_LABEL: Record<PlanStateKind, string> = {
  active: 'Running',
  idle: 'Idle',
  held: 'Limited',
  resuming: 'Resuming',
  manual: 'Manual',
  unavailable: 'Unavailable',
};

export const PLAN_STATE_TONE: Record<PlanStateKind, PlanStateTone> = {
  active: 'active',
  idle: 'idle',
  held: 'held',
  resuming: 'resuming',
  manual: 'neutral',
  unavailable: 'warning',
};

// Fallback status line for plan-card / stepped-load devices in the `held`
// state when no richer per-device reason is available. Since 2026-08-02 all
// three card variants reach it through the one shared ladder in
// `planCardReasonLine.ts`, so the literal is defined here and nowhere else —
// the divergence this comment used to track is gone.

// The copy for a device genuinely limited by capacity — a real `capacity` /
// limited reason code, where naming the hard cap is accurate. Kept separate from
// the held FALLBACK below: until 2026-07-25 both were one constant, so a held
// card with no known constraint borrowed this wording and asserted the hard cap
// on a house drawing 1.4 kW against a 5.4 kW pace.
//
// NOT a device-card string since 2026-08-02 — the binding ceiling is a
// house-level fact the hero states once (`notes/ui-terminology.md` § "Device
// cards say what a device needs"). This now serves `formatDeviceReasonUserFacing`
// only, for the runtime logs; device detail shows the card's own reason.
export const PLAN_STATE_CAPACITY_STATUS = 'Limited to stay within the peak demand target';

// The same log/device-detail role for a `gridImport` hold: live grid import,
// not the period hard cap, is what the device is held against. The two must
// stay apart: the hard cap is a period average and can be switched off while
// grid import holds devices. It names no setting: the ceiling is the Grid import
// limit or the Main fuse total, whichever is lower, and like the card's reason
// line it leaves naming that house-level fact to the hero.
export const PLAN_STATE_GRID_IMPORT_STATUS = 'Limited to keep grid import down';

// Held card with no known constraint to name. It must NOT claim the hard cap:
// that is the most alarming limit PELS has and a physical one the owner cannot
// trade against (feedback_hard_cap_is_physical), and this line fires precisely
// when PELS does not know which gate is holding the device — so naming any
// specific cause is a guess. Prod 2026-07-25: a charger read "Limited by the
// hard cap" while the house drew 1.4 kW against a 5.4 kW pace.
//
// Since 2026-08-02 this is also the terminal branch of the shared card ladder
// (`resolveHeldCardReasonLine`), reached whenever a power-blocked hold carries
// no resolvable kW shortfall. It sits BELOW the starvation copy, which is more
// specific when a device has been held long enough to be flagged.
export const PLAN_STATE_HELD_FALLBACK_STATUS = 'Waiting to resume';

// Mirror status line for `dailyBudget` reason-code holds. Daily-budget pacing
// is the binding constraint instead of the hard cap. Direct attribution
// (`Limited by …`) matches `PLAN_STATE_HELD_FALLBACK_STATUS` so the two
// statuses read in the same shape.
//
// Like `PLAN_STATE_CAPACITY_STATUS`, no longer a device-card string: device
// cards state what the device needs and leave the ceiling to the hero. Serves
// `formatDeviceReasonUserFacing` — device detail and the runtime logs.
export const PLAN_STATE_DAILY_BUDGET_STATUS = "Limited by today's daily budget";

// Status for `hourlyBudget` holds: the hour's energy budget is spent. This is
// the one ceiling hold that must NOT carry a kW figure — freeing power does not
// put kWh back in the hour, so a "X kW more needed" line would be dishonest.
// It states the CONDITION and promises nothing about when it lifts.
//
// It used to read "…— more budget next hour", which promised a recourse PELS
// cannot underwrite. Two ways that promise breaks: the hour can un-exhaust
// itself mid-flight, because `usedKWh` is a NET bucket floored at zero
// (`lib/plan/planHourContext.ts`) and a solar export burst pulls it back under
// the budget with no rollover involved; and pointing at the next hour tells the
// owner to wait for the wrong event. "Budget" here is the hero's
// `Budget this hour` quantity (canonical vocabulary, `notes/ui-terminology.md`).
// Replaces the retired `Limited — this hour is near the hard cap`, which named a
// ceiling on the card and misdescribed the trigger (the hour's kWh being spent,
// not cap proximity).
// The spent-period fact on its own, for a surface that already states the hold
// ahead of it (the device-detail diagnostics status line).
export const PLAN_STATE_HOURLY_BUDGET_SPENT = "This capacity period's budget is spent";
export const PLAN_STATE_HOURLY_BUDGET_EXHAUSTED_STATUS = 'Waiting to resume — '
  + `${PLAN_STATE_HOURLY_BUDGET_SPENT.charAt(0).toLowerCase()}${PLAN_STATE_HOURLY_BUDGET_SPENT.slice(1)}`;

// Status for `endOfHourDrain` holds: in the last ten minutes of the hour PELS
// turns nothing on or up that the next hour's target cannot hold
// (notes/end-of-hour-mode.md). Like the spent-period line it states the
// condition and carries no kW: the device is not short of power the house could
// free, and it promises nothing about the next hour (notes/ui-terminology.md,
// "Never promise the next hour will be roomier").
export const PLAN_STATE_HOUR_ENDING = 'This hour is ending';
export const PLAN_STATE_HOUR_ENDING_STATUS = 'Waiting to resume — '
  + `${PLAN_STATE_HOUR_ENDING.charAt(0).toLowerCase()}${PLAN_STATE_HOUR_ENDING.slice(1)}`;

// Status line for `meterSilent` holds: the whole-home meter stopped reporting
// for over 12 minutes and the fail-closed pass limited every managed device. It
// states what the device needs — a new reading, which is also the only thing
// that lets it resume (the plan-build gate blocks rebuilds until one arrives) —
// and names no ceiling: with no measurement none is known to bind, and with
// Capacity limit off "Limited by the hard cap" named a limit that was not even
// on. No kW figure either: freeing power would not resume it. One string for
// the card, device detail and the activity log, and it pairs with the Overview
// banner's explanation of how the meter outage affects the plan.
// Registered in `notes/ui-terminology.md`.
export const PLAN_STATE_METER_SILENT_STATUS = 'Waiting for a new power reading';

// Status line for devices held because the smart task is between planned hours
// (the current hour was relatively expensive so the load was booked into cheaper
// hours, or the task has not started yet). The
// smart-task framing wins over capacity/daily framing
// when both apply because the user opted into the price-aware plan and that's
// the intent being honoured. Set by `normalizeShedReasons` in
// `lib/plan/planReasons.ts` from the deferred-objective admission decisions.
export const PLAN_STATE_DEFERRED_OBJECTIVE_AVOID_STATUS = 'Waiting for cheaper hours';
export const PLAN_STATE_DEFERRED_OBJECTIVE_WAITING_FOR_PLAN_STATUS = 'Waiting for a plan';
export const PLAN_STATE_DEFERRED_OBJECTIVE_BATTERY_DISCHARGE_STATUS = 'Charging paused to protect the home battery';

// Status line for a device whose smart task has reached its target: the task
// holds it in every hour it did not book while it stays there (owner ruling
// 2026-10-17), so it is not waiting for cheaper hours. It promises no hold until
// the ready-by time: a temperature task has no resume margin, so a dip below its
// target reopens it. Set by `normalizeShedReasons` in `lib/plan/planReasons.ts`
// from the admission decisions.
export const PLAN_STATE_DEFERRED_OBJECTIVE_SATISFIED_STATUS = 'Smart task reached its target';

// Status line for a device standing down so a more important device's reserved
// startup block stays intact. Not "Limited": nothing was switched off to build
// the reservation — PELS is keeping power free until the scheduled device has
// started.
//
// One home for the sentence because TWO producers reach it, and they must not
// drift (`feedback_ui_text_shared_with_logs`): the `reservedForStart` reason code
// (via `formatDeviceReasonUserFacing`, which serves device detail and the runtime
// log), and the display-only `reserveHolderName` a ceiling hold carries when
// reason normalization could not safely change the code — see `ReserveHolder` in
// `planReasonSemanticsCore.ts`. Both render identically, which is the point: the
// owner reads one sentence for one situation.
//
// The holder is always nameable, so there is no anonymous variant. Both carriers
// are built only from a `blocked_by_reserve` admission, which is reached only
// when a reserve actually claims against the device, and every `HeadroomReserve`
// carries a required `deviceName`. The retired
// `'Waiting so a scheduled device can start'` fallback described a state no
// producer could create.
export const formatReservedForStartStatus = (targetName: string): string => (
  `Waiting so ${targetName} can start`
);

// Status line for a binary dump load held off by its opted-in "Run on solar
// surplus" posture (reason code `awaitingSolarSurplus`). The device's baseline
// is OFF; PELS turns it on only while the home exports enough solar to cover
// its draw. Registered in `notes/ui-terminology.md` § "Solar surplus vocabulary".
export const PLAN_STATE_AWAITING_SOLAR_SURPLUS_STATUS = 'Waiting for solar surplus';
// The same hold for a surplus-tracking device (an EV charger on "Charge on
// solar surplus"): names the export its lowest running step needs, so an owner
// who sees some solar export can tell why the device has not started. The kW is
// the surplus allocator's own floor figure (`awaitingSolarSurplus.needKw`).
export const formatAwaitingSolarSurplusNeedStatus = (needKw: number): string => (
  `Waiting for ${needKw.toFixed(1)} kW of solar surplus`
);
// Reason line for a charger held off by its target battery level (reason code
// `chargeTargetReached`): the car is at or above the owner's target. Names the
// target, never the car. Registered in `notes/ui-terminology.md`.
export const formatChargeTargetReachedStatus = (targetPercent: number): string => (
  `Reached its battery target (${targetPercent}%)`
);
// Reason line for a charger held off until its car reports a battery level
// (reason code `awaitingBatteryLevel`), because its owner chose not to charge
// before the level is known. Registered in `notes/ui-terminology.md`.
export const PLAN_STATE_AWAITING_BATTERY_LEVEL_STATUS = 'Waiting for battery level';
// Reason line for a device held off by "Only PELS starts this device" (reason
// code `awaitingPelsStart`): only a smart task starts it, whether or not one
// exists yet. A bare `Off` read as a fault to owners who expected a charge
// target alone to start the charger (owner ruling 2026-10-29, replacing the
// 2026-09-10 no-line ruling). Registered in `notes/ui-terminology.md`.
export const PLAN_STATE_AWAITING_PELS_START_STATUS = 'Waiting for a smart task';
// Device-detail diagnostics wording for a device standing down behind another device's startup
// reservation. Kept beside its siblings (and out of the settings-UI view) so the screen and the
// runtime logs cannot drift apart. Registered in `notes/ui-terminology.md`.
export const PLAN_STATE_RESERVED_FOR_START_STATUS = 'Waiting for a scheduled device to start';

// Reason line for an opted-in device PELS is leaving off because it was turned
// off outside PELS, independently of its current plan (reason code
// `externalOffHold`). Pairs with the display-only `Off` state word, NOT
// `Limited`: PELS is not holding the device back, it is respecting an explicit
// action — so this code is deliberately absent from `HOLD_REASON_CODES` in
// `planCardGrammar.ts`. Registered in `notes/ui-terminology.md`.
export const PLAN_STATE_EXTERNAL_OFF_HOLD_STATUS = 'Turned off elsewhere — turn it on to resume';

// Both ids come off the stepped cluster, which gates stepped-ness by its own
// presence — no setting to consult.
//
// The target id is the CORRECTED one, and that is a deliberate behaviour fix.
// This used to compare `selectedStepId` against the raw planner `desiredStepId`,
// so an off-like device whose planner aimed at a rung the confirmed ladder lacks
// read as "resuming" — while the cluster beside it had already decided the
// opposite (`commandPending: !plannerOnlyTarget && …`), because a move the owner
// cannot see land must not be presented as pending. The two now answer the same
// question from the same field.
const hasSteppedRestorePending = (device: DeviceOverviewSnapshot): boolean => (
  device.currentState === 'off'
  && device.steppedLoad !== undefined
  && device.steppedLoad.targetStepId !== null
  && device.steppedLoad.selectedStepId !== device.steppedLoad.targetStepId
);

const isActiveState = (device: DeviceOverviewSnapshot): boolean => (
  device.currentState === 'not_applicable' || device.currentState === 'on'
);

// A temperature device that is active (on, or target-only with no on/off axis),
// has reached its target and is drawing nothing is doing nothing: "Idle", not
// "Running". `not_applicable → active` is otherwise pure inference, and prod
// 2026-08-01 showed its failure mode — the only card claiming "Running" was a
// thermostat at 20.8 °C against a 16 °C target at 0.0 kW, the one device with
// nothing to do. A device that reports `on` while satisfied tells the same lie
// ("Running · 0.0 kW") with a narrower trigger, so it reads "Idle" too.
// Satisfied follows the device's thermal direction (the observer's): at/above
// target while heating, at/below it while cooling. A device actively drawing
// power never lands here (the measured gate keeps it "Running").
//
// Satisfaction is judged against the HIGHEST target PELS knows about: the live
// `currentTarget` can be the setpoint PELS itself lowered (shed floor still on
// the device during keep-state restore windows, pending raise commands), and a
// room "satisfied" against the lowered floor is the mirror-image lie — "nothing
// to do" while suppressed. So: never classify while the observed target equals
// the shed floor or while a target command is in flight, and prefer
// `plannedTarget` when it asks for more than the observed setpoint (higher
// while heating, lower while cooling).
//
// This is the device's own fact, whatever the plan says about it. The
// simulation card reads it directly: there the plan's hold is hypothetical and
// the card shows what the device is doing (`resolveDisplayStateKind`).
export const reportsSatisfiedTemperature = (device: DeviceOverviewSnapshot): boolean => {
  // The atomic temperature facet is the unit guard: it exists only for
  // temperature-observed devices, and it is complete when present.
  if (!device.temperature) return false;
  if (!isActiveState(device)) return false;
  if (device.pendingTargetCommand) return false;
  const { currentTemperature, currentTarget, plannedTarget, thermalDirection } = device.temperature;
  if (
    device.shedAction === 'set_temperature'
    && typeof device.shedTemperature === 'number'
    && currentTarget === device.shedTemperature
  ) {
    return false;
  }
  // A cooling device is satisfied at/below the LOWEST target it is asked for,
  // the mirror of heating.
  const satisfied = thermalDirection === 'cooling'
    ? currentTemperature <= Math.min(currentTarget, plannedTarget) + 0.1
    : currentTemperature >= Math.max(currentTarget, plannedTarget) - 0.1;
  if (!satisfied) return false;
  // "Satisfied" claims the device is drawing nothing, which only a power reading
  // can say. A device without one (absent `currentDrawKw`) makes no such claim;
  // coercing the absence to `0` would label a device nobody measured as idle.
  return device.currentDrawKw !== undefined && device.currentDrawKw <= 0.05;
};

// Only a device the plan simply keeps reads Idle in live mode: a hold or wait
// reason (a refused step-up, a restore countdown) is the plan's own word for the
// card, and turning the device "idle" here would let the card grammar promote it
// to Limited or Resuming on the temperature alone. A device PELS does not limit
// (`capacityControlOff`) is left as it is, which is kept too: its thermostat
// still reaches the target and stops. A stepped device mid-transition is moving
// on purpose, not idle.
const isPlainlyKept = (device: DeviceOverviewSnapshot): boolean => (
  (device.reason.code === PLAN_REASON_CODES.keep || device.reason.code === PLAN_REASON_CODES.capacityControlOff)
  && (device.steppedLoad === undefined || device.steppedLoad.targetStepId === null
    || device.steppedLoad.selectedStepId === device.steppedLoad.targetStepId)
);

export const isSatisfiedTemperatureDevice = (device: DeviceOverviewSnapshot): boolean => (
  reportsSatisfiedTemperature(device) && isPlainlyKept(device)
);

export const resolvePlanStateKind = (device: DeviceOverviewSnapshot): PlanStateKind => {
  if (device.controllable === false) return 'manual';
  if (device.available === false) return 'unavailable';
  if (device.plannedState === 'inactive') return 'idle';
  if (device.plannedState === 'shed') return 'held';
  if (device.binaryCommandPending && device.currentState === 'off') return 'resuming';
  if (hasSteppedRestorePending(device)) return 'resuming';
  if (isSatisfiedTemperatureDevice(device)) return 'idle';
  if (isActiveState(device)) return 'active';
  return 'idle';
};
