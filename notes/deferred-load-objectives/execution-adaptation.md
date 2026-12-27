# Execution Adaptation: trajectory rebase + giving up a period the task does not need

WI-1 (trajectory rebase) and WI-3 (draw-down/reheat anchor) make the charts follow measured
progress. WI-2 is the rule by which a running task gives up a period it has booked. The active-plan
recorder writes once per hour at `:58`, driven by the lifecycle clock, so a per-cycle release never
reaches the saved plan. Builds on the active-plan replan policy in [`README.md`](./README.md)
§"Active plan persistence and replan policy".

## Current interval model

The hourly incidents and implementation snapshots below record why the release and trajectory
rules exist. Scheduling now follows native price intervals for EV SoC, temperature and energy
tasks. An interval carries explicit start/end bounds, planned energy and admission power;
an hourly source still produces hourly intervals. Existing internal names such as
`currentHourClaim` and `hours` now refer to the selected interval.

The lifecycle clock gives one queued task a fresh allocation turn per tick. The ordinary hourly
`:58` settle opens a queue generation that drains after `:00` if needed; bootstrap and explicit
changes also enqueue work. Meter cycles serve compatible commitments with `start <= now < end`;
a new task leaves normal control intact. While a saved plan awaits replacement, the live planner
leaves the device at its observed state unless a live limit or independent stop requires a cut.
The queued task supplies no reservation, permission, start, increase, or target update.
The queue preserves compatible revisions that already settled the current generation on restart.
The next normal meter-driven rebuild follows a quarter boundary without a separate control timer
or quarter-hour settle. Live releases still do not rewrite commitments. Duration-proportional
floors preserve coverage and energy if a source changes its period grid, and schedule equality
compares covered time.

Trajectory and run-band producers read `[coversFromMs ?? startsAtMs, endsAtMs)` rather than adding
an hour to every start. Active plans saved as v1 and history rows without a v7 envelope are not read.
The `planned_hours` Flow token measures positive-energy coverage duration in fractional hours;
equal-duration rescheduling and energy-only revisions do not fire **Smart task schedule changed**.
The **Capacity period** setting, hourly daily-budget learning and the existing safety gates remain
independent of the native price interval length.

## Cold-start scheduling and chart example

A stepped water heater has a `reach 65 °C by 06:00` objective:

- The tank started cold (19.8 °C) at the 20:00 local cold-start tick and the device ran
  its full element (~2.87 kW) through the two **`avoid`** (expensive, 86 øre) evening
  hours. Temperature went 19.8 → 53.4 °C across 20:00–22:00 local — **~76 % of the entire
  ~44 °C heating job was delivered in the two most expensive hours**, then the device
  coasted/idled through the cheap (73 øre) overnight hours.
- The displayed "Initial schedule" and "Revised trajectory" series sat at ~28 °C at 22:00
  while measured was ~53–62 °C. Confirmed cause: both series are built by
  `integratePlannedStaircase(plan, startProgress, …)` in
  `packages/shared-domain/src/deferredPlanHistoryChartData.ts`, anchored at
  `entry.startProgressC` (the temperature at *task creation*) plus cumulative booked
  energy. They are never rebased onto measured progress.
- Overnight, with measured at 62–64 °C and status `on_track`, the objective kept emitting
  `expectedStepId = low` and re-booking ~1 kWh every hour. The device did not
  overheat **only because its own thermostat cut out** (`near_target_idle`, 0 kW draw) —
  PELS leaned on the appliance to stop; its own plan never did.

## Why the device wasn't limited in the expensive hours

The cold-start tick computed `cannot_meet` (`energyNeeded` 19.39 kWh floor / 15.94 kWh
mean vs 13.76 kWh of bucket capacity across the 10 remaining hours). When `unplanned > 0`,
`allocateEnergyToBuckets` fills **every** bucket cheapest-first — including `avoid` ones —
because there is nothing to defer to. So booking (and running) the expensive evening hours
was the correct response *to those inputs*. The waste only appears in hindsight: the device
is fast enough that it reached target well before the deadline, so it did not actually need
the expensive hours.

