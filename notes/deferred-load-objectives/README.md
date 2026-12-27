# Deferred Load Objectives

This note defines the intended model for deadline-aware loads. It is design guidance for active and
future implementation work. The soft temperature slice is current shipped behavior: PELS can plan
deadline intervals, make cap-off temperature devices visible during scheduled intervals, keep them idle
outside those intervals, and raise the planned setpoint to the deadline target while still respecting
normal budget, capacity, priority, cooldown, and admission gates. EV planned resume and idle-bucket
pause are also shipped (`admission.ts` emits their plan intents); deadline fallback is
requested by the lifecycle clock and converged in `lib/executor/lifecycleFallbackDispatcher.ts` — see
`notes/ev-ready-by/README.md` for the user-facing slice. Multi-objective contention is shipped: objectives are allocated in device-priority
order, and each lower task receives only the physical power and useful-energy capacity left by the
tasks ahead of it. Richer step escalation remains future work in this note. Energy-based milestones and the
remaining horizon-planning detail are tracked in
[`notes/planning-horizon-milestones/README.md`](../planning-horizon-milestones/README.md).

The first concrete runtime slice started as a diagnostics-only EV SoC objective bridge because PELS
already had native SoC snapshots and learned kWh-per-percent profiling. Connected 300-style
water-heater support adds the same settings and horizon-planning path for temperature objectives
using learned kWh per degree. The abstractions must serve both without making the planner
EV-percent-centric.

## Current scheduling resolution and clocks

All three objective kinds (`ev_soc`, `temperature`, `energy`) schedule the price source's actual
intervals. `PriceHorizonEntry` carries `startMs`, `endMs`, the solar/export-adjusted planning
`price`, and the import `moneyPrice`. Hourly sources remain hourly; quarter-hour sources can book
separate quarters within one hour. Missing price coverage still blocks a fresh allocation through
the deadline. Capacity-period configuration is independent of the task's scheduling resolution.

Schedule resolution does not change the hourly `:58` reoptimization point. The lifecycle clock
solves at most one task per 30-second tick, beginning a queue generation at `:58` and draining it
after `:00` when needed. Bootstrap and explicit changes also enqueue work. Initial turns follow
device priority; later edits retain a waiting ticket's age, and blocked attempts retry behind
other waiting tasks. Restart preserves a compatible revision that already settled this generation.
Previewing a task does not consume a live turn.

Meter-driven plan rebuilds serve saved commitments and update live admission without allocating.
An unplanned task reports waiting for a plan and leaves normal device control in place until its
first allocation. An incompatible saved plan loses its reservation until its queued turn.
Running devices continue under live power limits. Waiting grants no starts, increases, target
updates, or task permissions. The previous schedule and history remain stored.
Stable committed revision identity tracks those changes, so passage of time alone cannot invalidate
a lower plan. A transient price or step gap keeps a compatible saved plan in use and queues a retry.
When an incompatible lower task's own turn cannot allocate through such a gap, the turn records that
it reviewed the new context. The saved plan is served there, the task keeps its ticket, and its
next fresh allocation replaces the commitment.
A revision saved before planning turns existed is served while the roster ahead of it is unchanged,
until its queued turn replans it.
Missing prices and thermal learning keep their own existing waiting or learning behavior.
A period transition takes effect on the next normal meter-driven plan rebuild; the lifecycle clock
commits schedules and never sends device commands.

The legacy-named `hours` arrays now contain `DeferredObjectivePlanInterval` bookings with explicit
`startsAtMs` and `endsAtMs`. Coverage, energy floors and admission power travel
together through commitment, revision and replay. Schedule equality compares covered time rather
than clock-hour starts. Elapsed history stays intact; a source-grid change prorates an existing
energy floor across overlapping intervals without losing its total or coverage. Zero-energy
bookings retain their existing free-capacity-only behavior.

Daily-budget learning and allocation remain hourly. The policy horizon splits at hourly-budget
boundaries and distributes each hour's background forecast and managed-energy allowance by overlap
duration. It subtracts higher-priority reservations only over their actual overlap. The step-energy
ceiling remains `usefulPowerKw × durationHours`; a quarter has `durationHours = 0.25`.
When the home follows a higher monthly peak, the policy horizon uses the held cap
up to local month-end. A price interval crossing that boundary is split and its
budget allowance is prorated by duration.

Active-plan schema v2 and history schema v7 store interval ends. A history row without a
v7 envelope is not read. In-progress metered rows have their own version and
migrate legacy hourly contributions once. Metered delivery crosses native import-price boundaries;
a missing price keeps the energy and marks the cost incomplete. Restarted runs retain saved totals
and re-anchor measurement after startup, without billing downtime.

`planned_hours` remains a number token, now the union duration of positive-energy bookings in
hours. Two full quarters give `0.5`. **Smart task schedule changed** compares that duration;
equal-duration moves and energy-only changes stay quiet. UI schedules, previews and history use
actual time spans. The worked hourly examples below remain examples of this interval model;
`currentHourClaim` and similar internal names retain their existing identifiers.

Device-presence evidence and the shared reservation-grace policy are described in
[Device presence and task reservations](device-presence.md).

## Optional EV charging continuity

`ev_charging_session_smoothing` is a per-charger opt-in, off by default. The
device settings owner supplies a narrow reader to task evaluation. The
preference applies across Smart task creation paths and works with hourly and
quarter-hour prices.

`evChargingSessionSmoothing.ts` processes complete, on-track main plans after
ordinary booking. It can fill a gap at the charging rate and transfer
equal energy from the end of the following run, or slide the runs into one
feasible block at a single charging step. Candidates must preserve booked
energy, available capacity and the deadline. Current intervals, in-progress
runs, the deadline reserve and fixed departure runs are protected. Future
long-trip charging can use the same fixed-run boundary.

Import-money cost and solar-adjusted planning value each stay within the
allowance per avoided break, measured cumulatively against the original
booking. Automatic values each avoided break at 1 kWh of the original main
booking's energy-weighted average import price, floored at zero. Manual
amounts use the home's money unit. The cost comparison for the joined plan is
preserved through committed replans for the plan detail.

The chosen run carries `keepCharging` intent. Bookings persist the intent and frozen serving resolves
it against the current preference. Capacity protection, completion, and
rescue retain precedence. When a committed run needs less energy, it shrinks
from its end. Once cheaper booked periods cover the rest, a stepped charger drops to its lowest
step; one that can only start and stop ends the run early when the periods after it cover the rest
(see `execution-adaptation.md` work item 2). Committed replans replay the marker.
When a saved plan needs more energy, the intervals added for it join its runs on the same
terms and allowance; saved intervals keep their energy, and a run in progress stays where it is.
A task that needs every available period still claims those periods.

## Current Baseline

As of this note, PELS already has internal/native EV state-of-charge plumbing:

- native EV SoC capabilities can appear on snapshots as `stateOfCharge`
- SoC carries EV session validity; the producer resolves the level (`known` or not) and PELS
  applies no age gate on top
- a level that is not `known`, or one outside a live session, must not drive planning
- learned EV objective profiles can supply kWh per 1% SoC
- learned temperature objective profiles can supply kWh per 1 C
- a versioned settings payload can define soft EV SoC or temperature objectives
- the diagnostics bridge can read persisted EV SoC and temperature objectives and run them through horizon planning
- the bridge is gated on the price feature and requires complete price buckets through the deadline
- public flow cards expose deadline creation, clearing, status conditions, and status-change /
  missed-deadline triggers (see `docs/flow-cards.md`); tasks are also created and edited from the
  Smart tasks page (New smart task, also reachable from a device page) and the Create smart task
  widget
- history records terminal outcomes and the ended-event bus publishes them. Public status Flow
  cards read the settled active-plan status
- soft temperature objectives participate in planner admission: planned hours admit the device,
  idle hours keep cap-off devices off, and planned temperature targets are lifted to the deadline
  target

Deadline objectives should build on that internal state, not reopen SoC as a user-facing feature
before the broader objective UX is ready.

## Persisted Settings Slice

User goals are stored in the userdata user goal store (`userGoalStore.ts`). The legacy
per-device settings keys `deferred_objective.<deviceId>` (`objectiveStore.ts`) are read only as
the source of the one-time user goal import; until it completes, Smart tasks pause. Each goal's
value is one-shot and datetime-bound
(`DeferredObjectiveSettingsEntry` in `packages/contracts/src/deferredObjectiveSettings.ts`):

```ts
type DeferredObjectiveSettingsEntry =
  | {
    enabled: boolean;
    kind: 'ev_soc';
    enforcement: 'soft' | 'hard'; // soft-only to users; no card sets 'hard' (still tweaks the planner buffer if persisted)
    targetPercent: number;
    deadlineAtMs: number; // absolute UTC timestamp
  }
  | {
    enabled: boolean;
    kind: 'temperature';
    enforcement: 'soft';
    targetTemperatureC: number;
    deadlineAtMs: number; // absolute UTC timestamp
  }
  | {
    enabled: boolean;
    kind: 'energy';
    enforcement: 'soft';
    targetEnergyKWh: number; // 0.1..200, the Flow card's range
    deadlineAtMs: number; // absolute UTC timestamp
  };
```

The store assembles the entries into a `DeferredObjectiveRoster`
(`{ objectivesByDeviceId }`) for the planner and the settings UI. The roster is never persisted.

Storage rules:

- Keep configured objective facts in the user goal store and derived planning output out of it.
- One objective per device. Multiple objectives per device require a later schema.
- Invalid or unsupported settings entries are ignored rather than interpreted with defaults.
- `targetPercent` must be at least 1 and at or below 100 (the EV flow card enforces this range;
  the contract normalizer rejects sub-1% values).
- `targetTemperatureC` must be finite and within the bounded settings range. The Settings UI should
  further constrain it to the device target capability range when that range is available.
- Clearing a deadline for a device that has no objective is a safe no-op: the store leaves the
  settings unchanged and the hours-remaining tracker has nothing to forget.
  Public status-change Flow cards are revision-backed and have no separate trigger cache.
- `deadlineAtMs` is an absolute UTC timestamp. Flow cards take a `HH:mm` local-time argument and
  resolve it to the next future local moment **once at write time**; the persisted value never
  rolls forward on its own. When the lifecycle emitter observes the deadline transition, the
  deadline lifecycle (`onDeadlineReached` in `lib/objectives/deferredObjectives/deadlineLifecycleRuntime.ts`)
  converges the configured fallback and then expires the goal (`enabled: false`), so the same deadline never replans for the next day. Users re-arm by
  creating a new task (Smart tasks page, widget or Flow card).
- Deadlines are soft-only. The Settings UI must not expose a `'hard'` enforcement mode.
- `enforcement` is persisted on EV entries (`'soft' | 'hard'`), but no flow card sets `'hard'` (the
  EV card hardcodes `'soft'`) and there is no deadline-first admission mode — so deadlines are
  soft-only from the user's perspective. A persisted `'hard'` value is not a complete no-op: it
  still widens the planner's variance buffer (`BUFFER_K_HARD` vs `BUFFER_K_SOFT` in
  `profileEnergyResolution.ts`). Cleanup must preserve that semantic for any existing `'hard'` entry
  rather than treat the field as dead. The "push past the daily budget" need is met by rescue /
  exempt-from-budget, not by promoting `'hard'`.

The bridge reads the roster during plan construction (each entry normalized as the store reads
its key), evaluates each enabled objective, and emits structured `deferred_objectives` debug diagnostics.
History and the ended-event bus own terminal outcomes. Public status Flow cards read the settled
active-plan status. Create and clear Flow cards
remain the user-facing surface for managing deadlines. For soft temperature objectives, the
planner uses the evaluation to decide planned/idle participation and deadline target overrides.

When price optimization is enabled, the bridge can allocate from a continuous native price
window starting now even if it ends before the deadline. It projects the remaining work at the
slowest usable rung, using the ordinary one-hour deadline reserve and excluding times already
covered by positive-priced bookings. The saved fallback lets the task run on available power
from its calculated start. Its projected intervals do not create energy floors, priority
reservations, or rescue permissions. New price coverage queues a planning turn on the existing
lifecycle clock and preserves elapsed delivery and compatible priced commitments. A transient
gap or a shorter read keeps the existing compatible plan.

A new task with no current price has no priced window and keeps normal device control. A gap
between two published periods retains the separate missing-horizon behavior.

