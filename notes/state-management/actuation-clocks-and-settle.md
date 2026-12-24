# Actuation clocks and settle

Design-of-record for the ownership split between **settle** (has my write landed?) and
**cooldown** (may I decide another change yet?). This note is the constraint the whole arc is
held against.

Read [`observer-transport-split.md`](./observer-transport-split.md) and
[`actuator-write-seam.md`](./actuator-write-seam.md) first — this note assumes the four-box
model and the `planned / commanded / observed / pending` vocabulary.

> Status: PR 1 (executor stops enforcing planner pacing) and PR 2 (executor stops round-tripping
> through the planner for its own command state) are shipped. The pending-restore reservation is
> removed (below). Restore admission now uses a home-wide 300–600 s cooldown;
> its sizing and scope are recorded under "Restore pacing policy" below.

---

## Two questions, two layers

| Question | Owner | Shape |
|---|---|---|
| **Settle** — has my write landed, and has the meter seen it? | `lib/executor` | Per device, **evidence-driven**: ends the moment a measurement taken after the write arrives. The window is a *ceiling* on the wait, not the wait. |
| **Cooldown** — may I decide another change yet? | `lib/plan` | Global admission, **policy**: flat window plus an instability backoff, gating `shouldPlanRestores`. |

They look redundant because they are stamped off the same clock and the constant used to say
*"Base cooldown after restore for power to stabilize"* (its comment now calls it home-wide pacing,
"not proof that a device started drawing"). They are not. One is a fact about a
write; the other is a decision about the next one.

This matches the rule already written in [`notes/AGENTS.md`](../AGENTS.md): *"planner decides
desired state, observer/device-manager supplies current state and transport, **executor issues
commands and handles pending/materialization**."*

## The crossing

Before this arc, each layer implemented the other's question.

- **The executor asked the planner about its own commands.** `executableSteppedLoadProjection.ts`
  called `lib/plan/planSteppedRestorePending.ts:resolveSteppedRestoreAttemptState` — twice, with
  identical arguments — to learn whether one of its own step commands was awaiting confirmation
  or in retry backoff. It discarded every planner number that came back (requested/baseline/delta
  kW, the countdowns) and read only `status`. It also called without a write clock, so the
  meter-settle branch could not fire; `awaiting_power_settle` was an unreachable variant in the
  executor-facing type. Closed in PR 2 by `lib/executor/steppedCommandAttempt.ts`.

  Note what this was **not**: `stepCommandStatus` arriving on `DevicePlanDevice` is producer-
  stamped by `lib/planInput/deviceControlProjection.ts` from the runtime command store — the clean/
  trusted pattern working as intended, not a layering breach. An earlier draft of this note
  called the planner's whole restore-attempt composition a crossing; that was too broad. The
  planner composing ITS reservation with command state it was handed is its own business.
- **Cooldown was stamped, and enforced, by the executor.** `recordRestoreActuation` writes
  `state.actuation.lastRestoreMs` / `lastDeviceRestoreMs` (PR 3) — and `shouldSkipShedding` ran a 5 s
  per-device throttle **inside the write path**, vetoing a shed the planner had already
  decided (PR 1).

The meter-settle question (`measurementTs` vs the write clock) is still in the planner, in the
power-settle branch of `planSteppedRestorePending.ts` (`resolveSteppedRestorePowerSettleRemainingSec`);
the binary-side `computePendingRestorePowerKw` was removed 2026-08-28 (below). That is a crossing
and it moves in PR 3. An earlier
draft of this note argued it rightly stayed because it sits next to the restore reservation it
qualifies; **OWNER RULING (2026-08-27) overrides that**: *"if they are related to settlement, then
planner has no business with them. if they are related to cooldowns, they belong in planner
only."* The reservation is the planner's; the evidence that the write has been measured is not.