The objective expressed "run this device" to the planner as a **floor only**
(`expectedStepId`, derived in `horizonPlanner.resolveCurrentBucketPlan` →
`stepSelection.selectMinimumStepForEnergy`, which returns `null` at ≤ ε energy). With no
price-aware **ceiling**, the device ran at its full element power whenever capacity headroom
existed, regardless of the hour's price tier. Combined with the cold-start `cannot_meet`, that
put the bulk of the energy in at peak price. Work item 2 now answers both halves: a dear period
the rest fits after is given up, and a dear period the task keeps runs up to its booked step.

## Governing invariant — no revision hysteresis

The commitment floor (`mergeHoursPreservingCommitment` = proportional floors followed by `Math.max`) and the `sameHourSchedule`
diff gate exist specifically to stop the active-plan record from churning revisions as
estimates drift (README §"Replan policy"). **Nothing in this note may reintroduce that churn.**
Both work items live entirely in the **advisory per-cycle layer** — control + render. Neither
writes a commitment revision, moves committed hours, or fires `deadline_plan_changed`. The
persisted commitment and its `history[]` stay exactly as stable as they are today.

Concretely: an earlier draft proposed releasing an `avoid` hour by rewriting its committed kWh
to 0 (a downward `measured_deviation` revision). **That is rejected** — it punches a hole in
the floor and is the direct path to revision hysteresis. The release is a **live control-layer
override only** (see work item 2). Two distinct flap concerns, handled separately:

- **Revision flap** (record churns, `deadline_plan_changed` fires, `history[]` fills) —
  *eliminated structurally* by keeping the recorder out of the loop; the commitment never
  changes.
- **Control flap** (device toggles on/off) — bounded by the existing shed/restore cooldowns
  (60–300 s) plus the quarter-hour answer in work item 2.

## Work item 1 — Rebase the revised trajectory onto measured progress — DONE

**Scope: display-only, post-finalization history-detail chart.** The live active-plan chart
(`packages/settings-ui/src/ui/deadlinePlan.ts`) is a *separate* builder and already
measured-anchored: its trajectory projects forward from the current observed progress,
while the hero's start-to-current arrow uses the recorder's first trustworthy run reading
(`activePlan.startProgressValue`). When no start reading exists, the hero shows current
progress without estimating a start value. The live control path is also measured-correct
(`resolveProfileEnergy` uses `remainingUnits = target − measured`). The "climbing from 20 °C"
defect was only in the post-finalization **"Progress history"** chart
(`packages/shared-domain/src/deferredPlanHistoryChartData.ts`).

**The defect.** `composeTrajectoryData` → `integratePlannedStaircase(plan, startProgress, …)`
built *both* planned series from `startProgress = entry.startProgressC` (task-start temp) plus
cumulative booked energy. For a mid-run replan that meant the "Revised trajectory" re-climbed
from the start temperature even though the device was already near target when the revision was
computed.