That gate applies only while the objective still needs future energy. When fresh EV SoC or
temperature progress has reached the target in its progress direction, the bridge emits `satisfied` before price or
horizon gating because no future allocation is needed. `satisfied` remains a live evaluation,
not a terminal completion before the deadline: if a later fresh reading moves away from the target,
the next cycle returns to normal deadline tracking. An EV percentage task decides reached by the
charge-target rule (`isChargeTargetReached`) against the car's highest level this plug session, so a
car that reached the target stays reached while its level stays within the 3-point resume margin
(`resolveEvRemainingPercent`). Progress, completion and the car-limit overlay read that one answer.

Observer near-target idle evidence may accept a temperature objective inside the existing
observer tolerance, only when the classified setpoint covers the requested target. Internal
`capped_idle` evidence below target never completes a task. Energy and EV tasks never consume
thermal evidence. `completionDiagnostic.ts` resolves completion in the task evaluator,
using history's observation of the exact device, deadline, kind and target as the eligibility
gate. Price allocation is independent: a task can complete before prices allow a schedule.
A replacement's first observation cannot inherit the prior task's device-keyed evidence.
Live status and reservations consume that evaluation; history records its acceptance without
reclassifying and reopens on a trusted observer exit or unmet regression. The completion events carry the classification, classified setpoint, measured
progress and requested target so the decision is traceable.

When a task is replaced before its deadline, history records `met` only when
its latest trusted completion still holds; every unfinished task records
`replaced`, regardless of its forecast. The user-change path reads completion
against the old objective before changing settings, so a trusted regression
between lifecycle ticks cannot finalize a stale success. An unavailable read
preserves the last accepted observation. At or after the old deadline, normal
deadline finalization applies. The replacement begins without inherited success.


## Soft Temperature Runtime Semantics

The first temperature UI stores the objective and lets horizon planning calculate planned hours.
Runtime admission for the cap-off case is produced by
`lib/objectives/deferredObjectives/admission.ts` and applied at the planner boundary; terminal
fallback actuation stays on the independent lifecycle clock:

- The allocator settles the schedule hourly; each meter-driven cycle reads the current saved interval between settles.
- Only future-deadline objectives enter admission. At expiry, the objective controller drops
  all task claims immediately, even before the lifecycle clock disarms the setting. The clock
  still finalizes history and retries terminal fallback, but stops publishing live task status
  and diagnostics; the recorded terminal outcome remains authoritative.
- For each live objective whose status is `on_track`, `at_risk`, or `cannot_meet`, an admission
  decision maps the resolved interval claim. A `claimed` interval becomes `planned`,
  a `released` interval normally becomes `idle`,
  and a claimed interval booked at 0 kWh is driven on free capacity only. Only an evaluation whose
  planning is `inactive` (an `unknown` or `invalid` objective, or any task while price optimization
  is off) resolves to `inactive`, returning the device to its normal behavior. A task waiting for
  prices is not inactive: it resolves to `idle` until its latest start and to `planned` after. A `satisfied` task
  keeps governing its device until the deadline: its booked intervals stay as top-ups and every
  unbooked interval holds the device off (`holdCause: 'task_done'`, owner ruling 2026-10-17). Room
  heating that has started has booked every interval to its deadline by then.
- Mode preparation outside its claims and an unfinished battery-level task in
  an unbooked interval can leave the device under `ordinary` control. For the
  charger this requires a metered home, effective Power-limit control, a known
  level and a lower everyday stop. The standing hold handles session hysteresis.
  Departure holds and live releases to cheaper periods retain task control.
  The task still sizes the full need from the current level to the reachable
  target. Its bookings alone supply [forecast demand](../managed-load-forecast.md).
- Capacity-based control on/off is treated purely as device visibility for the planner: cap-on
  devices are always managed; a device the owner has not opted into power limiting is
  normally invisible to PELS (an externally toggled one runs undisturbed). When such a
  device has a non-inactive deferred decision the planner makes it visible for that cycle
  by contributing a term to the device's derived `commandAuthority` — the owner's two
  settings are never written. For idle decisions the planner also seeds the device into the shedding shed-set
  so the shedding lane keeps it off.
- In an hour the task books (`planned`, with or without energy), the shedding and restore
  lanes act on the admitted device with their normal logic and produce their normal reasons
  (cooldowns, restore-pending, capacity, etc.). Soft deadlines therefore still respect budget,
  capacity, priority, and cooldown rules, exactly as the original design called for.
- In an hour the task released (`idle`), the task holds the device, and that hold is the one
  place the deferred plan decides more than participation. A device with authority of its own
  is shed to OFF rather than its limiting floor (a temperature-only device keeps its setback),
  the hold is not capacity pressure (`nonCapacityHoldShed`), and its card reads "Waiting for
  cheaper hours" whatever the task's status, since the avoid set is the `idle` decisions
  themselves (`resolveDeferredAvoidDeviceIds`). Rules of record:
  `lib/objectives/deferredObjectives/AGENTS.md`.
- During planned hours of an active deferred temperature objective, the planner commands
  `max(modeTarget + priceOptDelta, deadlineTargetC)` to the device so the device's own
  thermostat can actually reach the deadline. The price-opt cheap/expensive delta combines only
  with the mode side; the deadline target is never further modulated. The task's setpoint floor
  remains on claimed and released decisions until its deadline, including after satisfaction;
  a released interval still uses its configured limiting posture. The floor applies regardless
  of the capacity-based control toggle (cap-on and cap-off devices both pick it up).
  The temperature floor travels on the governing admission decision and is applied with that
  decision's other decorations in `lib/objectives/deferredObjectives/admission.ts`.
  `resolvePlannedTarget` in
  `lib/plan/planDevices.ts` consumes it after applying the price-opt delta and before the
  capability clip. Capacity-based shedding (`set_temperature` shed action) still wins because
  `buildBasePlanDevice` overwrites `plannedTarget` with the shed temperature when the device is
  in the shed-set.

Priority-ordered contention across multiple
deferred objectives and EV pause/resume admission are shipped — see `notes/ev-ready-by/README.md`.

EV admission has one additional safety gate beyond the temperature path: `binary_restore` is the
only intent that drives a positive (turn-on) command, so it rides only a MEASURED cycle's plan.
`attachDeferredReleaseIntents` takes a `binaryRestoreAllowed` flag from its caller — `true` on the
ordinary measured build, `false` on the silent-meter fail-closed pass — and drops `binary_restore`
when it is false. The gate is one-way: `binary_release` and `shed_release` are negative commands
and ride either plan.

### Active plan persistence and replan policy

`lib/objectives/deferredObjectives/activePlanRecorder.ts` stores the *current* deadline-plan
allocation per device alongside the outcome history described below. Where the history
recorder captures sealed outcomes (met/missed/abandoned), the active-plan recorder
captures the plan that is *being executed right now* so the Settings UI and any
downstream consumer reads a stable allocation rather than re-deriving one on every load.

Persisted shape (schema v2, one row per device in the userdata store's
`deferred_objective_active_plans` table, `lib/objectives/deferredObjectives/activePlanStore.ts`;
the settings UI hears each save as the
`deferred_objective_active_plans_updated` push). The shared contract in
`packages/contracts/src/deferredObjectiveActivePlans.ts` owns the complete shape. Commitments,
original/latest revisions and revision history all carry the same interval booking:

```ts
type DeferredObjectivePlanInterval = {
  startsAtMs: number;
  endsAtMs: number;
  plannedKWh: number;
  plannedAdmissionPowerKw?: number;
  coversFromMs?: number;
};
```

The persisted array name remains `hours`; an entry's duration comes from its bounds, never an
assumed hour. `coversFromMs` retains legacy partial coverage. The shared envelope normalizer
reads only v2; an active plan saved before interval scheduling is not read, and the task replans.
Plan history still migrates its older hourly revisions.

The recorder is fed two events: `markPending` (called from the
`set_temperature_deadline` / `set_ev_charge_deadline` flow cards) and `observe` (called
once per plan cycle with the diagnostic stream, alongside the history recorder).

#### Replan policy

The first plannable full-horizon allocation is the committed schedule. The recorder
persists it as `commitment.hours`, and the diagnostics bridge feeds those hours back into
`planDeferredObjectiveHorizon` on later cycles so admission executes the committed envelope
instead of re-sorting by fresh price or daily-budget optimizer output. A committed plan may
still revise status/source metadata, but optimizer churn alone must not move selected hours
or fire `deadline_plan_changed`.

The horizon engine requires a resolved commitment union: `uncommitted`, or
`committed` with its hours. A committed empty list is a real commitment and
keeps the committed allocation path; it never falls back to fresh optimization.

Priority reservations consume the operational task evaluation: explicit planning,
completion, observed progress, and permissions. Reporting reasons cannot release
or manufacture a reservation. A fresh allocation is authoritative even when it
books nothing; an inactive missing-device evaluation may retain persisted latest
reservations through the eligibility grace.

Runtime consumers must not read `commitment` and `latest` independently. Use the coherent
active committed-plan accessor: `commitment.hours` is the allocator envelope, while the
settled `latest.hours` revision is the control source for frozen reads.
Same-schedule revisions may refine kWh in `latest` without
rewriting the commitment envelope; falling back from `latest` to `commitment` would make
mid-hour and `:58` release decisions stale.

The `plannedKWh` on each committed interval is a **floor** — the minimum kWh the
recorder preserves for that coverage against future optimizer churn — not a ceiling on
how much the allocator may schedule into the interval on later cycles. The interval ceiling
the allocator actually applies stacks three caps via `Math.min`:

- **Step capacity** — `step.usefulPowerKw × durationHours`, where `step` is the
  per-bucket-resolved floor step. For fully-reserved tasks, each bucket promotes
  independently to the highest active step whose `admissionPowerKw` (its nameplate)
  fits the bucket's forecast room, less the lower-ranked reserve —
  generous-headroom hours commit at a higher step (e.g. `max`); tight-headroom hours stay
  at the lower step (or `activeSteps[0]` if even the min step exceeds the forecast). A task
  is fully reserved when every higher-ranked device's draw is in the forecast and every
  lower-ranked device has a known maximum step, or the task holds "May limit
  lower-priority devices". Without that permission the promoted step leaves the
  lower-ranked devices' summed maximum steps to them; the min step never yields to them.
  The daily budget bounds the bucket's energy (the pacing slice below), not its step, so
  "May go over daily budget" plays no part. For other tasks, buckets without a house-load
  forecast, and single-step devices every bucket stays at `activeSteps[0]`. Bounded by the
  device's calibrated useful-power profile.
- **Daily-budget pacing slice** — `bucket.dailyBudgetCapKWh`, the duration-proportional share
  of each overlapping budget hour's `plannedControlledKWh`, read through
  `policyHorizon.resolveMaxUsefulEnergyKWh` (Infinity for `exemptFromBudget` tasks).
  Deliberately not derived by differencing the day-total-clamped `allowedCumKWh` — that
  used to unbook the tail of any day whose plan sums past its budget. This term can
  legitimately be 0 for an hour, which is a forecast of no room rather than a physical
  limit; see "Booking is decided by price, not by forecast room" below for what that means downstream.
- **Physical room** — `resolveBucketRoom` in `policyHorizon.ts` produces one of
  three results. Both bounded cases cap energy at `room.kw × durationHours`.
  The `forecast` value is the planning ceiling less gross background power and
  higher-priority admission power, clamped to zero. The `capacity` value deducts
  only higher-priority admission power because background is unknown. A bucket
  with no ceiling is `unbounded`. The ceiling uses the capacity limit less its
  safety margin, or the grid import target when lower or when Capacity limit is off.
  Higher-priority admission power combines timed step-power bookings of
  governing higher-priority tasks with the maximum known steps of higher-ranked devices
  outside task control. A task with no work left (target reached, or a car at its reported limit) contributes no
  booking. A user task still governs its device, so it is not reserved at its maximum step
  either; a finished preparation leaves its heater to its mode, which is reserved at that maximum. A
  task accepted near its target contributes only its booked top-ups, at their booked power.
  A task governs from its first plan to its deadline (`resolveTaskPriorityHold`, for single
  and grouped goals alike). A task that no longer governs its device (inactive, or past its
  deadline) is reserved at its device's maximum step instead of its settled bookings, never both; only a device with no known maximum keeps
  its bookings. A device without a ladder is bounded at the larger of its live draw and
  its expected power. A device whose task has confirmed non-delivery contributes nothing
  until it draws again, so the tasks below take its room at the next settle. A device
  PELS has no standing command authority over (Power limit off, a battery or panel)
  contributes nothing either: its draw is background, which the forecast already holds.
  A governing task's booked admission power is capped at the current profile maximum. The verdict is
  read per cycle; a change across `:58` settles changes the lower tasks' forecast.
  `backgroundKWh` remains the
  net daily-budget reserve for the pacing slice above; `grossBackgroundKWh` prevents solar
  self-consumption from overstating physical room. The house load is learned whether or not
  Daily budget is on: with the budget off, the daily budget owner publishes the same gross
  reserve as `plannedGrossUncontrolledKWh` once its profile has observed every remaining hour
  of the day, and no budget cap. When only capacity is known, the task commits its
  minimum step and the capacity bound still limits energy. A forecast of zero correctly caps the
  hour at zero kWh.

