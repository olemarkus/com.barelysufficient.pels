import type { PowerLimitAxis } from '../../contracts/src/capacitySettings';

export const PLAN_REASON_CODES = {
  none: 'none',
  keep: 'keep',
  restoreNeed: 'restore_need',
  swapPending: 'swap_pending',
  swappedOut: 'swapped_out',
  hourlyBudget: 'hourly_budget',
  dailyBudget: 'daily_budget',
  // Held only by the hourly end-of-hour drain's admission rule: in the last ten
  // minutes nothing is turned on or stepped up unless the next hour's target
  // can hold it (`resolveCapacityAdmissionHeadroom`, notes/end-of-hour-mode.md).
  // Like `hourlyBudget` it carries NO numbers: the card states the condition and
  // promises nothing about the next hour.
  endOfHourDrain: 'end_of_hour_drain',
  shortfall: 'shortfall',
  cooldownShedding: 'cooldown_shedding',
  cooldownRestore: 'cooldown_restore',
  meterSettling: 'meter_settling',
  activationBackoff: 'activation_backoff',
  restorePending: 'restore_pending',
  restoreThrottled: 'restore_throttled',
  waitingForOtherDevices: 'waiting_for_other_devices',
  insufficientHeadroom: 'insufficient_headroom',
  inactive: 'inactive',
  capacity: 'capacity',
  gridImport: 'grid_import',
  // A phase is above its share of the main fuse and this device touches it
  // (`lib/plan/phase/phaseShedPass.ts`). Names the phase; carries no kW.
  phaseLimit: 'phase_limit',
  // The whole-home meter has stopped reporting past the 12-minute shed timeout,
  // and the silent-meter fail-closed pass limited the device
  // (`lib/plan/planBuilderSilentMeter.ts`). Its cause in every mode — Capacity
  // limit on or off, grid import limit on or off — because no ceiling is known
  // to bind: the device needs a new reading, not freed power, to resume. Never a
  // carrier (no kW is honest without a measurement) and, like
  // `awaitingSolarSurplus`, carries NO detail, so it is byte-stable across plan
  // cycles. Distinct from `meterSettling`, a wait for a post-restore reading or a device settling countdown.
  meterSilent: 'meter_silent',
  // The same outage in a home with no limit that relies on the meter (Capacity
  // limit, Grid import limit, main fuse protection and daily budget all off):
  // the silent-meter pass left the device as it is, neither limited nor resumed
  // (owner ruling 2026-11-28). Rides `keep` (on) and `inactive` (off) devices,
  // never `shed`; no detail, so it is byte-stable across plan cycles.
  meterSilentHold: 'meter_silent_hold',
  deferredObjectiveAvoid: 'deferred_objective_avoid',
  deferredObjectiveDeparture: 'deferred_objective_departure',
  deferredObjectiveWaitingForPlan: 'deferred_objective_waiting_for_plan',
  // The device's smart task has reached its target and holds the device in the
  // hours it did not book until the ready-by time. No detail, like
  // `deferredObjectiveAvoid`.
  deferredObjectiveSatisfied: 'deferred_objective_satisfied',
  deferredObjectiveBatteryDischarge: 'deferred_objective_battery_discharge',
  // Standing "Run on solar surplus" hold for a binary dump load: the device's
  // baseline is OFF and PELS lifts the hold only while the surplus allocator
  // marks it eligible. Deliberately carries NO numbers/timestamps — the reason
  // must be byte-stable across plan cycles (rebuild-storm class, f1550cea).
  awaitingSolarSurplus: 'awaiting_solar_surplus',
  // Standing "Only PELS starts this device" hold: the device's baseline is OFF
  // and the only thing that lifts it is a smart task actively driving it. Twin
  // of `awaitingSolarSurplus` in every structural respect — an opted-in posture
  // rather than capacity pressure, and deliberately carrying NO
  // numbers/timestamps so the reason is byte-stable across plan cycles
  // (rebuild-storm class, f1550cea).
  awaitingPelsStart: 'awaiting_pels_start',
  // Standing charge-target hold: the charger's car has reached the owner's target
  // battery level, so PELS holds the charger off. Carries the target percent,
  // which is configuration and moves only when the owner edits it, so the reason
  // stays byte-stable across plan cycles (rebuild-storm class, f1550cea). Lifted
  // only by a smart task driving the charger this hour.
  chargeTargetReached: 'charge_target_reached',
  carLimitReached: 'car_limit_reached',
  // Standing charge-target hold before the level is known: a car is connected,
  // it has reported no battery level this session, and the owner chose not to
  // charge until one arrives. No detail, byte-stable.
  awaitingBatteryLevel: 'awaiting_battery_level',
  carCurrentRangeUnavailable: 'car_current_range_unavailable',
  // "Leave off until turned on again": an opted-in device was turned off outside
  // PELS, independently of its current plan. PELS is NOT holding the device back
  // — it is respecting an explicit action — so this pairs with the display-only
  // `Off` state word, never `Limited`.
  // Like `awaitingSolarSurplus`, it deliberately carries NO detail: the reason
  // must be byte-stable across plan cycles (rebuild-storm class, f1550cea).
  externalOffHold: 'external_off_hold',
  neutralStartupHold: 'neutral_startup_hold',
  startupStabilization: 'startup_stabilization',
  capacityControlOff: 'capacity_control_off',
  shedInvariant: 'shed_invariant',
  // A more important device has reserved the power it needs to start
  // (`lib/plan/admission/headroomReserve.ts`), so this device stands down. Distinct from
  // `capacity`: there is no hard-cap pressure, the available power is simply spoken for, and
  // nothing was turned off to create the reservation. Lands on a device that is off and waiting to
  // resume, and on an active stepped device denied a step-up.
  reservedForStart: 'reserved_for_start',
  // A last-resort relay whose configured maximum, plus the room PELS keeps for
  // its start, is above the highest rate admission can ever offer: PELS can never admit its
  // start, so it gives the relay no priority turn and asks the owner to fix the
  // setup. Carries configuration only, so it stays byte-stable across cycles.
  lastResortAboveLimit: 'last_resort_above_limit',
} as const;

