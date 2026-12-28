# Deferred Objectives

All three Smart-task kinds schedule native price intervals, with explicit start/end bounds. The lifecycle clock solves at most one task per 30-second tick. New tasks start in priority order; queued edits retain their position, and unsuccessful attempts retry behind other waiting tasks. The hourly `:58` settle opens a queue generation that drains past `:00`; bootstrap and explicit changes also queue a turn. Meter-driven decoration never allocates: it serves compatible saved plans. A new task leaves normal device control in place until its first plan; an invalidated saved plan relinquishes its reservation until replanned. Existing draw remains subject to live limits while the task grants no start, increase, target update or rescue permission. A higher committed revision invalidates lower plans until their turn, using stable revision identity rather than live shrinking draw windows; `frozenHorizonPlan.ts` serves the saved interval containing `nowMs` between settles. In metered homes, the next meter-driven decision follows a quarter boundary. Main price-only mode uses the same lifecycle clock to revisit revised or missing native import prices and decide the current booking with its own device constraints. Household and daily-budget room and rescue are absent in that mode. Admission can make per-cycle release decisions without rerunning allocation. Capacity-period settings are independent of scheduling resolution. The design record is `notes/deferred-load-objectives/README.md`; execution details are in `notes/deferred-load-objectives/execution-adaptation.md`.

## Booking is decided by price, not by forecast room

The allocator books an interval when it carries energy, when it is meaningfully cheaper than the dearest interval carrying energy, or when the task falls short (`resolveBookedBucketIds`). Room heating below 35 °C also books, at 0 kWh, every interval from its start to its deadline except where clearly cheaper energy is still ahead; `continuousHeating.ts` owns that rule for single and joint plans. A booked interval the forecast left no room for carries 0 kWh. The saved plan's legacy-named `hours` array holds explicit intervals; readers of scheduled operation use `hoursWithPlannedEnergy`, and only intervals with energy are commitment floors. Compare schedules by time coverage. On a source-grid change, distribute floors over overlapping spans by duration and retain elapsed history. Public `planned_hours` is the union duration of positive-energy bookings in hours, including fractions; equal-duration changes stay quiet. `currentHourClaim.ts` resolves `claimed` or `released` once; a 0 kWh booking is claimed but carries no escalation permission (boost, startup reservation), so it runs only on capacity that is actually free. The frozen read replays the settled bookings and `floorShortfallCause` rather than recomputing them from live drift.

Daily-budget learning remains hourly. `policyHorizon.ts` prorates each hour's background and managed allowance over native intervals; never apply a whole hourly allowance to every quarter. Higher-priority energy and power claims retain their actual overlap. Planning prices include the configured solar/export adjustment; preview cost estimates and metered money use import prices. Active plans use v2 and history v7; rows in any other version are not read.

## During an active smart task, the task decides whether the device runs

EV charging continuity is an opt-in scheduling preference, owned after ordinary
allocation by `evChargingSessionSmoothing.ts`. On a saved plan only energy it did
not hold yet may move; saved bookings keep theirs. It moves energy within one
original-plan money and planning-value allowance per avoided break. Protect the
current interval, in-progress runs, and the fixed departure tail. The future
long-trip run uses the same fixed-run boundary. Committed runs shrink from
their ends and keep their `keepCharging` intent independently of price facts.
Capacity protection, completion and short-task free-capacity claims retain
precedence. See the continuity section of the design record.

Bookings and their priority reservations use the ladder the charger offers
(`onBookingLadder`). The live ladder may be cut to what the car takes right now;
that cut governs control now and the choice to postpone work, never the size of a
future booking, which a saved plan would then keep as a floor.

A running task gives up a claimed interval by one rule, for every device and task
kind: the remaining need fits in later, meaningfully cheaper booked intervals at
the power the device has reached (`currentPeriodNeed.ts`). The answer is asked
once per quarter hour and stands until the next. Room heating that has started
uses the pause margin of `continuousHeating.ts` here, and only bookings with energy count. A stepped charger then drops to
its lowest step instead of stopping; other devices take their released state. The
same answer limits a kept interval: where later cheaper booked intervals exist but
do not hold the rest, a stepped device runs up to its booked step, and above it
only when the task would otherwise miss: its bookings (expensive periods at their
booking, cheaper periods at full reached power) and the last hour before ready-by
cannot cover the need; where none follows, it takes what it needs. A device with
several goals takes its neediest goal's answer. Do not add a device- or
kind-specific release or step condition beside it.