**The fix (shipped in this PR).**
- The **revised trajectory** (`finalPlan`) re-anchors at the measured progress at the
  revision's `revisedAtMs` and the staircase is drawn forward from there — hours that fully
  elapsed before the anchor are dropped (they're already in the observed line). Helper:
  `buildRevisedStaircase`. The anchor value comes from `observedValueAt`, which **interpolates**
  between the samples bracketing `revisedAtMs`: the recorder keeps only one progress sample per
  15-minute bucket (hourly before the 15-minute sampling change), so a revision rarely has a
  sample exactly at `revisedAtMs`, and interpolating
  recovers an accurate anchor instead of snapping to the stale prior-hour reading.
- **Coverage-aware straddling hour (the tricky part).** A hour can be either a full-hour
  commitment *floor* (whole-hour energy) or an already-*trimmed* current hour whose stored
  `plannedKWh` is only the post-`nowMs` remainder (`buildHoursFromHorizonPlan` trims the current
  bucket's start to `nowMs`). The chart cannot tell these apart from `{startsAtMs, plannedKWh}`
  alone, so we persist the disambiguator: a new optional `coversFromMs` on
  `DeferredObjectivePlanInterval` (contract), set by `buildHoursFromHorizonPlan` when the
  earliest folded bucket starts after the hour boundary. The chart prorates each straddling hour
  over its **covered span** `[coverStart, hourEnd]` (`coverStart = coversFromMs ?? startsAtMs`):
  a full-hour floor is prorated by the post-anchor fraction of the whole hour; a trimmed hour
  whose trim point is at/after the anchor is added **whole** (prorating it would double-trim); a
  trimmed hour carried forward with a trim point *before* the anchor (an earlier same-hour
  revision's floor) is prorated over its covered span, dropping the pre-anchor sliver.
  `mergeHoursPreservingCommitment` carries the winning entry's coverage so a full-hour floor that
  wins the `Math.max` clears a stale trimmed `coversFromMs`. `coversFromMs` survives into the
  history snapshot via the existing `{ ...hour }` copy. In the original hourly implementation,
  `sameHourSchedule` ignored this trim marker; the current interval model compares effective
  coverage and preserves the winning floor's bounds. Legacy bookings without the marker retain
  their full-hour coverage during migration.
- The **Initial schedule** (`originalPlan`) stays anchored at `startProgressValue` — the
  original-intent reference, unchanged.
- The recorded `startProgress` is seeded as the first interpolation bracket, so a replan in the
  task's first hour (whose seeded start sample the recorder may have overwritten) still
  interpolates from start. The revised staircase falls back to the fully start-anchored plan only
  when the revision is at/before the window start (no real replan) — so brand-new runs render
  exactly as before.
- Producer-side per `docs/architecture.md` § "Clean and trusted interfaces between layers": the re-anchoring + coverage
  resolution live in the producer layers; the settings-UI consumes flat points and never
  branches on the anchor or `coversFromMs`.

**Tests (added).** `deferredPlanHistoryChartData`: a late revision re-anchors the revised line
at the measured value (not `startProgressC`); the anchor is interpolated when no sample lands at
`revisedAtMs`; a straddling full-hour floor is prorated; a straddling *trimmed* hour
(`coversFromMs`) is added whole; a trimmed hour carried forward with `coversFromMs` *before* the
anchor is prorated over its covered span; the no-observed-sample and revision-at-start cases
stay start-anchored. (WI-3 below changes the no-`originalPlan` fallback to anchor at observed
reality instead of start-anchored.) `activePlanSchedule`:
`buildHoursFromHorizonPlan` records `coversFromMs` for a trimmed current hour, and the merge
clears it when a full-hour floor wins / keeps it for a fresh trimmed hour. The existing
identical-staircase / replan overlay cases still hold.

## Work item 2 — Does the task need this period, and how much of it? — DONE

At the start of every quarter hour a claimed period is tested with one question
(`CurrentPeriodNeedChecks`, `currentPeriodNeed.ts`):

> Does the energy still needed fit in the later, meaningfully cheaper booked periods, at the power
> this device has been seen to reach?

The answer has three outcomes (`decideCurrentPeriod`):

1. Yes: the task gives the period up.
2. No, but later meaningfully cheaper booked periods exist: the period is dear and the task keeps it.
   A stepped device runs up to the step booked here (`maximumStepId` and `maximumStepPowerW`). One
   exception (`raiseLimitToCoverNeed`): the device runs above the booked step only when the task
   would otherwise miss: its bookings (expensive periods at their booking, cheaper periods at full
   reached power) and the last hour before ready-by cannot cover the need. They count as the booked
   step here, the later dear booked periods at what the plan books there
   (`plannedUsefulEnergyKWh`), the later cheaper booked periods at full reached power, and the last
   hour before ready-by (the reserve) at full reached power, booked or not, because an unfinished
   task may use available power there. Then the limit rises to the lowest step at which they cover
   it, and is lifted when none does. A task that cannot finish therefore runs as it needs. Neither a
   later dear booking nor the reserve hour makes the period yield; only the cheaper periods can
   cover the rest. In the reserve hour itself nothing follows, so the exception counts no reserve.
3. No cheaper booked period follows (flat prices included): the period is the cheapest the task has
   left, and the device takes as much as it needs.

The rule is the same for every device and task kind, one goal or several, user task or mode
preparation, and for a fresh plan and a saved one. A period booked at 0 kWh has no step to keep to,
and an on/off device has no steps, so outcome 2 sets no limit for either. It replaced four separate mechanisms: per-hour target
milestones, a saved "cheaper hour ahead" mark, a cold-start check for temperature tasks, and a
charger-only step ceiling with conditions of its own. Those compared progress with bookings made
at an earlier, often lower, device power, so a charger whose learned maximum had risen kept charging
hard in dear periods although the rest fitted the cheap ones.

**What counts as room later:**

- Booked periods only (`selectBucketsInIntervals`). A period the plan did not book is not promised.
- Cheaper by more than `PRICE_BAND_MARGIN` (5%) on the raw price ratio, so it is unit-invariant. A
  free or negative current price never yields.
- Not the last hour before ready-by: that is the task's reserve.
- The highest step that fits the house forecast and higher-priority bookings in that period.
  For a charger whose ladder ends in a step it has not reached yet, only the steps up to
  `highestReachedPowerKw` count; that top step exists so PELS can try it, and work is never
  postponed on the strength of it.
- Not limited by the daily budget. The budget is a soft share: staying in a dear period does not add
  to it. A task that the budget then holds back in the cheap periods asks again every quarter hour,
  with fewer cheaper periods left each time, and still has the reserve hour.

**Several goals on one device.** Each goal that claims the period, with work left in its window,
is asked with its own need, deadline and booked actions. The device runs as high as its neediest
goal. It runs as needed when any goal does, keeps the highest step required by any goal,
or yields when all claiming goals can finish in cheaper bookings. A sponsored action, or one
PELS steers without standing authority, keeps to its booked step.

The joint calculation uses the served action spans and their targets. A bound action contributes
at most its booked energy over the overlap. In the deadline reserve, only saved actions can
contribute toward the calculation that raises the current step. This keeps the joint planner
from counting available-power recovery that its admission does not provide. A live release
leaves the booking in place and updates both the device decision and the affected goal views.

**When it is asked.** `CurrentPeriodNeedChecks` holds one answer per device for the quarter hour,
keyed on the task's signature (for several goals, on all of them). Every native price period starts on a quarter, so each period gets a
fresh answer. In between the answer stands: a tank that cools, or a battery level that is rounded,
cannot flip the device back and forth. The live lanes share the instance; a preview has its own.

**What giving a period up means:**

- A stepped charger with energy booked here drops to its lowest step (`maximumStepId`) instead of
  stopping, which avoids a charging break. It therefore still charges a little in a dear period.
- Every other device takes its normal released state.
- A joined "Avoid charging breaks" run is never interrupted. A charger without a lower step yields
  only when the periods after the run cover the need, so the run may end early and never gets a hole.

Planned long-trip charging, a plan's latest start without prices, and a task running on available
power are timed for other reasons and are left alone.

**A task that cannot finish** uses every booked period: if the whole horizon cannot hold the need, its
cheaper part cannot either, so the answer is never yes, and the exception lifts the limit. The cold
tank in the section above is the reverse case. Its plan says it cannot finish at the booked low step, but the need fits the cheap
hours at the element's real power, so the dear hours are given up.

### No commitment rewrite

The answer is a live override on the plan that admission consumes. The booking stays as a fallback;
if a shower raises the need past what the cheaper periods hold, the next quarter's answer is no and
the still-booked period runs. The recorder keeps observing the committed allocation, so no revision
is written in either direction, and later periods are never dropped ahead of time.

Committed energy is filled cheapest first (`orderCommitmentBucketsByPrice`), so a need that shrank or
a device that became faster empties the dearest bookings at the next `:58` settle. A joined run
fills as one unit, from its start, and shrinks from its end.

### Tests

- `test/unit/currentPeriodNeedChecks.test.ts`: the three outcomes and the exception.
- `test/integration/smartTaskCurrentPeriodNeed.test.ts`: stepped and on/off water heaters over a
  whole task, including a shower after a skipped period and cheap hours that turn out too small.
- `test/e2e/smartTaskPeriodStepLimitSdkE2E.test.ts`: a stepped heater kept to its booked step in
  two dear hours when the last hour can finish the task, raised only as far as its need asks when
  the task would otherwise miss, and a task and preparation sharing the heater on flat prices.
- `test/e2e/evChargerCheaperAheadCeilingSdkE2E.test.ts`: a stepped charger kept at its booked step
  in dear hours, and one whose reached maximum rises during the task.
- `test/e2e/deferredObjectiveColdStartSdkE2E.test.ts` and `deferredObjectiveColdStartDumpE2E.test.ts`:
  the cold tank, on fresh and saved plans.
- `test/e2e/deferredObjectivePriceDeferralE2E.test.ts`: the relative price comparison.

Simulate only the Homey boundary (readings, prices, clock). A charger's reported battery level must
follow the energy it delivers; otherwise PELS relearns the energy per percent and the need jumps.

## Explicit non-goal — near-target / "safely ahead" release

Do **not** add a release/limit triggered purely by being near target or ahead of plan.
A water heater at/near its setpoint draws ~0 W on its own (`near_target_idle`), and its
internal thermostat prevents overshoot, so leaving the objective nominally "on" (requesting
`low`) near target is free and safe. The only time limiting matters is when the device would
draw **real power** in an expensive hour — which work item 2 already covers. A satiation-based
release would add control churn for no benefit and is not pursued.

(Completion is resolved once, by `resolveTaskCompletion` in `taskCompletion.ts`: `target_reached`
on a strict `>= target` reading, or `accepted_near_target` when the observer's `near_target_idle`
stall evidence covers the task's target (`stallEvidenceCoversTarget`), so an ordinary-mode setback
cannot complete a higher target.)

## Live step-ladder gap — the frozen read bridges missing steps

The device owner resolves and publishes the chosen step ladder. A persisted Flow profile survives
restart before feedback arrives; unavailable SDK reads retain the last accepted device. Historically,
the 2026-08-01 prod incident
(water heater "Connected 300") showed what happens when the fresh-path requirement leaks onto the
committed path: after an 18:40 restart, `resolveObjectiveSteps` came up empty and the diagnostic
short-circuited to `unknown (objective_missing_charge_rate)` for 9.5 h — stripping the task's budget
exemption/boost/floor every cycle (the hero's safe pace collapsed 2.2 → 1.3 kW) while the committed
plan sat untouched in persisted settings. The learned rate never degraded; only the ladder did.

**How the gap is detected.** It is resolved once at the producer
(`resolveSteppedLadderMissing` in `lib/planInput/planInputDeviceHelpers.ts`, called from
`lib/planInput/resolvePlanInputDeviceFacts.ts`) and carried inward as a flat
`steppedLadderMissing` bit on the plan / objective device input. The producer is the only place that
sees both halves of the question — the configured control model, and the ladder the planner will
actually run — because `withSteppedDiscriminant` strips the whole stepped cluster from a non-stepped
result, so downstream "no profile" alone cannot say whether a ladder was *expected*. Two consumers
read the bit, `resolveObjectiveSteps` (→ `liveStepsUnavailable`) and `resolvePlanningSpeedKw` (the
hero's planning-speed copy). **They are mirrors and must move together**: a divergence means the
diagnostic and the hero disagree about the same device in the same cycle.

`test/integration/appInitToPlanDeviceSteppedLadderGap.test.ts` drives saved-profile restart inputs
through real owner parsing, configuration publication, observation projection, runtime composition,
and planner projection. It verifies that absent feedback keeps the ladder and planning speed.
Separate projection-contract fixtures deliberately bypass effective-step composition while retaining
complete owner configuration. The real producer derives the gap bit; tests never hand-stamp it.

The rule (same as the missing-price-horizon case): **re-plan only when due AND possible; a committed
task is never dropped to `unknown` for want of a live input the commitment already embodies.** With
steps missing and a commitment available, `buildDiagnosticWithPolicyHorizon` serves the frozen
committed plan — even on a `:58` settle cycle, where the replan is deferred rather than the
commitment dropped. The served cycle is marked `liveStepsUnavailable` in the diagnostic/structured
log, and `expectedStepId` degrades to `null` (the executor drives the device via its remaining
binary/temperature controls; note the executor's step-drift check passes trivially with no
expected steps, so an external step change is invisible for the gap's duration — degradation, not
a hole). Bootstrap — no commitment to serve — still resolves `unknown`. The frozen serve is
bounded by the commitment: once the last committed hour elapses with the ladder still missing,
the diagnostic legitimately reverts to `unknown`. Normal restart now retains the saved ladder.
Regression harness: `test/integration/deferredObjectiveProjectionGapCommitment.test.ts` drives the
real diagnostics, admission, and recorder across an incomplete projection, recorder restart, settles,
and rollover. The rate-lane analogue
(`profileEnergy.reasonCode` short-circuits one step earlier) is still open.

Recorder interaction: a frozen-served diagnostic can now coincide with a `:58` settle for the whole
gap (previously only transiently, on a price-horizon gap). The frozen plan declares itself via
`horizonPlan.frozenRead`, and the recorder never settles a replan revision from it — its
representative `statusDetail` and rebuilt hours would otherwise overwrite the
authoritative revision (regressed `floorShortfallCause`). Genuine drift is recorded at the next fresh settle. The harness's
recorder-loop case drives observed settle cycles through the gap and asserts the revision number
and hours are untouched.

## Work item 3 — Draw-down / reheat anchor (start-above-target objectives) — DONE

**Scope: display-only, both trajectory producers.** WI-1 re-anchored only the *revised* history
staircase (at `revisedAtMs`). WI-3 generalizes "anchor at observed reality" to the **primary**
staircase too — both the finished-run history chart
(`packages/shared-domain/src/deferredPlanHistoryChartData.ts`) and the live smart-tasks widget chart
(`lib/objectives/deferredObjectives/deferredActivePlanChartData.ts`).

**The defect.** `integratePlannedStaircase` models planned progress as monotonic from the *run
start*: `startProgress + Σ(plannedKWh)/rate`. That holds for "heat from below" but breaks for a
**satisfied-then-drifted** objective — a tank that starts at 65 °C (already ≥ a ≥40 °C target), is
drawn down to ~20 °C by exogenous use, then must be reheated to 40 by the deadline. The initial commitment can be
empty. After a draw, `prepareAllocation` fills the new need from the remaining intervals. Anchored at the 65 °C start, the booked reheat
climbs *past* target. Note the history recorder promotes the **richest** schedule into `originalPlan`
(`pickRicherSnapshot` in `planHistoryInProgressState.ts`), so a finalized drain-reheat entry's
`originalPlan` is the *reheat* (not the empty satisfied seed) — the start-anchored original then
reads flat at / re-climbs from the 65 °C start (cap-flattened). The widget's live chart anchored at
`startProgressC` and overshot directly.

**The fix.**
- `resolveStaircaseAnchor(snapshot, observed, startProgress, windowStartMs)` anchors a staircase at
  the **observed value where booked heating starts** (the first hour with `plannedKWh > 0`,
  `coversFromMs ?? startsAtMs`), interpolated from `progressSamples` (seeded with the recorded
  start). When that hour is still in the future (no reheat begun), `observedValueAt` returns the
  latest sample — the live "now" value — so an in-flight task still reads. Falls back to
  `{ startProgress, windowStartMs }` when there is no booked hour / no covering observation.
- History `composeTrajectoryData`: when the run **started at/above target** (`startProgress ≥
  target` — the satisfied-then-drift signature), the start-anchored "Initial schedule" is
  meaningless, so it draws ONE primary line from the richest recorded plan
  (`resolveFallbackPrimaryStaircase`) anchored at the trough, no revised overlay. Heat-from-below
  runs (`startProgress < target`) keep the start-anchored original as the from-start intent
  reference; the empty-original fallback there stays for legacy entries with no recorded original.
- Active `resolveActivePlanChartData`: the planned staircase anchors via `resolveStaircaseAnchor`
  when the start reading is known (trough for drain-reheat, ≈ start for heat-from-below), or at the
  live "now" reading when no start was recorded (post-restart), capped at target.
- **Removed the interim omit-stopgap.** The "anchor ≥ target → omit the planned line" short-circuit
  added alongside the cap is gone: it hid the booked reheat on a *missed* drain run ("PELS intended
  to reheat but didn't" is exactly the story to show). With the trough-anchor the reheat anchor is
  below target, so the line is drawn and rises normally.
- **Non-descent invariant.** The per-rise cap uses `effectiveCap = max(target, anchor)` so it can
  never drag the line below its anchor. In every real reheat `anchor < target` ⇒ `effectiveCap =
  target`; the `max` only matters for the degenerate "already at/above target when heating would
  start" input the planner never emits (books only while measured < target), where the line reads
  flat at the anchor rather than descending.

Builds on / supersedes the cap + omit-stopgap introduced with the smart-tasks-widget chart work
(PR #1433); WI-3 lands on top of that branch.

**Tests.** `test/unit/deferredActivePlanChartData.test.ts` checks the anchor at the observed value where booked heating starts
(capped); a succeeded drain-reheat anchors at the ~20 °C trough, non-descending, ends at target;
live-"now" fallback before any booked hour. `deferredPlanHistoryChartData`: the no-original fallback
anchors at observed reality; a succeeded drain-reheat is trough-anchored + capped with the full
65→20→40 measured arc and no revised overlay; a missed drain-reheat still **draws** the reheat plan
while measured ends low.