The allocator keeps the raw daily-budget slice and higher-priority reserved kWh
separate. Ordinary allocation takes the pacing slice minus overlapping reservations,
then applies the device step and physical-headroom ceilings. The budget feasibility
probe lifts only a slice smaller than the tested step's energy capacity, retaining
the same reservation subtraction and physical ceiling. A slice already sufficient
for the step was not itself a budget restriction; making it infinite would erase
another task's reservation and falsely name the daily budget. The probe reports
`sole`, `contributing`, or `none`; the preview carries that resolved verdict to its
reason line rather than guessing from a cannot-finish status.

Horizon inputs require the producer's commitment flag, fully-reserved flag and deadline
margin. The producer resolves these facts once. The horizon uses
its fixed 0.001 kWh satisfaction epsilon, with no caller override.

`prepareAllocation` splits intervals at commitment edges and fills existing bookings first,
so slow drift in `energyNeededKWh` is absorbed into the existing committed hours
instead of spilling sliver allocations into new hours via phase-2 expansion.
The energy epsilon decides whether the task's remaining need is satisfied; it does
not erase positive bucket bookings. In the final seconds of an hour, a booking can
fall below 0.001 kWh and still carry a current-hour claim, active step, and physical
reservation. Persistence preserves positive sub-Wh bookings so the frozen read does
not release the device during the fresh-to-frozen handoff. A zero-capacity bucket
carries no energy; whether it is still booked (at 0 kWh) is the price rule in
"Booking is decided by price, not by forecast room" below. Explicit price releases
still apply, to hours with energy only.
`mergeHoursPreservingCommitment` (`activePlanSchedule.ts`) preserves the floor by taking
`Math.max` of the duration-proportional committed and live energy on each overlapping span,
so a transient shrink in `live.plannedKWh` cannot rewrite the persisted floor downward. Phase-2 expansion adds
uncommitted hours — future hours, and the current hour when it is uncommitted — when even
the committed hours filled to the stacked ceiling cannot absorb the demand (e.g. a hot-water
draw drops the tank ~38 °C and the remaining horizon at the floor step cannot cover the new
kWh requirement). Filling the uncommitted current hour keeps the device on instead of
stranding it at 0 kWh once a task outlives its committed window; a *committed* current hour
is left to phase-1 (its settled budget is the contract for the hour). After the deadline the
lifecycle fallback takes precedence for a cap-off device: the lifecycle clock converges the
configured fallback independently of the power-driven plan. Pre-deadline satisfaction does not end
the task, and it does not hand the device back either (owner ruling 2026-10-17): admission keeps
deciding from the current hour's claim, so a booked hour may top the device up (without escalation
permissions) and a released one holds it in its release posture, at the task's setpoint.

### Booking is decided by price, not by forecast room

An hour can carry 0 kWh for two unrelated reasons, and booking has to tell them apart:

- **The task can finish without it.** The fill met the need in cheaper hours. Skipping such an hour
  is the whole point of price optimisation — "don't use an hour we don't have to".
- **A ceiling left no room.** Most often the daily-budget pacing slice above, or the power left
  after higher-priority tasks: the forecast saw no room, so the allocator could promise nothing there.

The second is a forecast, not a reason to stop a task. So the allocator books hours by price
(`bookBuckets` in `priceBand.ts`, applied by `horizonPlanner` once the plan's status is
known): an hour is booked when it carries energy, when
it is meaningfully cheaper than the dearest hour carrying energy, or when the task needs every hour
(its settled shortfall cause is `budget`, `time_capacity` or `higher_priority_load`, `needsEveryHour`). A floor allocation
that falls short is not enough: a stepped thermal task's floor routinely does while the task finishes
by climbing (`step_power`) or is short only by estimate padding (`estimate`). A booked hour the forecast left no room for carries 0 kWh. Same-band hours are not
booked: on a flat price curve that would claim every hour of the horizon. The deadline reserve is
booked only when it carries energy. Room heating adds its stretch on top (next section). During the final hour before the ready-by time, an unfinished
task can use available power in a released interval. This applies to fresh and saved allocations
with known progress. A device that released bookings after confirmed non-delivery keeps its
existing eligible windows. The live admission carries no budget exemption, boost or startup
reserve. The forecast retains its booked energy. Spare-power intervals, including late runs
with partial prices, do not pause home battery discharge ahead of observed EV charging.

#### Room heating runs in one stretch

A heating goal below the storage-heater operating point (35 °C, `STORAGE_HEATER_OPERATING_POINT_C`)
keeps every period up to its deadline once heating has started, the deadline reserve included. A
room that is let go cools, and its lead time then rests on a late top-up. `continuousHeating.ts`
owns the rule for the singleton planner, the joint allocator and the current-period check, and
does not ask whether the goal is a user task or a preparation:

- The periods outside the price bookings are booked at 0 kWh. They keep the target on free capacity
  and carry no permission, commitment floor or reservation against other tasks. When power is short,
  device priority decides, as for any running device. The energy for staying warm is not forecast.
- A period is left unbooked, a pause, only when a later booking with energy is at least 15 % cheaper
  (`PAUSE_PRICE_MARGIN`) and the plan can finish. The current-period check uses the same margin for
  these goals instead of its ordinary 5 %.
- Before the start the price decides as for any task. The plan also shows the stretch after its first
  booking, so a fresh plan and an hourly replan agree.
- A met target has no energy ahead, so there is nothing to pause for: the next replan books one 0 kWh
  stretch to the deadline. Between replans the saved plan's pauses stand.
- Several goals on one device: each stretch runs to its own deadline, and a period is held at the
  highest target among the goals that keep it.

Heating has started when the goal, or another goal in the same device group, has claimed a period.
That fact is `claimedPeriod` on the goal's delivery checkpoint. The saved plan cannot answer it: a
replan drops elapsed bookings, and an edit or a joining goal replaces the plan. The checkpoint
survives replans, target edits and restarts. A changed deadline starts a new one.

The saved plan's `hours` are the bookings, and `plannedKWh` is what each promises, possibly 0.
Readers of scheduled operation (duration, first start, revision log, preview and
"allocation changed" Flow event) read only the intervals with energy
(`hoursWithPlannedEnergy`, `packages/shared-domain/src/deferredPlanBookedHours.ts`). Only hours with
energy are commitment floors: the merge neither keeps a 0 kWh booking the live plan dropped nor
treats it as churn, and the committed allocator does not fill it ahead of cheaper committed hours.

The producer resolves one flat `currentHourClaim` (`resolveCurrentHourClaim` in
`currentHourClaim.ts`), which admission maps 1:1 onto a decision and the reason-line resolver reads
rather than re-derives:

| Claim | When | What the device gets |
|---|---|---|
| `claimed` | the task books the hour, with or without energy, and no release applies | driven: the task's setpoint floor, start-policy lift, budget exemption; in an hour with energy also the escalation permissions (limit and pause lower-priority devices). A satisfied task's booked hour is a top-up and gets none of the permissions |
| `released` | the hour is not booked (for room heating: a pause) and the task can finish without it, OR a price release applies | held off: with standing authority (power limiting on, or "Only PELS starts this device"), turned OFF by the planner; with authority lent by the task, the configured release posture. The task's setpoint floor still rides the decision, so a lower mode target is not written over it; the shed posture carries its own limit |

Escalation backs a promise, so a 0 kWh booking carries none: the startup reservation is
priority-blind, and a boost past the shed invariant yields only to a higher-priority device that
is already limited (since 2026-11-03), never to one that has merely reserved the hour. Either
would let a task take an hour a higher-priority task reserved. A 0 kWh booking runs on capacity
that turns out to be free.

**During an active task the task decides whether the device runs, also with Power-limit control on**
(owner ruling 2026-09-25). A task can aim higher than the mode would (a water heater at 65 °C where
the mode says 45 °C), so running as normal in a `released` hour spends energy the task scheduled
for a cheaper one. A power-limited device used to stay on "the planner's normal lane" there, which
had nothing to hold a stepped device with. Admission force-sheds it with `deferredHold: 'off'`,
and the planner sheds it to OFF, not to the owner's limiting floor. A device the task lends
authority to receives `deferredHold: 'configured'` and keeps its configured release posture.
Neither hold counts as capacity pressure or starvation, or clamps unrelated stepped devices
(`lib/objectives/deferredObjectives/AGENTS.md`
§ "During an active smart task, the task decides whether the device runs").

A task that falls short books every hour, and the claim reads the settled `floorShortfallCause` as a
backstop (a commitment saved before this rule, or an hour outside the booked set):

| `floorShortfallCause` | Unbooked hour resolves to |
|---|---|
| `budget` | `claimed` |
| `time_capacity` | `claimed` |
| `higher_priority_load` | `claimed` |
| `step_power` | `released` |
| `estimate` | `released` |
| `none` | `released` |

The ones that release are those where the task can still finish without the hour: `step_power`
(`feasible_above_floor`) means the climbed-band probe already proved the booked hours do the job
once the executor climbs, and `estimate` means the gap is entirely the `k·SE` variance padding.
Both are ordinary states for a stepped thermal task, so gating on the raw floor shortfall would
switch price optimisation off for most of them.

Giving up a booked hour is a separate, later step: `CurrentPeriodNeedChecks` (`currentPeriodNeed.ts`)
asks once per quarter hour whether the remaining need fits the later, cheaper booked periods at the
power the device has reached. It applies to every device and task kind (started room heating counts only bookings
with energy at least 15 % cheaper); a stepped charger then drops
to its lowest step instead of stopping.

The same answer sets how much a kept period may draw. A higher device, on an expensive hour,
consumes up to the booked capacity; on a cheaper hour, it consumes as much as its need. A period
is expensive when later, meaningfully cheaper booked periods exist that do not hold the rest; the
device then runs up to the step booked there. It runs above the booked step only when the task
would otherwise miss: its bookings (expensive periods at their booking, cheaper periods at full
reached power) and the last hour before ready-by cannot cover the need, and then only as far as
the need asks. A period with no cheaper booked period after it, flat prices included, has no step
limit. One goal or several, user task or mode preparation, the rule is the
same; a device whose goals are planned together keeps to its booked step where a single goal would
give the period up, because its saved actions cannot make up a released period. The rule and its reasons are in [`execution-adaptation.md`](./execution-adaptation.md) work item 2.

Two consequences worth knowing before reading either as a bug. A budget-bound or infeasible task
never releases an hour for being empty, because it books every hour. Any task can
still give up an hour whose energy fits the cheaper booked ones. And the frozen mid-hour read replays
the `:58` settle's `floorShortfallCause` rather than recomputing sufficiency from the live need —
recomputing would put a control decision back on the per-cycle clock the two-clock design removes,
and a device idling in a released hour drifts, so the answer would cross back and forth mid-hour.

One distributional effect to know about, which is not a defect: the budget layer deliberately
allocated ~0 controlled share to the expensive hours so the share would land in the cheap ones the
task actually books. Running the device in a zero-share hour it booked at 0 kWh spends budget now,
and `computeDailyUsageSoftLimit` then hands a tighter pace to the cheap hour the task claimed — a
task can cannibalise its own plan. The day rollover bounds it, so an overnight deadline (the EV case
this was found on) is largely safe; a same-evening deadline is more exposed.