Mode preparation outside its claim and unfinished Smart tasks with a more demanding goal share `ordinary` admission. A user task requires a metered home, standing Power-limit control and a final `released` claim with reason `unbooked` and no departure hold. Thermostats compare against the active mode on the device grid, including the cooling direction. Charging requires a known level and a lower everyday stop. The standing hold owns the stop and resume margin. Both single and joint admission leave ordinary control free of task setpoints, commands and privileges. The battery-discharge pause still applies while a charger can run. The tasks below plan around that ordinary draw (`deviceClaims.ts`): the device's maximum step around the task's bookings until the last one, by the same rule admission uses (`leavesUnbookedPeriods`). A charger held at its everyday stop or a device kept to solar surplus reserves only its bookings. A shared device whose goals are all preparations also returns to the mode in a booking it gives up to cheaper periods; a user goal keeps holding its device there.

Otherwise a `released` interval stands the task's device down even when Power-limit control is on. With standing command authority, `admission.ts` holds that device off; a temperature-only device with no off command keeps its configured setback. With borrowed authority, it keeps its configured release posture. Both are deferred holds, not capacity pressure, and must not clamp unrelated stepped devices. `claimed` intervals continue through normal planning. Do not infer the release rule from task status text or stored start policy; use the resolved active claim and authority.

A device on a solar-surplus posture (`surplusOnly`, `surplusTracking`) is the exception in a `released` interval (owner ruling 2026-11-17, `followsSurplusWhileWaiting` in `admission.ts`): the task neither holds nor pauses it and it leaves the surplus precedence set, so its posture holds it off and runs it on measured export, never on grid import. What it draws counts toward the task like any other draw. A `claimed` interval is the task's as before, grid import included (owner ruling 2026-09-25).

A continuous priced window starting now can be allocated before prices reach the deadline. The remaining work determines the latest start on available power using the slowest useful step and the ordinary deadline reserve. Save this fallback with the revision so it survives a restart or the end of the priced window. It carries no commitment floor, priority reservation, or rescue permission. Newly published coverage queues a planning turn, and a transient shorter read keeps the compatible saved revision.

The task governs until its deadline, also once satisfied (owner ruling 2026-10-17). Satisfaction strips the rescue permissions; it does not hand the device back to normal running, and it has no lifecycle fallback of its own. Admission supplies the selected thermal intent to the thermostat owner. A standing target sets the minimum demand. A borrowed target bounds every setpoint sent using the claim. An accepted temperature hold suspends admission while evaluation keeps measuring progress.

## The step-ladder gap is the producer's answer

`steppedLadderMissing` is resolved by the producer. `resolveObjectiveSteps` reads that fact for frozen serving; diagnostics derive planning speed from those same resolved rungs. Do not re-derive the gap from profile presence or a missing power value.

## Smart-task requests are decided here

Request lanes translate user intent. Settings create refuses an open goal, settings edit requires an active goal, and widget create may replace one. When the editor echoes the revision from a preview, a changed goal closes the editor so it can refresh. The task store and writer own goal identity and revisions.

`objectiveWrite.ts` owns user-goal writes for settings, widgets, Flow cards and schedules. It resolves the stored task and permission changes before using the shared device and target check bound by `smartTaskWriteDevice.ts`. Scheduled tasks save their goal and selected grants in one write. A scheduled task holds exactly the grants its schedule sets; an unchecked grant is off. Other writes keep the task's standing grants and apply only the changes they name. A Flow permission revocation reduces authority on the saved goal even if live device data is unavailable. New grants require live eligibility. Price-only goals carry no household rescue grants.