That rule is also the sizing test for PR 3, and it makes it much smaller than a clock-by-clock
migration would suggest. Classified by the question each READ serves rather than by which field
it touches, nearly every planner read of `lastDeviceRestoreMs` / `lastDeviceShedMs` /
`lastInstabilityMs` is cooldown and is already in the right layer:
`planHeadroomState.ts` (per-device countdowns), `planDevices.ts:isRecentlyRestored` and
`shedding/overshoot.ts` (re-shed grace), `planShedRecovery.ts` (restored-since-shed ordering),
`planBuilderOvershoot.ts` (attribution, whose purpose is to block that device's restore), and
`restore/timing.ts` (the cooldown and its backoff ladder). Those stay. Only the settlement
cluster above moves.

That last one is the mirror of `inc_26449fb9`. The incident was *apply-without-decide*: the
executor acting on a decision it had not been handed. The throttle was
**decide-without-apply**: the executor silently dropping one it had. Both are the same
boundary, and `lib/executor/AGENTS.md` now names both directions.

## Why the throttle was deleted, not relocated (PR 1)

The 5 s guard had no job. `shouldSkipShedding` gates two axes, and each already has its own
idempotency and in-flight guards one level down — longer, and on better evidence:

- **Binary** — `shouldSkipBinaryControl` (`lib/executor/binaryControlPreflight.ts`):
  `already_matched` (observed state equals desired) and `already_pending` (a matching command in
  flight for the whole confirmation window — the device's learned on/off window, else 90 s,
  `CONTROL_COMMAND_CONFIRMATION_MS`, `lib/ports/controlCommandConfirmation.ts`). The pending entry is recorded by
  `dispatchBinaryControlDecision` *before* the write and survives a timeout, so this covers the
  flow-backed path too, where confirmation only ever arrives via telemetry.
- **Shed temperature** — `handleTargetCommandPreflight` (`lib/executor/targetExecutor.ts`):
  `already_matched` on the observed value, plus `getPendingTargetCommandDecision` retry
  suppression, which is unconditional precisely because bypassing it was half of
  `inc_26449fb9`.

The stepped axis never went through `shouldSkipShedding` at all — `applySteppedLoadCommand`
carries its own guards — so nothing there changes.

It also never protected the case it looks like it should: a write that *fails*. The clock it
read is stamped by `recordShedActuation`, which runs on confirmation, on a successful
shed-temperature write, or on a step-down — never on a failed dispatch. So a device whose
writes keep failing was already retried at rebuild cadence, throttle or no throttle.

A shed-temperature write that puts back a limit the device reported away from by itself (a
round of a control contest, `ControlContestRecording.commandSent`) stamps neither clock: it
records the write through `recordReleaseShedActuation` only. Restamping there let one
thermostat that returned to its own setpoint after every write hold every limited device in
the home on `Waiting after limiting a device` for as long as it kept doing so. Only the write
that first moves the device to its limit is a limiting action.

Nor is such a write sent at rebuild cadence. The unconfirmed-write ladders
(`commandRetrySchedule.ts`) start over whenever the device confirms a write, so a device, Flow,
app or schedule that takes each write and moves the setting back seconds later would draw one
every rebuild. Before re-sending a value the device reported away from, the target and step paths,
and the binary path for a turn-off, ask `ControlContestRecord.reassertHoldUntilMs` and wait 30 s,
2, 5 and then 15 minutes after each undo in a row (`CONTESTED_REASSERT_DELAYS_MS`). The wait starts
over when the plan asks for another value, or when the device keeps the value for the longest wait.
A comfort setpoint is the exception: a resend undone again within an hour keeps the delay its
earlier comfort targets reached, so a device that keeps moving its temperature back waits longer
even when the comfort target changes. The plan's decision stands throughout; only the re-send waits.

A turn-on has one back-off, and it is not this one. A confirmed start the device then reports
off again, with no PELS command in between, arms the planner's failed-start back-off
(`lib/plan/admission/binaryCommandReachability.ts`: 5, 10, then every 15 minutes; the count starts
over once the device keeps the start for 15 minutes), which keeps the device out of the plan's
restores until it ends. That covers a device that rejects the start and an outside off on a device
without "Leave off until turned on again" alike. Any other turn-on is paced by the restore cooldown.
The plan therefore asks for a turn-on only when it means to send one, and the binary path does not
check the contest hold for it. It still reports the send, so a device that keeps undoing turn-ons
is still counted as contested.

### A third outcome: the write nobody answered

"Failed" and "succeeded" are not the whole set. A write PELS abandons — the transport's own
timeout on the native channel, the trigger-acceptance timeout on the Flow one — is **unknown**:
the command may still be on its way. `binaryControlDispatch.ts` resolves that case exactly like
a slow success and lets the settle window decide, and `executeSteppedLoadCommand` does the same
for the stepped axis. The pending record is written with confirmation still `required`, so the
device is not settled and observed truth keeps coming only from telemetry.

The cooldown clocks are stamped as if the command landed, in **both** directions. Every clock
here is restrictive with respect to future actuation — `recordShedActuation` writes
`lastInstabilityMs`, which drives the exponential restore back-off, and `recordRestoreActuation`
writes `lastRestoreMs`, the restore cooldown itself — so assuming an unconfirmed write happened
delays the next resume whichever way it went, and a resume is the direction that adds load.

Skipping a stamp is the aggressive choice, not the cautious one. If an unacknowledged step-up
did land (the common case for a socket abandoned on a slow-but-alive hub) and nothing stamps the
clock, the next rebuild may resume another device with no cooldown at all, stacking load onto a
meter that has not yet seen the first increase. Both clocks are home-wide, so neither direction
is the safe one to skip on blast-radius grounds; the tie is broken by which way the error points.

What an unacknowledged write must not do is conclude something about the **device**. It opens no
starvation activation attempt — that is a claim the device began drawing, on evidence that never
arrived.

Abandoning the wait is not the same as closing the socket. The request stays open
purely so its answer can be recorded — a cloud device's owning app can take 22-60 s
to reply, and that reply is the only place its real error is ever visible
(`homey_request_late_response`). A late 2xx there is worth reading: it says the
write LANDED after PELS stopped waiting, which is the one fact an unknown outcome
cannot learn on its own.

For the same reason an unacknowledged write arms no target-power reachability probe: a probe
that settles unobserved records a failure and backs off 15-60 minutes, which would let an
abandoned socket conclude the charger cannot reach a rung it was never seen to refuse. The
pacing that used to be credited to the cooldown comes from the pending record's own retry ladder
(`STEPPED_LOAD_COMMAND_RETRY_DELAYS_MS`, 30 s → 2 m → 5 m → 15 m).

Meanwhile it could veto a real decision. `lastDeviceShedMs` is stamped by a stepped step-down
(`steppedLoadExecutorCommand.ts`) and by a shed-temperature write (`targetExecutor.ts`), not
only by a binary off. So a stepped device that stepped down, whose next plan escalated it to
fully off because the rung was not enough, had that off write dropped for up to 5 s — under
exactly the capacity pressure that produced the escalation. Pinned by *"sheds a device the
planner escalated to off seconds after its last shed write"* in
`test/integration/planExecutor.test.ts`.

No test ever covered the throttle. The one that claimed to
(`lifecycleEndReleaseNonEv.integration.test.ts`) documented in its own comments that
`lastDeviceShedMs` was never set on that path and that the real gate was the pending record;
its title and comments were corrected in the same PR.

## An acknowledged command

Some devices answer a stepped command twice: at once with an echo of the setting they
accepted, and later with the draw that proves it. A cloud car's charge limit is the case
that needed this (`lib/device/tesla/charging.ts`): the vendor app sets the limit as soon as
the car accepts the command, while actual current and power arrive only with its poll,
about every 15 minutes. Treating the echo as confirmation would let a limit settle a power
adjustment; ignoring it made the executor resend an accepted command at 90 s, 2, 5 and 15
minutes.

So acknowledged is its own in-flight status (`SteppedLoadCommandStatus` `acknowledged`),
not settlement. An integration publishes the echo as a generic observation
(`acknowledgedStep` on the snapshot, `steppedCommandAcknowledgement` in the settle sweep).
An echo of the commanded step dated at or after the issue acknowledges the command
(`noteSteppedLoadAcknowledgedStep`): it is not re-sent, and it waits up to
`ACKNOWLEDGED_COMMAND_SETTLE_MS` (20 minutes from issue) for the settled report, which
alone confirms it. A newer echo or settled report naming another step contradicts the
acknowledgement, and an expired window ends it; either way the command becomes `stale`
on the ordinary retry ladder, and the same echo cannot acknowledge it again. Without an
echo nothing changes: 90 s, then the ladder. A probe the charger acknowledged waits the
same window before it can be judged failed.

An acknowledged command is still in flight (`isSteppedLoadCommandInFlight`), so shedding
still counts an acknowledged lower step as pending, attribution and the restore-power evidence keep
waiting, and the step-up hold is not stamped. One thing differs: an acknowledged step-up
does not hold the restore queue (`restore/coordination.ts`). Its unarrived watts, plus the
restore buffer, are debited from every admission axis before the restore pass admits
anything (`resolveAcknowledgedStepUpReservationKw`), and it does not count as the cycle's
restore. The gap is measured against the device's own draw, which for a cloud car lags
the meter by up to one poll, so the reservation errs on the side of less room.

This is not the pending-restore reservation removed below. That one released on an
unattributable whole-home sample or a fixed timer, beside the restore cooldown. This one
exists only while the device's own command is in flight, shrinks with the device's own
draw, ends when that command settles, is contradicted or expires, and stands in for the
queue hold an unacknowledged step-up still takes. The restore cooldown paces as before.

## The pending-restore reservation, and why it was removed

Removed 2026-08-28, with nothing put in its place. `reserveHeadroomForPendingRestores`
(`lib/plan/restore/support.ts`) and `computePendingRestorePowerKw` (`restore/accounting.ts`) held
headroom back for a device that had been restored but had not yet drawn.

The stepped power-settle branch of `planSteppedRestorePending.ts` was not removed. A stepped
restore whose step command succeeded still reports `awaiting_power_settle` until a sample measured
after the restore arrives, and `planSteppedRestoreHold.ts` holds `deltaKw` plus the restore buffer
back from headroom as a `meter_settling` hold until then.

**The reason is not tuning.** It is that the release condition cannot be evidenced.

- **The whole-home meter is a sum, so it cannot attribute.** A heater switching off while a
  charger starts nets to roughly nothing on the main meter — indistinguishable from the charger
  never starting. No window length fixes that; the signal is absent, not attenuated. Any
  settle rule keyed on the whole-home reading is unsound *in principle*.
- **The stepped branch is inert anyway.** It releases on `measurementTs > lastRestoreMs` — the
  next sample. Samples arrive every 3–4 s; an EV charger takes 14–30 s just to apply the step. The
  reserve is gone before the device has begun.
- **The binary branch's confirm-on-draw was sound but was not the protection.**
  `actualKw >= expectedKw * PENDING_RESTORE_CONFIRMED_FRACTION` reads the DEVICE's own
  `measure_power`, which is attributable. But it only ever released *early*; what actually held
  the line was `PENDING_RESTORE_WINDOW_MS = 3 min`. Strip the confirm check and protection is
  unchanged. Strip the window and there is none. It was a timer with an early exit.

So the mechanism was a second pacing timer competing with the restore cooldown, sized against one
fixed window for a 20 s-to-never distribution. Two timers for one question is what produced the
both-ends-wrong behaviour the P1 recorded: under-hold at the tail, over-hold for a car that never
draws.

**What protects now:** the planner's restore cooldown. It is pacing policy: a timer, with
one evidence-based early exit (below) that only shortens the ordinary window.

### Restore pacing policy

The base is **300 seconds**, with instability doubling it once to **600 seconds**.
The recorded 62 EV turn-ons (2026-08-11–13) had p50 19.7 s, p90 129.7 s and max
250 s, with two never drawing. Five minutes covers the recorded tail plus 50 s;
it is a finite policy bound, not a guarantee for every future start. The ten-minute
ceiling preserves an instability response above the new base. Stable operation
returns to the base under the existing five-minute stability rule.

The ordinary five-minute wait may end early once every restore still inside its
window has visibly landed:

- **The device started drawing, or a running stepped load rose.** For a device
  resumed from idle: its live, direct power reading went from idle (below 50 W) to
  active in a reading measured and received after its restore evidence window
  began, and it is still active. For a stepped load that was already running when it stepped up:
  its live draw rose above its draw at the step-up, in a reading measured and
  received after the step-up, and it still draws that much. A setpoint raise on a
  running heating load keeps the timer: its rise cannot be told from fluctuation.
  For a confirmed binary ON, the evidence window begins at command dispatch:
  power can arrive before the ON confirmation. The cooldown still starts at
  confirmation. A newer step-up advances the evidence window, so a delayed ON
  confirmation cannot credit power that predates that increase.
- **It reached enough of its draw**: a stepped load resumed from idle must reach
  half the running step's planning power, judged against the run's highest
  level, re-dated only by a further rise of at least 50 W, so a climb moves the
  date and fluctuation does not. An on/off device resumed from idle needs only
  to have started drawing. The rest of its expected power stays set aside in
  restore admission, debited from every axis, until its five-minute window
  ends (`resolveOutstandingRestoreDraws`, `restore/timing.ts`); a timed start's
  raised pace carries the same amount. This is the device's own reading, and it
  exists only for a device that visibly started, so it is not the pending-restore
  reservation removed below: a device that never starts sets nothing aside and
  holds the timer, which still expires. Half the learned peak was the bar
  before 2026-12: a heater with its own low stage (1 kW learned, 0.2 kW
  running) could never clear it and held every other resume for the full
  window. A relay a smart task runs on available power is left to that lane,
  which keeps room for its whole draw already. For a running
  stepped step-up, the rise must cover half the way from its draw at the step-up
  to the new step's planning power, and at least 0.3 kW, well clear of a charging
  car's fluctuation. A car that does not take the new current never rises, and
  the timer expires normally. Both answers come from one short history of each
  device's draw levels in the observer: a new level only on a change of at least
  50 W, or on starting or stopping. So the draw at the step-up is known, and a
  level reached before it never counts.
- **The whole-home value was measured after it.** The tracker stamps a sample
  when PELS takes it, never when the meter measured it, and a Homey Energy poll
  returns the meter's last report, so even a value that just changed can predate
  the device's draw. What a value cannot predate is the value it replaced: the
  meter's report of it reached PELS after that one did. So the value the
  decision uses must have replaced one first taken after the level arrived
  (`resolveReadingMeasuredAfterMs`, `lib/power/heldReading.ts`), whatever the
  meter's or the poll's cadence: in practice the second value after the draw.
  This says nothing about which load moved: it supplies current headroom, not
  attribution. A reading of exactly 0 W starts a new hold on every sample, since
  it is never treated as a repeat (a feed that cannot show export sits at 0 W
  while the home exports), so there the bound is the sample before.
- **Nothing is unconfirmed, and nothing was unstable.** An in-flight or pending on/off command on any
  device keeps the timer, and so does a pending step command or target
  temperature on a restored device, or instability noted after a restore in the
  window. A step or target another device keeps retrying does not hold the
  others. Power from before dispatch does not count. A binary restore keeps its
  cooldown stamp at the observed time of its ON confirmation, while its separate
  evidence window admits power that arrived during the command.

The observer owns the run; the planner applies its existing restore clocks and each
device's expected draw. Without that evidence the timer expires normally. Device
observations never trigger a rebuild themselves.

The stamp deliberately remains **home-wide**, including active step increases,
setpoint restores and battery hand-backs. Making it per-device would permit
multiple independently timed increases against a household reading that has not
yet seen their loads. The stepped helper applies the same global gates as the
outer restore pass rather than overriding them for active devices. Previously
off devices are considered before active step increases when the gate opens;
an active device cannot bypass it and continually postpone waiting devices.
Within one eligible cycle the existing bounded, ledger-priced batch is retained.

Every recorded restore actuation, including a retried write, moves the shared
stamp. A retry may be the write that finally adds load, so excluding retries
would remove the protection at exactly that point. Per-device write retry
suppression remains executor-owned; the planner admits load increases only after
the shared gate. A device that never draws does not leave an evidence-based
reservation behind: the cooldown still expires. `restorePacingSdkE2E.test.ts`
pins the hold past 60 s and 250 s, and eventual admission after five minutes.

### The rule this leaves behind

**`lib/power` answers "how much room is there". It cannot answer "did my write land".** The first
is a capacity question about a sum; the second is attribution, and a sum cannot attribute. Anything
that needs to know whether a specific device responded must read that device — never the
whole-home meter. This note previously proposed a `lib/power`-owned reservation released on the
main meter's sample clock; that design was wrong on both counts and was never merged.

The shedding planner's pending-relief credit (`lib/plan/shedding/pendingRelief.ts`) follows this
rule. Its latched step target retains the decision-time expected draw: ordinary
loads use nameplate; an EV may use fewer phases than its preset. Delivery and deeper
reductions reuse that estimate, so an early step echo cannot change the physical
scale or bank the pending reduction twice. Whether a shed device has delivered the relief the planner counted on is read from that
device's own meter. The whole-home reading is asked only whether it has *shown* relief the devices
delivered. It is bookkeeping about the planner's own decisions, not settle: it applies no settle
tolerance or timing to a device reading and never tells the executor that a write landed. Its one
allowance is that an EV charger drawing slightly over its held rung's nameplate (under 5% of it, and
under half the gap to the rung above) has landed there, because a charger rung's nameplate is its
current at nominal mains voltage.