Proven across a whole task lifecycle in `test/integration/smartTaskHourBookingLifecycle.test.ts`, and
hour by hour in `test/integration/smartTaskHourBookingAdmission.test.ts`.

The recorder treats the per-cycle horizon plan as advisory and only writes a new revision on
these triggers:

1. **`flow_card`** — A deadline flow card fires. If prices for the horizon are already
   available, the next plan cycle stamps `original` + `latest`. Otherwise the record is
   created with `pending: true` until the next trigger fires.
2. **`prices_arrived`** — `pending` flips to false because the planner produced its
   first horizon plan. Stamps `original` + `latest`.
3. **`objective_changed`** — A replan observes a different objective signature mid-flight.
   User-initiated changes finalize the prior history run, clear the active record, and seed
   a new pending plan.
4. **`prices_revised` / `schedule_revised`** — Optimizer-selected hours that disagree with
   the commitment are ignored (committed schedule cannot shrink); phase-2 expansion may grow the commitment
   when step capacity is exhausted; otherwise only metadata changes such as status or
   budget-exhaustion drift can write a `schedule_revised` revision. Drift inside a committed
   hour's step capacity does not write a revision at all — `sameHourSchedule` excludes
   `plannedKWh` so the within-hour growth path is silent end-to-end.
5. **`rate_refined`** — A learned kWh-per-unit value replaces a conservative bootstrap fallback,
   or otherwise changes the energy basis enough to produce a different stable allocation.
6. **`device_unavailable`** — The diagnostic stops appearing for an extended period
   while the deadline is still in the future. Tracked for future use; today the
   recorder simply drops the record once a diagnostic disappears, matching the
   history recorder's abandon path.
7. **`measured_deviation`** — A learned per-unit energy rate has drifted far enough from the
   committed plan baseline that the plan's energy basis changed. Emitted by the active-plan
   recorder; richer Flow tokens for this reason remain deferred.
8. **`direction_changed`** — The thermostat's resolved progress direction (heating or cooling)
   changed while every user-owned objective field and Flow permission stayed the same.
9. **`flow_permission_changed`** — Only the task's rescue permissions changed (the signature
   differs only in its rescue segment, `compareObjectiveSignatures` in `activePlanSignature.ts`).

A normal plan cycle whose output does not change committed-plan metadata does **not** mutate
the record. This is what makes the plan stable: the runtime can re-evaluate every cycle, but
only listed triggers produce a new revision, and committed hours remain the execution source
until the user clears/replaces the objective or the deadline passes.

**Revision history (`history[]`).** Each replan that writes a new `latest` revision also
prepends the prior `latest` onto a bounded `history[]` array, FIFO-pruned to
`MAX_HISTORY_REVISIONS = 20` entries (in `activePlanRevisionBuild.ts`). The head of the array is
always the revision immediately before the current `latest`. The cap covers any realistic
smart-task lifecycle — schedule-changing replans are typically single-digit per task — while
keeping per-device persistence ≈60 KB worst case (48-bucket horizon × 20 revisions × ~50 B
per bucket; the recorder comment is the authoritative reference). Legacy persisted plans
without the field load as if the array were empty and start populating on the next replan.

The settings UI helper `buildActivePlanRevisionLog`
(`packages/settings-ui/src/ui/activePlanRevisionLog.ts`) turns `latest` + `history` into the
most-recent-first row list the inline `<details>` panel on the smart-task detail page
renders; the same row shape is reused on the post-finalization history-detail page via the
`.plan-revision-*` CSS classes. Companion helper `buildActivePlanRevisionLogSummary` resolves
the panel's visibility gate (`shouldShowPanel`) and collapsed-state summary line — the
settings-UI panel hides itself when every revision in the chain was a direct user action
(today: `flow_card`), so a brand-new task whose only revisions are user-fired Flow cards
doesn't render a panel that says nothing the user doesn't already know. When the chain
contains at least one planner-initiated revision the panel renders and the summary line
narrates the most-recent planner action even if a newer user action is also present.

Records are dropped automatically when:
- The deadline passes (the history recorder records the outcome from its own observation).
- The diagnostic stops appearing for the device (objective was disabled, device removed,
  evaluator dropped to unknown indefinitely).

The Settings UI bootstrap (`SettingsUiBootstrap.deferredObjectiveActivePlans`) reads the
recorder snapshot directly rather than re-allocating from prices on every page load. The
deadline-plan page renders a *pending* hero state when `pending: true` and a *ready* hero
plus chart when `latest` is populated.

### Plan history capture

`lib/objectives/deferredObjectives/planHistory.ts` runs alongside the diagnostics evaluator to
capture per-(device, deadline) outcomes for the Past tasks list on the Smart tasks tab and
for the per-entry detail view at the `?page=deadline-plan&historyId=…` SPA route inside
`index.html`. (The standalone `deadline-plan.html` sub-page was removed because the Homey
mobile WebView does not inject the Homey SDK on sub-pages; the deadline-plan view now lives
as an in-page route off `index.html`.):

- The recorder observes the diagnostic stream once per plan cycle. It starts an in-progress
  record on the first future-dated diagnostic for a `(deviceId, deadlineAtMs)` pair, refreshes
  progress + planning flags each cycle, and stamps `metAtMs` when completion is accepted.
  If progress moves away from the target before the deadline, the recorder clears that live
  satisfied marker and continues tracking; a later recovered `satisfied` status stamps the later
  met time.
- A run is finalized as `met` when current completion is accepted: the requested target is
  reached in its progress direction, or eligible observer near-target acceptance still holds.
  Unavailable progress preserves the last accepted completion. A run whose final reading ends
  within one unit of its target, on the short side, is also `met` (owner ruling 2026-12-12):
  1 percentage point of battery level, 0.1 kWh of energy, 0.5 °C of temperature
  (`taskCompletion.ts`). An energy task needs positive delivery to qualify for this tolerance.
  While open, the task works to its exact target. A run accepted on tolerance has no
  `metAtMs`. An unfinished run is `missed`
  when the deadline passed short of the target, `abandoned` when the user
  clears the objective (or when the diagnostic stops appearing for >1 hour with the deadline
  still in the future), `replaced` when the user picks a new deadline or changes the target
  value on the same deadline, and `unknown` when there's not enough fresh input to classify.
  These stored outcome names are internal compatibility values. Public Settings UI labels
  expose `met` as `Succeeded`, `missed` as `Missed`, `abandoned` as `Abandoned`, and
  `replaced` as `Replaced`.
- Flow card writes route through `applyDeferredObjectiveChange`
  (`lib/objectives/deferredObjectives/objectiveChange.ts`) so a user-initiated replace or clear
  finalizes the prior in-progress run immediately rather than waiting for the abandon-grace
  window. The lifecycle deadline transition (`onDeadlineReached`) stays
  on the `deadline_passed` classification — only user-initiated changes whose prior deadline is
  still in the future produce `replaced` or the prompt `abandoned` for unfinished runs.
  A still-satisfied run records `met` instead. When the prior
  deadline has already elapsed at the moment of the user change, `applyDeferredObjectiveChange`
  calls `planHistoryRecorder.finalizeElapsedDeadline` instead, which pushes a
  `deadline_passed` entry synchronously (resolves to `met`/`missed` from observed progress).
  Synchronous finalization matters in `power_source = flow` mode where the next plan cycle
  can be arbitrarily delayed; the at-deadline `finalizeStaleRecords` sweep would otherwise
  drop the just-completed entry on restart. A "When deadline reached" → "Set deadline" Flow
  chain therefore classifies the just-completed task as met/missed instead of muted-Abandoned.
  The active-plan hero still swaps immediately in that case.
- Same-deadline target changes finalize the prior history entry as `met` if it is still
  satisfied, otherwise `replaced`, clear the old active plan, and start a fresh pending active plan.
  History and the current-plan hero now
  both treat a target/deadline edit as abandoning the committed schedule and starting a new
  run.
- Each observed interval's booking is recorded once in `hourStartBookings`
  (`captureHourStartBooking` in `planHistoryHourStartBookings.ts`), retaining explicit start/end
  bounds. The source is the revision in force at the native price period's start, or the run's
  first plan when it arrives mid-period. Booking coverage and the deadline can split that period
  further. A whole interval with no tick remains unobserved. Saved captures win after restart;
  when a new price grid overlaps an old capture, only uncovered spans may be added.
  The motivating hourly incident remains relevant: an overnight EV run's final revision held
  only `plannedKWh: 0.03` against 29.6 kWh delivered, so a final revision cannot reconstruct what
  earlier intervals had scheduled. The chart bands, delivery strip, receipt and logged
  `plannedKWh` read these captures through
  `pickScheduledHours`; older entries without them retain the final-revision fallback.
  This is planning telemetry, not the run's initial need: the hourly `:58` settle can rebook an
  under-delivered interval's energy later. The Missed shortfall chip uses
  `initialEnergyExpectedKWh` instead (an energy task's target; the delivered figure when neither
  is known). Coverage copy stays hidden when captures exist, because saved captures survive a
  restart while `observedIntervals` do not. Only rows predating booking capture itself migrate
  to no captures; existing hourly captures migrate to explicit 60-minute intervals.
- History v7 retains import-price contributions with interval endpoints and their recorded cost.
  Integration splits held meter readings at actual price boundaries; unpriced spans still add
  energy and leave total cost incomplete. A source correction within the same period retains the
  energy-weighted price actually accumulated. Each SQL row is a versioned envelope;
  a row without one is removed on read.
- The run's committed need, `initialEnergyExpectedKWh`, is captured once, on the first cycle
  that can state it while nothing has been delivered (`backfillCommitment`); after delivery a
  stated figure is a remainder. Its readers set it against delivery: budget-damage sizing of a
  budget-caused miss (`lib/weather/deadlineMissBudgetDay.ts`) and the Missed shortfall chip.
  Every open run is saved with the in-progress metered state and merged back after a restart
  (`planHistoryMeteredRun.ts`, which owns both directions), the saved start, start progress,
  commitment and bookings winning. A saved user run that began before another recorded user
  run of the same device began is discarded at load or recovery instead (a device runs one user
  task at a time, so the later run superseded it); merging it would date the live run back to
  the stale start and add the stale delivery. Each merge logs `deferred_objective_saved_run_merged`
  and each discard `deferred_objective_saved_run_discarded`. A run still learning is saved as `learning`, carrying its
  trusted start progress as the anchor; it is saved as `unknown` instead once energy was
  delivered (which also keeps the row readable by an older build) or when it had no trusted
  start. After a restart it resumes as `resumed_learning` and may still capture its
  requirement, but only while restored plus live delivery is zero and its progress has not
  moved toward the target by `RESTART_PROGRESS_DEADBAND` (`planHistoryInProgressState.ts`)
  since that anchor: energy delivered while PELS was down is never metered. Once moved it is
  unknown for good. Rows already saved as `unknown` (every learning run an older build saved)
  stay unknown.
- Entries are persisted to the userdata store, one row per entry (`planHistoryStore.ts`), with a 30-entry rolling cap.
  Throttled writes happen on finalize (rare); `onUninit` flushes any pending entries.
- The Settings UI fetches this via `/ui_deferred_objective_history` and renders
  per-device cards in the History tab next to the existing current-plan view.

End-of-run events for smart tasks are surfaced via the unified `deadline_ended` flow trigger,
published by the plan history recorder at finalization. The trigger has a `device` arg and carries
`device_name`, `outcome` (stable id: `succeeded` / `missed` / `abandoned`), `shortfall` and
`shortfall_known` tokens. `replaced` (user changed the
deadline) and `unknown` (PELS never observed enough to classify) outcomes are intentionally
suppressed — they do not fire the trigger. Backfill entries reconstructed from settings after a
PELS-off window also stay quiet so users do not receive retroactive notifications.

Original design semantics (still authoritative for future slices):

- Planned hours are the hours selected by the deadline plan to add useful energy before the
  deadline.
- Inside planned hours, the device uses normal PELS behavior for shed/restore admission, cooldowns,
  budget, and priority. The one exception is the temperature setpoint: the planner lifts the
  commanded target to `max(modeTarget + priceOptDelta, deadlineTargetC)` so the device's own
  thermostat can actually reach the deadline. The deadline target is never further adjusted by the
  price-opt delta.