`smartTaskRequests.ts` assembles previews and forwards commands with their intended create or replace policy. Rescue uses the fresh-create write so a newly opened task cannot be replaced. Missing recorders reject requests as retryable unavailable. Preview requires the initialized budget owner. Setup binds the owners and ports.

## Deadline expiry and offline history

`deadlineLifecycle.ts` decides whether an ending user goal can ask for fallback or should disarm. The runtime validates the captured revision against a fresh read before fallback. `objectiveWrite.ts` verifies the same revision again before persisting expiry. Manual control and standing device authority take precedence. Active plans retire according to their own deadlines, including when a history listener creates a replacement during the same tick.

The history recorder claims the offline scan at boot and owns its periodic and shutdown watermark. If the roster is temporarily unreadable, it retries the original offline window. A deadline from that window stays eligible for backfill until the resulting history is saved. The lifecycle clock handles it even when Main control mode is unavailable.

## Delivery and progress

The lifecycle clock advances one draw interval per device. The progress owner credits direct, covered draw to each eligible goal's own window. Metered history can also record a resolved draw from a cumulative meter. History receives those intervals and attributes import cost over the run it observed. Known zero draw preserves coverage. Anchors are in memory so a restart never books downtime.

Energy checkpoints carry goal identity and the last credited boundary. A target revision keeps its goal's delivery and active evidence. A recreated goal starts a new checkpoint. The old device/deadline row is imported only for one compatible goal window. Live non-delivery and reservation suppression follow the evidence tracker. History records the resulting evidence and restores its persisted checkpoint on boot.

## Completion

`taskCompletion.ts` owns the checks for satisfaction, regression and terminal outcomes. It answers two questions from the resolved completion, each by its own rule: whether the task counts as met (`isTaskMet`: status, history, Flow, the hold cause and the live rescue grants of `liveTaskPermissions`), and what work is left to plan, book and serve (`resolveTaskRemainingWork`). Ask the one the call site needs; do not derive one from the other. Whether the reachable target is reached is the progress resolver's answer (`remainingUnits`); for an EV percentage task that is the charge-target rule with the plug-session high (`resolveEvRemainingPercent`), so do not compare a level with the target elsewhere. Resolve live completion once before allocation. Thermal evidence can only satisfy a temperature goal. History records the resolved result, preserves trusted regressions across delayed persistence recovery and applies end-of-run tolerance only when deciding the terminal outcome.

## Planning inputs

`taskEvaluationSnapshot.ts` projects learned profile maps, resolved device capabilities, scheduled limits and hourly budget overlays before the allocator sees them. The lifecycle and live decoration update the household allocation roster. Previews read it and use their own quarter decisions. The preview adapter reads measured household draw for the current-limit note.

## Goal and device-plan ownership

The accepted user repository owns commands and revisions. `UserGoalAuthorityOwner`
answers which repository that is: the userdata store once the import of the old
settings source completes, and unavailable until then, retrying on the lifecycle
tick. It also holds the preparation producer, which exists only beside the
userdata store. The preparation producer
owns scheduled occurrence goals and their start conditions. Each goal has a
half-open window, independently assessed completion and a separate report. A mode
schedule consumes its occurrence and runs its configured action on its own clock.

The allocator chooses one set of timed actions per device. A physical action can
credit several eligible goals while consuming household room once. Goals sharing
compatible progress are fitted together. When they cannot all be met, a user goal
ranks first, then deadline and goal ID. Reserve avoidance, saved commitments and
price rank after goal feasibility. Every privileged action requires one unfinished
in-window goal that independently authorizes its complete grant and target. Live
admission checks the saved action's bound and current authority. An accepted
manual temperature hold governs control while goal assessment continues.

Only user goal reports feed Smart task history and Flow events. Preparation
readiness and preview use the occurrence goal and its own committed view.

## Testing and review

For a cross-cycle reproduction, drive the real bridge, recorder, allocator, and admission through the Homey SDK boundary: device temperature/SoC, prices, and clock. Do not mock fresh/frozen dispatch or the current-period check. `test/e2e/deferredObjectiveColdStartSdkE2E.test.ts` is the reference harness.