Temperature restrictions retain their historical action kind in the shed latch.
Their bounded credit under ordinary pacing is an opportunity for demand to
respond, not a promise of zero electrical draw. Grid pressure and draw above the
actual-cap projection permanently withdraw that credit and continue to direct
electrical controls. The withdrawn latch still owns its historical place in
aggregate-fall attribution while later credits need ordering; this cannot restore
its usable credit. A target echo confirms the setpoint command
(`echoSettlesWrite`) but does not change this policy. Urgent selection answers the physical deficit first; a larger
daily-pace deficit remains for the next meter-driven decision. The exhausted
period's directive retains its own sizing.

## The rule going forward

- The executor may skip a write only for facts about **the write itself** — the device is
  unreachable, the state already matches, one of my own commands is in flight. Never for how
  recently something else happened.
- Pacing lives in planner admission, where a blocked decision is visible as a plan reason
  rather than a dropped write.
- Direction (`shed` vs `restore`) is a planner conclusion. The executor's contribution to the
  clocks is one direction-free fact — *I wrote to device X at T* — which is why PR 3 can delete
  `recordRestoreOnTargetApply`, `isRestoring`, and the recorder-selection trio.

The instability backoff in `lib/plan/restore/timing.ts:resolveRestoreCooldown` stays, and is
not a settle mechanism: it is *"you keep getting this wrong, slow down."* Do not fold it into
the settle window.