export type PlanReasonCode = typeof PLAN_REASON_CODES[keyof typeof PLAN_REASON_CODES];

export type CountdownReasonTiming = {
  countdownStartedAtMs?: number;
  countdownTotalSec?: number;
};

// The power that, if it became available, would admit this device — already
// rounded to the 0.1 kW display resolution (`ceilToDisplayKw`). Carried by
// every power-liftable ceiling hold so the device card can state what the
// device NEEDS instead of naming the house-level ceiling (which the hero
// states once). On the carrier codes it is recomputed every plan cycle at
// reason normalization (`finalizeCeilingReason`, `lib/plan/planReasons.ts`)
// from the current per-axis availability — fresh wins over any number a
// producer attached earlier, because carry-forward states would otherwise pin
// a snapshot on the card while the pace moves. ABSENT when the arithmetic
// declined this cycle (reserve carve-out, admission would pass, the exhausted
// hour, or a gap that rounds to nothing) — absence is expressed by DELETING the
// key (`stripCycleAnnotations`, `lib/plan/planReasons.ts`), never by writing
// `null`, so the optionality is the whole of it. `attachShortfall` is the sole
// producer and always writes a `number`.
//
// Pre-rounded on purpose: the stored value then changes only when the DISPLAYED
// number changes, so a kW that jitters every plan cycle cannot churn the
// overview transition signature (see `buildComparableDeviceReason`).
type AdmissionShortfall = { shortfallKw?: number };

// The device whose startup reservation is standing in this device's way, when
// admission declined for THAT reason and no other. Mutually exclusive with
// `shortfallKw` by construction: the reserve carve-out is precisely the branch
// where no gap figure is honest (a gap through the reservation would state the
// holder's quantity as this device's), so `finalizeCeilingReason` attaches one
// or the other, never both.
//
// DISPLAY-ONLY, and the distinction matters. The honest reason CODE here is
// `reservedForStart`, but that code is in the `restoreAdmissionHold` class
// — it builds no actuation intent. Only the restore/hold lane may switch to it,
// because only that lane knows whether the shed has actually materialized
// (`observedAtShedFloor`, `lib/plan/planReasonsRestoreGating.ts`); swapping it in
// while a floor command is still in flight would stop that command being retried
// while the device keeps drawing inside the reserved block
// (`test/integration/planHeadroomReserve.test.ts`). Reason normalization runs on
// every shed device without that fact, so it carries the holder's NAME beside an
// unchanged, still-actuating ceiling code. The card reads the same sentence
// either way; the executor and the starvation classifier see no change.
//
// Optional but never `null`: the key is deleted each cycle by
// `stripCycleAnnotations` and re-attached only on the `blocked_by_reserve`
// branch, which exists only when a reserve actually claims against this device
// — so a holder is always nameable there (`HeadroomReserve.deviceName` is a
// required `string`). "Blocked by a reservation nobody can name" is not a state
// any producer can build.
type ReserveHolder = { reserveHolderName?: string };