- A hour booked at 0 kWh is outside the plotted plan, but the task books it on price or because it
  cannot finish without it: the forecast left no room, so nothing is promised. The device runs when
  capacity turns out to be free, regardless of the Power-limit control setting. Room heating that has
  started books its remaining periods the same way.
- A released hour is one the task can finish without, or whose energy fits cheaper booked hours. During an
  active task, the device is held off in that hour even when Power-limit control is on. With
  authority borrowed by the task, it returns to its configured release posture.
- When no active task controls the device, Power-limit control on allows normal capacity-based
  behavior; with it off, PELS does not start the device through that lane.
- Soft deadlines should still respect budget and capacity planning. Soft means the objective is not
  a separate hard-safety override; it does not mean PELS may ignore the deadline as the normal path.
- Priority affects planning risk and normal PELS decisions, not whether the deadline card stores a
  temperature target.

## Goal

PELS should evaluate whether a managed load is likely to reach a desired ready state by a
deadline, then bias restore and admission behavior only as much as needed while preserving hard
capacity safety.

The same internal model must support different user-facing languages:

- Water heaters: target temperature by time, optional reserve temperature, observed temperature,
  stored usable energy when available, and mode constraints.
- EV chargers: battery percent, target percent, connected/session state, conservative charge rate,
  and departure time.
- Generic flow-backed storage: reported percent, stored energy, remaining energy, target, and
  deadline values supplied by flows or PELS config.

Percent, temperature, and manual reports are input languages. Internal planning should prefer
energy, conservative net rate, and time.

## Core Abstraction

Keep device-specific interpretation outside the generic planner. The planner should consume a
generic objective evaluation, not raw EV or water-heater semantics.

The intended pipeline is:

1. **Objective state** stores reported/configured facts with timestamps and provenance.
2. **Adapter/domain mapping** converts user-facing state into usable stored energy and target
   energy where possible.
3. **Rate estimator** determines conservative net gain rate and confidence.
4. **Objective evaluator** computes deadline health and the minimum required device action.
5. **Planner integration** uses that evaluation in restore/admission while preserving safety.

This gives PELS one planner contract for both EVs and heaters:

- How much energy remains?
- How fast can this device conservatively add useful energy?
- How much time remains?
- What is the minimum step/mode/action required to remain on plan?

Trustworthiness is deliberately NOT on this contract: admission
(`lib/objectives/deferredObjectives/admission.ts`, `resolveDecision`) maps
`planning.kind === 'inactive'` to `inactive` before the plan build, so nothing untrusted reaches the planner to judge.

## State vs Evaluation

Persisted/reported objective state must be separate from derived planner evaluation. This follows
the state-management rule that observed, planned, commanded, and effective planning state must not
be collapsed into one object.

> **Note:** the types below are forward-design types capturing the eventual planner contract.
> The shipped persisted shape is `DeferredObjectiveSettingsEntry` (see §"Persisted Settings Slice")
> and the shipped evaluation type is `DeferredObjectiveDiagnostic` in
> `lib/objectives/deferredObjectives/diagnosticTypes.ts`, produced by `taskEvaluationCoordinator.ts`.
> Fields below that don't appear on the
> shipped types (e.g. `stableStatus`, `requiredAverageKw`, `conservativeNetGainKw`) are
> aspirational and may never ship as named. **Shipped status enum is `cannot_meet`**, not the
> aspirational `cannot_be_met` shown below; the Flow-card surface adds a third translation —
> the deadline-status trigger emits `unachievable` (with legacy `cannot_meet` still accepted by
> the runlistener for backward compat).

The original forward-design `DeviceObjectiveState` / `DeviceObjectiveEvaluation` /
`ObjectiveRateEstimate` type sketches have been removed from this note — they never shipped as
named and were drifting from reality. The shipped equivalents are:

- **Persisted state**: `DeferredObjectiveSettingsEntry`, one per device key (`packages/contracts/src/deferredObjectiveSettings.ts`).
- **Evaluation**: `DeferredObjectiveDiagnostic` (`lib/objectives/deferredObjectives/diagnosticTypes.ts`,
  produced by `taskEvaluationCoordinator.ts`), status enum `unknown | on_track | at_risk | cannot_meet | satisfied`.
- **Rate estimate**: the learned-profile model in `lib/objectives/` (see §"Learned Profiling First").

The enduring design rule still holds: the planner consumes a generic objective evaluation in
conservative-energy/rate/time terms, never raw EV or water-heater semantics, and uses a derated
(conservative net gain) rate for feasibility, not raw electrical power.

## Native vs Flow-Backed Inputs

PELS needs two integration modes.

### Generic Flow-Backed Objectives

Flow-backed objectives are a later exposure layer, not the first public surface. Generic devices
must eventually provide objective data through explicit PELS flow cards, PELS user configuration,
or a purpose-built integration. PELS should not inspect arbitrary app-specific settings for generic
devices.

Future generic inputs may include:

- report progress percent
- report current stored energy in kWh
- report remaining objective energy in kWh
- report measured storage temperature
- set target percent
- set target temperature
- set capacity in kWh
- set soft deadline
- clear objective

These cards should not be exposed until objective planning, diagnostics, and user-facing semantics
are ready enough that the feature can be explained and supported end to end. If a flow later
reports only percent without capacity, remaining energy, or a direct time estimate, PELS may
display the progress but must not produce optimistic deadline planning.

### Native Adapters

Native adapters may use known capability mappings, settings, and device profiles. Native discovery
must be explicit per adapter or device family. Do not scrape arbitrary setting names into generic
planner truth.

Every inferred value must carry provenance such as `capability`, `settings`, `native_profile`,
`user`, `flow`, or `learned`.

Native adapters own device-specific translation. Examples:

- A water-heater adapter can translate temperature and mode into usable stored energy.
- The existing EV SoC snapshot support can become an EV objective input once target/capacity or
  direct remaining-energy semantics exist.
- A future learned model can estimate net gain rate by step or charge rate by SoC band.

## Learned Profiling First

The first implementation step is profiling, not deadline control. PELS should learn compact
per-device conversion and rate facts from observed behavior before it tries to decide whether a
deadline can be met. The EV settings bridge started from that foundation: it uses learned
kWh-per-percent to calculate required energy. EV admission and pause/resume actuation have since
shipped (see `notes/ev-ready-by/README.md`).

For temperature devices, the useful learned unit is energy per degree of movement toward the
task target:

```text
kWh per 1 C temperature change in the resolved direction
```

For EVs, the equivalent is energy per percent:

```text
kWh per 1% SoC increase
```

These profiles must be compact and bounded. Store aggregate statistics and the latest accepted
sample per device, not raw history. The profile should carry confidence and provenance, and it
must remain diagnostic until enough valid observations exist to support planner decisions.

Non-stepped heating temperature devices also learn sustainable electrical delivery power.
An uninterrupted 30-minute window of confirmed heating demand integrates the direct device
power reading, including zero-power portions of thermostat cycling (5 W or less counts as
standby). The device must be at least 1 °C below its confirmed target with heating permitted
by PELS. Holds, limits and pending control break the window. A brief skipped sample can
retain the window when observer and plan coverage remain continuous. Entirely unpowered windows contribute
no delivery-rate sample. The median of the latest eight qualifying windows within 14 days
becomes usable after four observations. Heating temperature tasks and mode preparation cap
useful power at this rate. Admission power still reflects the existing instantaneous power
estimate. The energy-per-degree profile continues to size the required energy independently.

Temperature-device profiling should not require tank volume or static thermal capacity. Real
devices may change mode, set temperature, usable capacity, and heat-transfer behavior. Until a native
adapter or user setting supplies trusted capacity facts, PELS should learn from observed
temperature changes and credible energy evidence instead.

Credible energy evidence can come from:

- measured device power (`measure_power`, `meter_power` deltas, Homey Energy per-device power)

A step's configured planning power is not evidence: it is what the device is expected to draw,
not what it drew, for any device (owner ruling 2026-09-27). A device reading on at a step while
its meter reads 0 W (an Easee in its hold after a resume, a water heater whose thermostat has cut
out) drew nothing, and crediting the step billed that to the learned rate. With no measured
reading, a sample carries no energy (`lib/objectives/samples.ts`).

Whole-home power and broad controlled-load attribution are not enough by themselves to create
high-confidence per-device energy conversion. If credible energy evidence is missing, PELS may
still learn progress rate such as `C/hour` or `%/hour`, but should not derive `kWh/degree` or
`kWh/%` from it.

## Connected 300 First

The first implementation should be native or semi-native around the existing stepped-load model,
with Connected 300-style devices as the validation target.

The user-facing objective should be temperature-first:

- reach `X C` by a deadline
- optionally maintain or reserve at least `Y C`
- show likely, at risk, cannot meet, or unknown/stale

Do not expose fill level, battery state, or storage percent as the primary UX for water heaters.
Those may exist internally or diagnostically, but users will expect "hit temperature X at time Y".

### Thermal Energy Semantics

Shipped v1 uses a learned `kWhPerUnit` (kWh per 1°C) multiplied by the remaining temperature
gap in the device's progress direction to derive `energyNeededKWh`. The profile learns from
temperature movement toward the task target with credible energy evidence
(`lib/objectives/profiles.ts`), keeping heating and cooling rates separate. There is no anchored
"baseline temperature" in the shipped path — the profile is unit-rate based and the directional
temperature gap carries the rest:

```ts
remainingDegrees = progressDirection === 'increasing'
  ? Math.max(0, targetTemperatureC - currentTemperatureC)
  : Math.max(0, currentTemperatureC - targetTemperatureC);
energyNeededKwh = kWhPerUnit.mean * remainingDegrees;
```

This is intentionally simpler than the tank-volume / baseline-temperature math required for
explicit usable-stored-energy modeling. The baseline-anchored design below is preserved as
future direction for a native adapter that owns trusted capacity facts (e.g. reports stored
energy directly or carries a reserve baseline).

#### Future native-adapter design (not the v1 path)

For thermal storage, `currentEnergyKwh` *would* mean usable stored energy relative to an
adapter-defined baseline rather than vague total heat content. A native adapter could compute:

```ts
currentEnergyKwh = energyBetween(baselineTemperatureC, measuredTemperatureC);
targetEnergyKwh = energyBetween(baselineTemperatureC, targetTemperatureC);
energyNeededKwh = Math.max(0, targetEnergyKwh - currentEnergyKwh);
```

The baseline would need to be explicit in the adapter/profile (minimum useful temperature,
reserve temperature, or another device-specific comfort/safety baseline). When a device reports
stored energy directly, prefer that over a temperature-derived estimate. Temperature can still
be used for UX, diagnostics, and fallback mapping. None of this ships today.

### Step Selection

Connected 300-style devices are stepped loads. Objective evaluation should compute the lowest step
that keeps the objective on plan:

```ts
expectedStepId?: string;
```

Evaluate configured steps in order:

1. Off
2. Lowest active step
3. Next active step
4. Highest active step

Choose the lowest step whose conservative projected completion meets the applicable deadline
margin. If no step can meet the deadline, request the highest allowed step and set
`status = 'cannot_be_met'`.

Objective urgency protects only the requested minimum step. Higher steps remain opportunistic.

Examples:

- If `Off` is enough, request no power.
- If `Low` is enough, protect `Low`.
- If `Low` is not enough but `Medium` is, protect `Medium`.
- If only `Max` plausibly works, protect `Max`.
- If the target is already met, request no step.

This changes the old broad stepped-load invariant. The long-term invariant should be:

> PELS should keep as many devices active as possible, unless a storage objective must use a
> higher step to remain on plan.

## EV Semantics

EV deadline support should use the same objective model but different adapter semantics. Internal
SoC observation already exists; deadline planning is the future layer that adds target, capacity or
remaining-energy semantics, conservative rate, and deadline evaluation.

User-facing EV inputs are normally:

- battery percent
- target percent
- ready/departure time
- charger power or session charging estimate

Derived energy from percent requires capacity:

```ts
currentEnergyKwh = progressPercent / 100 * capacityKwh;
targetEnergyKwh = targetPercent / 100 * capacityKwh;
energyNeededKwh = Math.max(0, targetEnergyKwh - currentEnergyKwh);
```

If capacity is missing, the objective may display progress but deadline planning should be
`unknown` unless a direct remaining-energy or remaining-time estimate is available.

EV progress belongs to the charger session:

- disconnect or unplug invalidates effective progress
- reconnect starts a new session boundary
- planning uses only a `known` level within a live session; there is no age gate
- a level that is not `known`, or an invalid session, must not drive scheduling
- previous raw SoC may remain visible only for diagnostics

For the first EV objective implementation, actuation should remain pause/resume unless a
stepped/current profile exists. Do not add phase/current control without a separate design and PR.

EV deadline control must distinguish deadline charging from normal managed charging. A deadline
objective may start, resume, or step up charging only while that action is needed to meet the
target. When the target is met, PELS removes the deadline charging request, but the task keeps
governing the charger until its deadline (owner ruling 2026-10-17): every hour it did not book
holds the charger paused, with Power-limit control on or off, and an hour it booked may top up.
What happens after the deadline depends on the per-device Power-limit control setting:

- Power-limit control on: normal managed charging resumes once the task ends. This matters when
  the deadline target is below 100% and the charger would otherwise keep charging; PELS manages it
  through normal capacity, priority, budget, and price policy.
- Power-limit control off: PELS leaves the charger alone for normal capacity, budget, and price
  work. If the deadline objective was the reason PELS allowed charging, meeting the target removes
  that allowance and PELS pauses charging. It does not restart charging unless a new or changed
  deadline target, boost, or manual/user action asks for it. Implementation: a satisfied
  task keeps its admission decision until the deadline, and an hour it did not book is a released
  hour, so admission emits `binary_release` and the executor pauses the charger and retries after
  the pending window until Homey observation confirms it
  (`test/e2e/deferredObjectiveSatisfiedReleaseSdkE2E.test.ts`). At the deadline the lifecycle
  clock's `onDeadlineReached` (`deadlineLifecycleRuntime.ts`) converges the fallback and disarms
  the task.

### The car's own charge limit

An EV task whose car's configured charge limit sits below its target plans to that limit
(owner decision 2026-12-04). A car limited to 70 % sizes an 80 % task for 70 %
(`resolveReachableTargetValue`, `diagnosticProgress.ts`). A car stopped there has not met
the task (owner ruling 2026-12-26): the completion is `device_stopped` with a
`reported_limit` stop (`taskCompletion.ts`), which leaves no work (nothing is booked above
the limit), reads Device idle and grants no rescue permissions. The charger stays held at the
limit. If the stop still holds at the deadline the run ends `device_idle`; a final reading
within the end-of-run tolerance of the target still ends met. The limit comes from the car's
Homey app, through the car link or a car that is its own charger. A limit inferred from the
car's own stops never sizes the task; a car the car link reports idle at such a limit
(`limit_reached`) reaches completion as the same stop through the device constraint read in
`captureTaskProgress`, leaving the ordinary work in place, so the charger stays offered. The
car link's other stops (`self_stopped`: not accepting charge, or its own schedule) do not
reach completion; delivery evidence reports them (`deliveryEvidence.ts`).

The planner re-sizes the task from the current limit every cycle and keeps committed hours,
so raising the limit in the car reopens the task and books the extra energy. Runs archived as
met with `metReason: 'observed_limit'`, or between 2026-10-04 and 2026-12-04 as missed at the
car's limit, keep that outcome; a run in flight saved as met at the limit resumes unmet.

Delivery evidence names the device limit or confirmed non-delivery, rather than inferring
capacity pressure from missing energy.
See [delivery evidence and attribution](../smart-task-miss-attribution.md).

## Energy Calculation

Shipped v1 uses a single path:

```ts
energyNeededKwh = Math.max(0, kWhPerUnit.mean * remainingUnits);
```

where `remainingUnits` is the temperature gap in the device's progress direction for thermal or
`(min(targetPercent, configured car limit) - currentPercent)` for EV. The `kWhPerUnit` value comes from the learned
profile (for EV, the car's own where PELS knows the car, see "EV rate per car"), or for EV from
the conservative bootstrap (`BOOTSTRAP_EV_SOC_KWH_PER_PERCENT = 1.0`) until learning matures. Source: `lib/objectives/deferredObjectives/profileEnergyResolution.ts`.

Available time:

```ts
availableHours = Math.max(0, (deadlineAtMs - nowMs) / 3_600_000);
requiredAverageKw = energyNeededKwh / availableHours;
```

If `energyNeededKwh <= 0`, the objective is met (status `satisfied` via `energy_already_met`).

Missing, invalid, or impossible inputs produce `unknown` or `cannot_meet`, never
optimistic planning. For EV SoC, a level the producer does not report as `known`, or an
inactive session, collapses to `unknown`; PELS applies no age gate. For temperature, stale
(aged-out) progress is **not** stale-by-trust — Homey thermostat drivers only push
capability updates on value change, so a healthy device steady at setpoint
legitimately goes silent for hours; the last-seen temperature is credited as long
as the device has ever produced a trusted observation.

### Energy objectives (shipped)

An `energy` objective ("deliver N kWh to this device by the deadline") uses the "current and target
energy" mode below, with no level of the device's own: `currentEnergyKwh` is the energy the device
has taken since the task started, and `targetEnergyKwh` is the task's target. It exists for a
relay-switched water heater, which has neither a temperature nor a battery level.

- **Which devices**: pure on/off devices (an on/off axis, and no charger role, temperature target
  or stepped ladder) and EV chargers (`resolveDefaultSmartTaskKind` / `supportsSmartTaskKind` in
  `packages/shared-domain/src/smartTaskDeviceKind.ts`). For a pure on/off device `energy` is its
  only kind; a charger defaults to a battery target, and the Smart tasks page and widget offer an
  energy task instead for a plugged-in charger with no battery level
  (`resolveSmartTaskCreationKind`). Creating a
  task also needs a live power reading (`supportsSmartTaskKind`): the device's own `measure_power`
  or Homey Energy's live figure. A rate the device layer derived from a cumulative meter lingers
  after the device switches off and would count energy never taken, so meter-only devices are not
  offered.
- **Progress** is counted by `EnergyTaskDeliveryTracker` (`energyDelivery.ts`) on the lifecycle
  clock and read by the bridge through an injected reader, so `resolveObjectiveProgress` stays a
  value question. The draw each tick saw is booked over the time until the next tick, however long
  the gap (a watt reading is a level that holds until the next report), clipped to the run's
  window. The tracker credits each overlapping goal separately. Plan history uses those same
  credits for energy tasks. A same-deadline target edit keeps the delivered amount while opening
  a new history entry. A new deadline starts from zero. A run is kept until its deadline has passed and its task is gone,
  so a task missing from one roster read keeps its count instead of restarting at 0. Two things are not readings of the level and book nothing, because
  counting energy a device never took makes the task stop asking for energy it still needs: a draw
  the observer does not report as a live measurement (`isLiveMeasuredDraw`, the same rule the
  create gate asks, so a device whose live reading goes away mid-run stops counting), and the
  downtime across a restart. Runs persist to the userdata store (`energyDeliveryStore.ts`) when a
  run opens or closes, when delivery evidence needs a checkpoint, and every five minutes. The count is read from the store before
  the first tick after a restart, and nothing is written until that read succeeds. While the store
  cannot be read, the count covers only what this process has seen (so the task asks for more, not
  less), and the stored count is added to it once a read succeeds.
- **Rate** is exact: `resolveProfileEnergy` returns 1 kWh per kWh with source `exact` before any
  learned profile is consulted. There is no variance buffer, no deviation baseline, and no
  "energy per unit" row in the UI.
- **Steps**: every non-EV, non-stepped device PELS can only switch gets the same single synthetic
  rung as a thermostat without stepped controls (live draw when drawing, else expected power), in
  both `objectiveSteps.ts` and its mirror `planningSpeed.ts`. That is the energy task's relay, and
  equally an on/off device with a settable target that a heating Flow card gave a task, which
  before this stayed at `missing_capacity` for want of a rung.
- **Known limit**: a device that switches itself off when done (a water heater's own thermostat once
  the tank is hot) stops taking energy, so the task can end `cannot_meet` / `missed` with a full
  tank. A relay has no setpoint, so the idle classifier gives no stall evidence to satisfy the task
  to satisfy an energy obligation. The generic non-delivery hold releases future reservations
  after 15 minutes of claimed, settled, permitted delivery without measured draw, and lower tasks
  reserve nothing for the device while it holds. Resumed draw clears the hold. The remaining requested energy stays unmet, with device-side attribution.

Values travel in the task's own unit, one per reading, so no layer below the settings entry keeps
a column per kind. The diagnostic's progress is `currentValue` (for an energy task, the kWh
delivered); the active plan stores `targetValue` (a plan stored before it carried
`targetTemperatureC` / `targetPercent`, read into `targetValue` once on load); the in-flight
history record holds `targetValue` / `startProgressValue` / `finalProgressValue` and unit-agnostic
samples, and finalizes straight into the compact row, whose kind comes from the device at the API
boundary as for every other kind. The resolved active plan carries `deliveredKWh` on its `energy`
arm (`ResolvedDeferredObjectiveActivePlanV1`). The kWh target is appended to the objective signature
only for energy tasks, so temperature and EV signatures are unchanged.

#### Future input modes (not the v1 path)

A more general objective model could accept any of these inputs and route through the same
planner. These remain forward-design and are not exercised today:

```ts
// Direct remaining energy:
energyNeededKwh = Math.max(0, remainingEnergyKwh);

// Current and target energy:
energyNeededKwh = Math.max(0, targetEnergyKwh - currentEnergyKwh);

// Percent and capacity:
remainingPercent = Math.max(0, targetPercent - progressPercent);
energyNeededKwh = remainingPercent / 100 * capacityKwh;

// Temperature and thermal profile (baseline-anchored — see §"Thermal Energy Semantics" future
// section):
currentEnergyKwh = energyBetween(baselineTemperatureC, measuredTemperatureC);
targetEnergyKwh = energyBetween(baselineTemperatureC, targetTemperatureC);
energyNeededKwh = Math.max(0, targetEnergyKwh - currentEnergyKwh);
```

## Conservative Net Rate

Deadline feasibility is based on conservative net useful-energy gain, not raw electrical
input.

For water heaters, useful stored energy can fall while the element is on because of heat loss or
hot-water use. For EVs, charging may taper near high SoC; AC home charging is often
charger-limited and close to flat for much of the session, but a flat rate to 100% can still be
optimistic.

Shipped v1 uses one rate source plus EV bootstrap fallback (an `energy` objective short-circuits
both with the exact rate, see "Energy objectives"):

1. Learned `kWhPerUnit` profile (`lib/objectives/profiles.ts`), taken from the most specific
   rung of the profile ladder that has a rate (see "EV rate per car" below), or
2. For EV without a learned profile: `BOOTSTRAP_EV_SOC_KWH_PER_PERCENT = 1.0`
   (`lib/objectives/deferredObjectives/objectiveProfileBootstrap.ts`). The recorder emits a
   `rate_refined` revision when learning takes over.
3. Otherwise → `objective_missing_capacity` (thermal) or `objective_missing_charge_rate` (no
   step profile) status `unknown`; no optimistic planning.

A temperature task at `objective_missing_capacity` is not left idle. Its evaluation carries
`planning: { kind: 'learning' }`, and admission runs the device toward the task's target like an
interval booked at 0 kWh: the task's setpoint is the floor, and it claims no budget exemption,
boost or startup reservation, so it runs only on free capacity. Holding the device at its mode
target would keep a room whose every mode sits below its temperature from ever heating, and so
from ever producing the samples its rate is learned from. Once a rate is learned, the next cycle
allocates the task as usual. A task that already holds a commitment never starts a learning run:
if its rate samples age out mid-task, a learning run would heat through an interval the task
released.

For stepped loads, per-step useful kW comes from `resolveStepDeliveryUsefulKw`
(`lib/objectives/deferredObjectives/objectiveStepPower.ts`), which prefers measured calibration
(`lib/device/devicePowerCalibration.ts`) over nameplate planning power. That governs how the
horizon planner sizes bucket allocation, not the `energyNeededKwh` computation itself. A step's
`admissionPowerKw`, which fits it into capacity room and sizes the reservation a booking holds
against lower-priority tasks, is the nameplate: the same price the planner's restore admission
puts on the rung.

#### EV rate per car