/**
 * Why the planner decided what it decided about one device — the contract the
 * planner produces and every consumer (cards, device detail, the activity log,
 * the executor's hold classification) reads.
 *
 * OWNERSHIP: `lib/plan` producers mint these; nothing downstream constructs one.
 * A variant's required fields are guaranteed by its producer, so consumers read
 * them directly and never re-validate — see "Validation belongs at the boundary"
 * in the root `AGENTS.md`, and its consumer-side dual, "Resolution belongs in
 * the producer" (`docs/architecture.md`). A field is nullable here ONLY where a
 * live producer can genuinely omit it; the settings UI, which receives these
 * across a version boundary, discriminates them at its own snapshot seam
 * (`planSnapshotParse.ts`) rather than defending inside the formatters.
 *
 * `PLAN_REASON_CODES.none` is deliberately NOT a member: `reason` is a required
 * `DeviceReason` on `DevicePlanDevice`, so nothing can fall through to it. The
 * constant survives for `ComparablePlanReason`, which uses it as its
 * absent-reason marker.
 *
 * User-facing rendering: `lib/plan/planCardReasonLine.ts`
 * (the one card ladder) and `notes/ui-terminology.md`.
 */
export type DeviceReason =
  | { code: typeof PLAN_REASON_CODES.keep; detail: string | null }
  // A stepped device climbing from one step to another. BOTH targets are always
  // named: the only two producers are the stepped restore admission's admitted
  // and swap-admitted branches (`lib/plan/restore/steppedRestoreAdmission.ts`),
  // which pass the producer-resolved observed step and the step being
  // climbed to. The target-less shape existed solely for `buildRestoreNeedReason`,
  // a helper whose one output was formatted straight into the planner-debug
  // `candidateReasons.offStateAnalysis` field and never reached a device; both
  // were deleted 2026-08-07, and with them the `headroomKw` slot — no producer
  // ever set it to anything but `null`.
  | {
    code: typeof PLAN_REASON_CODES.restoreNeed;
    fromTarget: string;
    toTarget: string;
    needKw: number;
  }
  // The swap PRODUCERS (`lib/plan/swap/candidates.ts`, `lib/plan/restore/swap.ts`,
  // `SwapLedger.blockingTarget`) must still never pin their own admission numbers
  // here — those belong to the device being swapped IN, and stating them on the
  // victim would present another device's quantity as this one's. The
  // `shortfallKw` these variants carry is attached post hoc at reason
  // normalization (`finalizeCeilingReason`), computed from THIS device's own
  // need against the current pace.
  //
  // `swapPending` keeps a nullable `targetName` — genuinely both: the null gates
  // real behaviour in `lib/executor/executableTargetProjection.ts` and
  // `lib/planContract/planDecisionSemantics.ts` (a swap whose target is not yet
  // resolved). `swappedOut` does not: its sole device-attached producer
  // (`lib/plan/restore/swap.ts`) passes `dev.name`.
  | ({ code: typeof PLAN_REASON_CODES.swapPending; targetName: string | null } & AdmissionShortfall & ReserveHolder)
  | ({ code: typeof PLAN_REASON_CODES.swappedOut; targetName: string } & AdmissionShortfall & ReserveHolder)
  // Never a carrier: the hour's kWh is spent, so no amount of freed power admits
  // the device before the hour rolls over — the card renders time-based copy.
  //
  // No `detail` slot, here or on the four ceiling/hold codes below. Every
  // producer passed a literal `null` — the slot was pure ceremony, and its
  // truthy rendering arms (` ${detail}` in the log format, `. ${Detail}` in the
  // user-facing one) were unreachable. `awaitingSolarSurplus` already documented
  // "deliberately carries NO detail" above while declaring one; it now matches
  // `externalOffHold`, which never had a slot.
  | { code: typeof PLAN_REASON_CODES.hourlyBudget }
  | { code: typeof PLAN_REASON_CODES.endOfHourDrain }
  | ({ code: typeof PLAN_REASON_CODES.dailyBudget } & AdmissionShortfall & ReserveHolder)
  // The capacity guard is in shortfall: PELS is out of levers. Its gap is this
  // device's own admission gap, attached at reason normalization like every
  // ceiling hold's (`finalizeCeilingReason`).
  | ({ code: typeof PLAN_REASON_CODES.shortfall } & AdmissionShortfall & ReserveHolder)
  | ({ code: typeof PLAN_REASON_CODES.cooldownShedding; remainingSec: number } & CountdownReasonTiming)
  | ({ code: typeof PLAN_REASON_CODES.cooldownRestore; remainingSec: number } & CountdownReasonTiming)
  | ({ code: typeof PLAN_REASON_CODES.meterSettling; remainingSec?: number } & CountdownReasonTiming)
  | ({ code: typeof PLAN_REASON_CODES.activationBackoff; remainingSec: number } & CountdownReasonTiming)
  | ({ code: typeof PLAN_REASON_CODES.restorePending; remainingSec: number } & CountdownReasonTiming)
  | { code: typeof PLAN_REASON_CODES.restoreThrottled }
  | { code: typeof PLAN_REASON_CODES.waitingForOtherDevices }
  // Nullable iff a live producer can genuinely omit the field. The admission
  // quartet below is always supplied — `buildRestoreHeadroomReason`
  // (`lib/plan/planReasonStrings.ts`) declares all four as required `number`,
  // and its three call sites (`restore/accounting.ts`, `swap/candidates.ts`,
  // `restore/steppedRestoreAdmission.ts`) each pass a computed figure. The
  // nullable versions existed only to satisfy a prose-reason parser that
  // reconstructed these objects by regex from log text; it was deleted
  // 2026-08-07 (test-only for its whole life), and with it the `headroom
  // unknown` / absent-margin renderings and the fabricate-a-gap-from-`needKw`
  // fallback in `resolveRestoreShortfallKw`. Do not widen them back: a null
  // here means "we could not measure admission", which no producer can say.
  //
  // The remaining three ARE genuinely optional — they describe conditions that
  // may not be in play at all: an activation penalty (`penaltyExtraKw`) and the
  // swap path's reserve/effective figures. `swapTargetName` used to sit beside
  // them and did NOT belong: no device-attached producer ever set it. Its one
  // non-null site (`lib/plan/swap/candidates.ts`) formats the reason straight to
  // a debug string, so the name is now composed there — and that log event
  // already carries `deviceId`/`deviceName` for the same device.
  | {
    code: typeof PLAN_REASON_CODES.insufficientHeadroom;
    needKw: number;
    availableKw: number;
    admissionMarginKw: number;
    penaltyExtraKw: number | null;
    swapReserveKw: number | null;
    effectiveAvailableKw: number | null;
  }
  // Always carries its cause: both producers (`lib/plan/planOffStateReason.ts`,
  // `lib/plan/restore/devices.ts`) build this reason INSIDE a truthiness guard on
  // the string they are about to put here.
  | { code: typeof PLAN_REASON_CODES.inactive; detail: string }
  | ({ code: typeof PLAN_REASON_CODES.gridImport } & AdmissionShortfall & ReserveHolder)
  | { code: typeof PLAN_REASON_CODES.phaseLimit; phase: 'L1' | 'L2' | 'L3' }
  | ({ code: typeof PLAN_REASON_CODES.capacity } & AdmissionShortfall & ReserveHolder)
  | { code: typeof PLAN_REASON_CODES.meterSilent }
  | { code: typeof PLAN_REASON_CODES.meterSilentHold }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveAvoid }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveDeparture }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveSatisfied }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveBatteryDischarge }
  | { code: typeof PLAN_REASON_CODES.deferredObjectiveWaitingForPlan }
  // `needKw` is the export a surplus-TRACKING device's lowest running step
  // needs, as the surplus allocator priced it (`SurplusTrackingDecision`). A
  // binary dump load has no such floor and omits it. Priced from the ladder (or
  // the phase option the gate offered), so it moves only on a real transition.
  | { code: typeof PLAN_REASON_CODES.awaitingSolarSurplus; needKw?: number }
  | { code: typeof PLAN_REASON_CODES.awaitingPelsStart }
  | { code: typeof PLAN_REASON_CODES.chargeTargetReached; targetPercent: number }
  | { code: typeof PLAN_REASON_CODES.carLimitReached; limitPercent: number }
  | { code: typeof PLAN_REASON_CODES.awaitingBatteryLevel }
  | { code: typeof PLAN_REASON_CODES.carCurrentRangeUnavailable }
  | { code: typeof PLAN_REASON_CODES.externalOffHold }
  | { code: typeof PLAN_REASON_CODES.neutralStartupHold }
  | { code: typeof PLAN_REASON_CODES.startupStabilization }
  | { code: typeof PLAN_REASON_CODES.capacityControlOff }
  | {
    code: typeof PLAN_REASON_CODES.shedInvariant;
    fromStep: string;
    toStep: string;
    shedDeviceCount: number;
    maxStep: string;
  }
  // Also not a carrier, for the same reason as the swap holds above: the gap that
  // would admit this device THROUGH a reservation is dominated by the holder's
  // reserved block, so it states another device's quantity as this one's. The
  // honest line names the holder — and it can always name one: this reason is
  // built only from a `blocked_by_reserve` admission, which is reached only with
  // a live claiming reserve, and `HeadroomReserve.deviceName` is a required
  // `string`.
  | { code: typeof PLAN_REASON_CODES.reservedForStart; targetName: string }
  // `limit` names which enabled limit sets that ceiling, so the card can
  // name it (`notes/ui-terminology.md`: never blame a limit that is off).
  | {
    code: typeof PLAN_REASON_CODES.lastResortAboveLimit;
    maximumKw: number;
    limitKw: number;
    limit: PowerLimitAxis;
  };