An EV's kWh per percent belongs to the car's battery, not the charger, so a two-car home or a
guest car must not blend into one charger rate. The producer resolves whose battery a level is
(`level.carId` on the state of charge, `lib/device/transport/stateOfCharge.ts`): the associated
car's id for a level PELS read off that car (`notes/ev-car-link/README.md` § "Adoption"), `null`
for a level that arrived on the charger device. Objectives read that field and never the
reading's provenance.

Learning routes a sample by it (`updateObjectiveProfilesFromSnapshot`): a car-sourced level
feeds `carObjectiveProfiles[carId][chargerId]`, anything else feeds `objectiveProfiles[deviceId]`.
A car-sourced sample never feeds the charger's own profile. The lookup
(`lib/objectives/profileLadder.ts`, `selectLearnedRate`) walks, most specific first:

1. this car on this charger;
2. this car on any charger, pooled at read time from its per-charger observation buffers, so a
   car moving between chargers needs no second learner with its own window state;
3. this charger with no car known (Flow-reported or capability levels, and every profile learned
   before per-car learning existed: the existing per-device profiles are this rung unchanged);
4. the EV bootstrap rate.

A rung with no rate in the task's direction falls through. A car rung whose rate rests on fewer
than `MIN_CAR_RATE_SAMPLES_OVER_CHARGER` (3) windows yields to the charger's learned rate, and is
used ahead of the bootstrap only when nothing below it has learned. A change of rung reaches an
active task like any other rate change: `rate_refined` from bootstrap, otherwise the
`measured_deviation` or schedule paths. The objective signature is untouched. The rung that
sized an EV battery task rides on the energy resolution as `evRateRung` (`car_on_charger`,
`car_any_charger`, `charger` or `bootstrap`; `null` for other kinds) and is logged beside
`kWhPerPercent` in the smart-task debug payload. Nothing decides on it.

The per-car store is bounded (`lib/objectives/carProfiles.ts`): at most 8 cars and 4 chargers
per car, pruned after 180 days without a report, ranked by whether the pair reported this cycle
and then by recency. The per-device store keeps its own 64-device, 30-day bound, and a charger
that reports any level keeps its own profile as the fallback.

#### Future rate-source preference (not the v1 path)

The original design enumerated a five-tier preference order. None of tiers 1, 3, 4 ship today:

1. Fresh direct remaining-time estimate.
2. Learned net gain or session average, derated.
3. Configured planning power or native profile, derated.
4. Fresh current measured charging power, only if it is a reasonable forecast for the current
   device state.
5. Unknown.

Do not treat circuit maximum as sufficient for `on_track` unless a native adapter/profile can
prove it is a conservative planning estimate.

For stepped loads, the design intent is to evaluate each candidate step independently:

```ts
projectedCompletionAtMs =
  nowMs + (energyNeededKwh / conservativeStepNetGainKw) * 3_600_000;
```

## Status Semantics

The shipped status values on the diagnostic (`lib/objectives/deferredObjectives/diagnosticTypes.ts`,
resolved in `taskEvaluationCoordinator.ts`):

- `unknown` — required inputs are missing, invalid, or impossible to evaluate.
  Per-kind: EV SoC additionally treats stale or session-invalid progress as
  `unknown`; temperature credits aged-out readings as long as the device has
  ever produced a trusted observation (see
  `lib/objectives/deferredObjectives/diagnosticProgress.ts` and the freshness doctrine
  under §"Status and remaining scope").
- `on_track` — the plan fits entirely before the deadline minus a 1-hour reserve (the
  planner's safety buffer); every earlier hour has enough headroom to land the required
  energy.
- `at_risk` — the planner has dipped into the reserved final hour to land the required
  energy (every earlier hour is fully booked at planning power). `at_risk` means only that
  the objective might not be met; it never reflects *which* hours (cheap vs expensive) the
  load runs in — relative price shapes the fill order, not the status.
- `cannot_meet` — even using the reserve hour at the highest allowed hard-cap-safe
  behavior cannot plausibly meet the target before the deadline. (`hard-cap-safe` here
  means within the physical capacity hard cap.)
- `satisfied` — current progress has reached the target in its progress direction, or
  target-matched observer evidence says the device has settled at its own thermostat/cap. Live;
  if a later reading moves away from target without applicable stall evidence, the next cycle
  returns to one of the values above.

Public Flow/UI status reads the active-plan record. Replan revisions settle at the active-plan recorder's cadence,
and short mid-hour diagnostic flips stay internal unless they survive to a saved revision. The
shipped `deadlineMarginMs = 1 hour` is a flat reserve, not confidence-scaled. Deadlines closer
than the reserve window collapse to a fully-reserve horizon: any allocation reads as `at_risk`
(or `cannot_meet` if the energy still doesn't fit), never `on_track`.

An internal `'invalid'` value exists on `DeferredObjectiveHorizonStatus` and may be persisted on
the active-plan status when a saved plan revision is invalid. Public Flow maps it to
`unachievable`, while the live diagnostic bridge collapses it to `unknown` before it reaches
diagnostic status consumers.

Additional hysteresis and confidence-scaled margin are deferred — see
[`notes/status-hysteresis/README.md`](../status-hysteresis/README.md). Picked up only if real
telemetry shows user-observable status flapping after the settled active-plan gate.

## Deadline Enforcement

Deadlines are soft-only. Soft enforcement is shipped v1 and respects normal PELS policy
(effective soft limit, daily budget, priority, cooldowns, stepped progression, safety failsafes).
A soft objective can use existing boost behavior; it must not shed a higher-priority device solely
to meet the deadline. The "push past the daily budget to make the deadline" need is served by the
smart-task rescue permissions below (and exempt-from-budget), not by a separate hard mode.

### Smart-task rescue permissions

The shipped rescue permissions are objective-scoped. They are not general
device settings:

- `go over today's budget` lets the active task ignore daily-budget pacing
  only while the task's own rescue gate applies. It must not write or behave
  like a device-wide budget exemption, and the device's real usage still
  counts in daily usage and hard-cap protection.
- `limit lower-priority devices` uses the existing boost/escalation path to
  make room from lower-priority devices when the planned task is allowed to
  run. It does not guarantee the target can be reached and never raises the
  hard cap.
- `pause lower-priority devices` is the MILDER, boost-free sibling. While the
  reserved device is in a planned hour and has not started, the plan layer holds the
  power it needs to reach its LOWEST ACTIVE STEP back from lower-priority devices'
  admission, so cycling loads cannot nibble away the contiguous block it needs to
  start. It sheds nobody and issues no writes: a device that is already off simply is
  not resumed yet. The reserve is exactly step 1's power, dies the instant the device
  is confirmed at or above that step, and lapses after `HEADROOM_RESERVE_MAX_MS` if it
  can never be satisfied (`lib/plan/admission/headroomReserve.ts`). An independent
  permission — not gated on the other two. Full design of record, including why the
  feature exists and why the original proactive-shed implementation was wrong:
  `notes/deferred-load-objectives/preemptive-power-reservation.md`.

Changing a rescue permission changes the authority of the active objective.
Treat it like an objective input change for commitment/history purposes:
active commitments must be reset or versioned instead of silently reusing old
committed hours under new authority. The `flow_permission_changed` revision
reason is written when only a rescue permission changes, so history names that distinction.

The `at_risk` rescue timing option is not shipped behavior yet. If it is
implemented later, it must be sticky/debounced: engage once the plan is at risk
and exit only after a plan that is solidly not at risk holds, otherwise the
permission can remove its own trigger and flap as plans churn.

## Planning Horizon and Milestones

Every deferred objective creates a planning horizon:

```text
now -> deadline
```

Within that horizon, PELS allocates the required useful energy into native price intervals, filling
the cheapest periods first (a currency-relative price comparison; periods within ~5% tie and the
earlier one wins) while preserving deadline margin. Status resolves from the result using the reason codes
`planned_with_margin`, `planned_using_deadline_reserve`, `target_cannot_be_met`,
`no_bucket_capacity`, or `energy_already_met` (see §"Reason Codes"). Allocation runs at the hourly settle or an existing explicit-change/bootstrap path. Between
settles, the frozen read selects the current interval and emits its recommendation as
`expectedStepId` on each meter-driven cycle.

Priority-adjusted horizon allocation is shipped: governing higher-priority tasks reserve their
booked physical step and useful-energy intervals, while higher-ranked devices outside task control
reserve their maximum known step, before lower-priority tasks are planned. The broader
energy-based milestone framework remains tracked in
[`notes/planning-horizon-milestones/README.md`](../planning-horizon-milestones/README.md). The
existing price behavior covers the same intent ("let soft objectives wait through expensive hours"): the
cheapest-first allocation simply books no energy into the relatively expensive current hour, so the
device idles there, and the status stays `on_track` — running in a comparatively pricier hour was
never a risk. The deadline-reserve margin still guards the end of the horizon.

### Rate Bootstrap (EV SoC only)

EV SoC objectives need a kWh-per-percent value to convert "target 80%" into "X kWh required" before
the horizon planner can allocate buckets. The value is normally learned from observed charging
samples (`lib/objectives/profiles.ts`), but SoC reporting depends on a plugged-in charge session,
so a learned profile is often unavailable when the user first sets a deadline.

To unblock the first cycle, the diagnostic falls back to `BOOTSTRAP_EV_SOC_KWH_PER_PERCENT` (1.0,
from `lib/objectives/deferredObjectives/objectiveProfileBootstrap.ts`) when no learned `kwhPerUnit` exists.
This is intentionally conservative-high — over-booking is harmless because the device stops at
target SoC; under-booking risks missing the deadline. Each diagnostic carries `kwhPerUnitSource:
'learned' | 'bootstrap' | null`, and the active-plan recorder writes a `rate_refined` revision the
first time it observes the source flip from `bootstrap` to `learned` after the initial sample lands.

Temperature objectives do not get a bootstrap default. Thermal mass varies by orders of magnitude
across devices (a small radiator vs a 200 L water tank), so no single constant is safe. Temperature
profiles also start learning on day one for any device with `measure_power` (a step's configured
power is never credited), because `updateObjectiveProfilesFromSnapshot` runs
every power sample on the whole device snapshot — not gated on an objective being set.

## Deadline Plan Visibility

The user-facing deadline plan lives as an SPA route off the Settings UI `index.html`, rendered
by `packages/settings-ui/src/ui/views/DeadlinePlan.tsx` (a standalone HTML page existed briefly
during prototyping but was retired because the Homey mobile WebView does not inject the Homey
SDK on sub-pages — see the corresponding note in §"Plan history capture").

For EV chargers, the page should make the plan answer concrete questions from issue 147:

- how much energy remains to reach the target SoC
- how many charging hours are expected
- which hours are planned because they are cheap
- which hours are kept as backup because charging may be blocked
- what assumptions affect backup hours and confidence

The shipped page draws two ECharts charts (`packages/settings-ui/src/ui/views/DeadlinePlan.tsx`).
The schedule chart (`buildScheduleChartOption`) draws native price periods at their actual bounds:
scheduled intervals are filled, others dimmed, a dot marks changed bookings, and now/deadline
lines sit at their true positions. Separated quarters retain their gaps. The trajectory chart
(`buildTrajectoryChartOption`) shows measured progress, the planned staircase, scheduled-run
bands, a dashed target in the device's unit (°C, % or kWh), and the deadline line. This shows the
selected periods while preserving the
PELS difference: priority and background usage risk widen the plan or add backup hours, but
they do not make expensive hours look cheap.

The durable product home is per-device, because the deadline objective belongs to one charger
or storage device. Budget may later show aggregate impact, but it should not own the full
per-device objective plan.

## Logging and Diagnostics

Add a separate debug topic for deferred objectives before exposing a broad UI. The topic should
allow detailed objective logging without making normal runtime logs noisy.

Suggested topic:

```ts
deferred_objectives
```

Use structured logs with stable field names. Logs should make it possible to answer:

- What target is this device trying to reach?
- What horizon was evaluated?
- Which energy buckets were planned?
- Is the device on track, at risk, or impossible to finish?
- What step/mode is being requested now, and why?
- Did the device reach the target?
- Did stale/missing input prevent planning?

Log events:

**Shipped today** (emitted from `lib/objectives/deferredObjectives/diagnosticDebugPayload.ts`):

- `deferred_objective_horizon_planned` — fired when the bridge can build a horizon plan.
- `deferred_objective_unknown` — fired when required inputs are missing, stale, invalid, or
  price-gated.

**Planned, not yet emitted:**

- `deferred_objective_evaluated`
- `deferred_objective_step_requested`
- `deferred_objective_mode_requested`
- `deferred_objective_goal_met`
- `deferred_objective_deadline_missed`

Lifecycle events (target met, deadline missed) are surfaced through status transitions, the
`deadline_ended` flow trigger outcome, and the `deferred_objective_history_finalized` structured
debug event (`buildFinalizedAttributionEvent` in `planHistoryEntries.ts`), which carries the
outcome and its miss attribution.
Milestone-status logging is deferred — see
[`notes/planning-horizon-milestones/README.md`](../planning-horizon-milestones/README.md).

Useful fields:

- `deviceId`
- `deviceName`
- `objectiveKind`
- `activeMode`
- `status`
- `reasonCode`
- `targetTemperatureC`
- `targetPercent`
- `targetEnergyKwh`
- `currentEnergyKwh`
- `energyNeededKWh`
- `kWhPerPercent`
- `deadlineAtMs`
- `deadlineLocalTime` (display-only; formatted from `deadlineAtMs` + Homey timezone)
- `horizonStartMs`
- `horizonEndMs`
- `horizonBucketCount`
- `currentBucketStartMs`
- `currentBucketEndMs`
- `plannedEnergyByNowKwh`
- `actualEnergyByNowKwh`
- `plannedEnergyAtDeadlineKwh`
- `requiredAverageKw`
- `conservativeNetGainKw`
- `rateConfidence`
- `deadlineMarginMs`
- `projectedCompletionAtMs`
- `expectedStepId`
- `dailyBudgetExhaustedBucketCount` (retired: nothing writes it any more and it is read only
  from older history; budget attribution is `budgetRole` / `budgetContributedToShortfall`)

Log the full bucket plan only when the debug topic is enabled. Normal structured info logs should
be limited to lifecycle events such as target met, deadline missed, or a stable transition to
`at_risk`/`cannot_be_met`.

Goal achievement should be explicit and deduplicated. Once an objective crosses its target, emit a
single `deferred_objective_goal_met` event for that objective instance with the achieved state,
target, and deadline. If the deadline passes before the target is reached, emit
`deferred_objective_deadline_missed` with the final measured state and reason code.

## Planner Integration

Add an objective evaluator before restore/shed planning.

Inputs:

- device snapshots
- objective state
- current time
- the resolved whole-home reading for this cycle (present only on a measured cycle)
- capacity soft limit
- effective soft limit
- expected/planning power
- stepped profile
- native adapter state, if present
- EV session state, if relevant

Outputs:

```ts
evaluation: TaskEvaluation; // on DeferredObjectiveDiagnostic
```

Planner behavior:

- `none` or `likely_to_meet`: current behavior.
- `soft`: normal restore lane; optional ordering pressure only.

## Flow Triggers

### Shipped today

Four trigger cards registered in `flowCards/deadlineObjectiveCards.ts`:

- **`deadline_status_changed`** — fires when the active-plan recorder publishes a saved status
  transition between `waiting` / `on_track` / `at_risk` / `unachievable` / `device_idle` / `satisfied`. Replacing
  a settled task with a pending record emits saved status → `waiting`, and the first saved
  revision after a pending record emits `waiting` → saved status; a first discovered revision with
  no prior public status and same-status re-fires are suppressed. Tokens: `device_name`, `status`
  (stable lowercase id). A missed deadline is surfaced via `deadline_ended`.
- **`deadline_ended`** — fires once per run conclusion with `outcome` = `succeeded` /
  `device_idle` / `missed` / `abandoned` (stable lowercase id). Tokens: `device_name`, `outcome`, `shortfall`
  (number, 0 when succeeded; flow UI label "Gap to target"), `shortfall_known` (false when the
  device-side delta was not observable and `shortfall` fell back to 0). `replaced` and `unknown`
  outcomes are intentionally suppressed.
- **`deadline_plan_changed`** — fires when a replan changes total scheduled duration.
  Equal-duration moves and energy-only changes are quiet; a satisfied collapse stays suppressed.
  `planned_hours` is the union duration of positive-energy bookings in hours, including fractions
  (two full 15-minute intervals = `0.5`). Tokens: `device_name`, `remaining_kwh`, `planned_hours`, `projected_finish_local_time`.
  Trigger title is "Smart task schedule changed".
- **`smart_task_hours_remaining`** — "Smart task time is running low". Args `device`, `hours`;
  tokens `device_name`, `hours_remaining`.

Plus two condition cards:

- **`deadline_status_is`** — true if the active-plan record's saved public status matches the
  chosen dropdown value (`waiting` / `on_track` / `at_risk` / `unachievable` / `satisfied`).
  An enabled objective with no saved active-plan revision resolves as `waiting`; expired tasks
  have no matching status. The runlistener also accepts a legacy id set (`none`,
  `pending_prices`, `cannot_meet`, `cannot_finish`, `done`) for backwards compatibility with
  older user flows; only the canonical ids are exposed in today's dropdown JSON.
- **`has_active_deadline`** — true if the device has an enabled objective entry.

The `clear_deadline` action card's device autocomplete is filtered to devices with an active
task; if no enabled tasks exist, it falls back to the full device list so the card remains
usable.

### Trigger redesign (shipped 2026-05-15)

The proposed redesign shipped: the triggers carry no dropdown args, and their tokens are stable
ids plus numeric values. See
[`notes/smart-task-flow-cards/README.md`](../smart-task-flow-cards/README.md) for the token
contract, and `ev-ready-by/README.md` § "Observability: expanded trigger tokens" for the richer
token slice.

## Reason Codes

Use structured reason codes rather than prose as planner contract. The live source-of-truth is
the union in `lib/objectives/deferredObjectives/types.ts` plus the per-module narrow types in
`diagnosticTypes.ts`, `diagnosticProgress.ts`, `policyHorizon.ts`, and `horizonPlanner.ts`.

### Shipped today

Task evaluation (`diagnosticTypes.ts`, produced by `taskEvaluationCoordinator.ts` and
`diagnosticProgress.ts`):

- `objective_missing_device`
- `objective_device_in_sub_home`
- `objective_device_unmanaged`
- `objective_invalid_deadline`
- `objective_invalid_session`
- `objective_progress_stale`
- `objective_missing_temperature`
- `objective_missing_charge_rate`
- `objective_missing_capacity`
- `objective_waiting_for_car`
- `objective_not_accepting_energy`, `objective_device_limit`, `objective_device_schedule` —
  confirmed device-side delivery causes set by the live overlay (`deliveryEvidence.ts`)
- `objective_stalled_near_target`, `objective_stalled_device_capped` — live status resolved to
  `satisfied` because the device parked in a stall classification

`objective_device_in_sub_home` and `objective_device_unmanaged` are DURABLE EXCLUSIONS, resolved by the wiring layer through one
seam (`deviceExclusion.ts`, wired from `resolveSmartTaskDeviceExclusion`): the
device exists but is out of the main planning lane, either because it belongs to
a separately-metered home or because the owner turned "Managed by PELS" off.
Both PAUSE the task rather than ending it — the objective is untouched, it takes
no allocation share, and the first cycle after the exclusion lifts plans it
normally. Neither may be reported as `objective_missing_device`: that code means
PELS cannot find the device at all, and using it for a device the owner can see
in the UI sends them hunting for a fault that does not exist.

Policy horizon (`policyHorizon.ts`):

- `objective_price_feature_disabled`
- `objective_missing_price_horizon`

Horizon planner result (`horizonPlanner.ts`):

- `energy_already_met`
- `planned_with_margin`
- `planned_using_deadline_reserve`
- `target_cannot_be_met`
- `no_bucket_capacity`
- `deadline_passed`, `estimate_uncertain`, `feasible_above_floor`, `limited_by_daily_budget`,
  `limited_by_higher_priority_task`, `missing_active_step`
- `invalid_bucket_plan`, `invalid_deadline`, `invalid_energy`, `invalid_now`

(The full union is `DeferredObjectiveHorizonStatusDetail` in `types.ts`.)

Plus the `trajectory` field on the diagnostic: `{ kind: 'resolved'; status }` with a horizon
status (`on_track` / `at_risk` / `cannot_meet` / `satisfied` / `invalid`), or
`{ kind: 'unavailable'; reasonCode }` when no verdict can be computed. Read it through
`resolvedTrajectoryStatus`. Debug reporting uses `unknown` when no verdict is available.

### Reserved for pending slices

Design placeholders that are not yet emitted, and aren't shipped because today's narrower codes
cover their cases (or because the slice they belong to is deferred):

- `objective_unknown` — generic; today partially covered by `status: 'unknown'` + the more
  specific `objective_missing_*` reasons.
- `objective_missing_target`, `objective_missing_deadline` — design placeholders; today both
  cases collapse to `objective_invalid_deadline`.
- `objective_missing_thermal_profile` — design placeholder; today covered by
  `objective_missing_capacity` (the thermal profile is how kWh-per-degree is learned).
- `objective_mode_cannot_reach_target`, `objective_mode_override_disabled` — reserved for the
  mode-override slice.
- `objective_likely_to_meet`, `objective_at_risk`, `objective_cannot_be_met` — these belong on
  the status field, not the reason field; included here only for backwards reference to the
  original design.
- `objective_soft_deadline_restore` — reserved for a possible future restore-lane reason.
- `objective_target_met`, `objective_deadline_missed` — lifecycle codes; today covered by status
  transitions and the `deadline_ended` outcome rather than a reason code.

## Status and remaining scope

**Shipped (v1):** learned objective profiling, versioned EV-SoC + soft-temperature settings,
write-time `deadlineAtMs` resolution, price-feature-gated soft-temperature admission/target
overrides, the horizon scheduler (budget-friendly buckets with deadline margin), stepped
`expectedStepId` selection, EV admission (disconnect invalidation, `known`-level gating,
`satisfied`→pause in every unbooked hour through admission), deadline auto-disable on pass
(`statusTransitions.ts` + `deadlineLifecycleRuntime.ts`), and the Smart-tasks + per-device plan/history UI with public flow-card
creation/clearing. The freshness doctrine — credit a long-silent temperature (thermostats fall silent
at setpoint; nothing ages a device observation out) and plan EV SoC only from a `known` level
within a live session, with no age gate — lives in
`lib/observer/AGENTS.md` and `lib/objectives/deferredObjectives/diagnosticProgress.ts`.

**Deferred to dedicated notes:** confidence-adjusted status
margin and transition hysteresis ([`notes/status-hysteresis/README.md`](../status-hysteresis/README.md));
energy-milestone logging ([`notes/planning-horizon-milestones/README.md`](../planning-horizon-milestones/README.md)).

**Out of scope unless explicitly included:** automatic EV/car polling,
calendar/recurrence UI, automatic battery-capacity learning,
charge curves by SoC band, public generic-objective flow cards,
and multi-device global optimization across objectives.

## Test coverage

The original design-time test plan in this section was written against the pre-rename enum
(`likely_to_meet` / `cannot_be_met`) and has been removed — it no longer matched shipped naming
(`on_track` / `cannot_meet`) and didn't track actual coverage. The shipped suites under `test/`
cover this surface:

- **Feasibility & horizon**: `deferredObjectiveHorizon.test.ts`, `deferredObjectiveHoursRemainingCrossings.test.ts`,
  `dailyBudgetServiceDeadlineHorizon.test.ts`.
- **Admission**: `deferredObjectiveAdmission.test.ts`, `test/unit/deferredObjectiveAdmission.unit.test.ts`.
- **Diagnostics / lifecycle transitions**: `deferredObjectiveDiagnostics.test.ts`,
  `deferredObjectiveLifecycleTransitions.test.ts`, `deferredObjectiveObjectiveChange.test.ts`.
- **Active plan & history**: `deferredObjectiveActivePlan.test.ts`,
  `deferredObjectiveActivePlanSchedule.test.ts`, `deferredObjectivePlanHistory.test.ts`,
  `deferredPlanHistoryAttribution.test.ts`, `deferredObjectivePlanPreview.test.ts`.
- **Flow cards**: `deadlineObjectiveCards.test.ts`.

Hysteresis-related transition
tests (stable recovery, consecutive-evaluation gates) are deferred — see
[`notes/status-hysteresis/README.md`](../status-hysteresis/README.md).
