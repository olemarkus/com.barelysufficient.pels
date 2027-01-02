# PELS owns a managed thermostat's setpoint

**Default ownership, 2026-08-26; explicit opt-in extended 2026-09-08.**
The per-device **When the temperature changes outside PELS** choice selects one
of four policies:

- **Return to mode target** (default): external setpoint changes are observations; PELS
  continues to apply the current mode target with its normal adjustments.
- **Keep the new temperature** (formerly "Disable temperature control"):
  `projectTemperatureDeniedDevice` strips the target axis. PELS makes no setpoint
  writes, while binary and stepped control remain available.
- **Save as current mode target**: an admitted external setpoint transition
  updates this device's target in the active mode of its owning home. The selected
  temperature is literal: saved mode targets remain writable, including when
  switching modes, but price/solar offsets are not applied. Saved adjustment
  preferences are preserved for switching back. **Power limiting by setpoint still
  applies** (since 2026-09-14; it used to be denied here too): the owner's limit
  is a limit under any policy that lets PELS write a setpoint, and the write
  fence admits it beside the saved target. **A change the owner makes while PELS
  is limiting the device's temperature is not saved** — it is a reaction to the
  limit, not a preference, so `ObservedTemperatureModeUpdates` skips it
  (`observed_temperature_mode_update_skipped_while_limited`) and the executor
  converges the device back onto its limit as ordinary drift. "Limited" here is
  the latest plan's `plannedState === 'shed'` with `shedAction === 'set_temperature'`
  — narrower than the Overview's Limited on purpose: a device PELS turned off or
  is holding has not had its setpoint touched, and a change there is a preference
  the executor would never write back over, so it is adopted as usual. The plan
  asked is the device's OWNING home's, routed through
  `HomeRuntimeRegistry.getOwningHomeRouteForDevice`, because main's plan filters
  meter-area members out.
  Temperature Smart tasks work under this policy, and the device can switch to it
  during an active task; only Keep the new temperature blocks them. Whenever the
  task, not the mode target, decides what the thermostat is held at, the write
  fence admits the task's setpoint and an outside change is not saved
  (`observed_temperature_mode_update_skipped_while_task_holds_target`); the
  executor converges the device back as ordinary drift. That is every decision
  admission hands the thermostat owner the task's temperature with: a claimed
  preparation target, and a task's floor on a planned or idle decision. A planned or idle decision
  retains that floor through satisfaction. In an unbooked interval under
  `ordinary` control the current mode governs and outside edits can be saved. A user goal and a mode preparation make that
  claim the same way, with no branch on origin
  (`lib/objectives/deferredObjectives/temperatureClaim.ts`), read back through
  `DeferredObjectiveDecorationController.readTaskTemperatureC`. The claim records
  the value the thermostat owner writes for it (`resolveGoalSetpointC`: rounded
  on the device's step toward more demand, or toward less under borrowed
  authority), so the fence admits exactly what is written; a release setback is
  admitted as a limit, as before. Price and solar offsets stay off. A decision
  without the task's temperature leaves the setpoint to the mode target, and the
  ordinary rules apply there: a preparation in a pause has no floor, so an
  outside change is saved, and a new task before its first plan (`waiting`, or
  no decision) leaves normal device control in place.
- **Keep until the next change**: the temperature policy owner holds the latest
  admitted outside setpoint in memory. The resolver uses it as the unadjusted
  target until a plan sees a governing mode or price-level change or an active
  Smart task. A Smart task waiting for its run window is already active. A
  timed override supersedes the hold. Changes reported during setpoint limiting
  or mode preparation do not start a hold. An existing hold takes priority
  over mode preparation until one of its usual release events. Restarting PELS
  clears the hold.
  Capacity control still resolves the same axes, including the configured
  setpoint limit. The live write fence admits the held value and an explicitly
  classified limit write, so a queued ordinary write cannot replace a newly
  observed choice.

**Observation → mode owner → next meter-driven plan.** `TemperatureAdjustmentObserver`
classifies command echoes in the device observation path, with no plan comparison.
`ObservedTemperatureModeUpdates` applies the selected policy to that event:
it persists a mode edit or keeps the setpoint in memory for the resolver.
The executor and drift detector never edit a mode. Under Save as current mode
target a live write fence (`ObservedTemperatureModeUpdates.allowsTarget`) accepts
the normalized saved target and the normalized configured limits — both the
heating and the cooling one, because the fence does not know which way the device
is moving demand — so a queued price or solar offset cannot overwrite a newly
chosen temperature after the policy changes, while limiting keeps working. The SDK settings notifications for these edits (immediate or delayed)
are consumed without a rebuild; the mode caches reload and the next reading
decides from the new target. Ordinary UI/Flow mode edits keep their existing
settings-triggered rebuild behavior.

A new `temperature_control_modes` entry overrides the legacy disable boolean for
that device. Without an entry, the old toggle retains its meaning. The shared key
owner is `packages/shared-domain/src/settings/temperatureControl.ts`.

A changed, already-observed, finite setpoint can be adopted from realtime or
from an accepted, source-dated device read. Initial snapshots and regained
temperature facets establish the baseline. A refresh compares against the live
snapshot at commit so the same value arriving later on realtime is quiet.

PELS records normalized commands before sending them, including attempts with
an uncertain outcome. An exact Homey transaction echo identifies the write.
Drivers can also publish independently with their own transaction, so an
unanswered command can match a device report within the control confirmation
window. A matching report or exact transaction echo closes that command's
fallback. Homey echoes the value it was sent before the device answers, so the
echo of the latest command leaves one answer open: the value the device rounded
it to. An unrelated report closes the fallbacks it could have answered.
A different value can count as an answer only when an off-grid command could
round to that value on the device's declared grid. Display precision is a hint when the capability has no
explicit step. An untagged report outside the window has no command attribution.
A driver that repeats a rounded value after an intervening acknowledged
different value produces a new change without attribution to the earlier write.
Other apps and Flows can make external adjustments too.

Ownership/catalog unavailability skips the edit rather than writing another
home's mode or replacing a partial catalog. Each synchronous edit resolves its
home and mode before persistence; there is no delayed edit queue that could
silently retarget it after a mode switch.

The settings UI reads the observer snapshot, where the device is still
`deviceType: 'temperature'`. That is deliberate and is not the same question:
`supportsTemperatureDevice` asks whether the device HAS a setpoint (which is what
renders the choice, and the saved targets under it), while
`supportsTemperatureControlDevice` asks whether PELS may write it.

("Leave off until turned on again" honours an external OFF, but that is the
binary axis and a separate per-device opt-in. It says nothing about setpoints.)

## Why

There remains one baseline: the saved mode target. Updating that baseline must
not bypass a capacity decision or introduce another target for the planner to
arbitrate against. Normal mode ownership needs no special revert path: an
observed change is an ordinary input to the next rebuild, and the executor
applies the desired target whenever observed and desired disagree. Correction is
a normal convergence.

## What PELS owns it *at*

The per-mode target — one per (home, mode, device). **"This device has no target
for this mode" is not a state the planner can be in.**
The fill pass (`ModeDeviceTargetFill`, `lib/home/modeDeviceTargetFill.ts`) runs
before planning on snapshot refreshes, Main mode switches and Main target
edits. It seeds each planned device's missing target from the latest accepted
setpoint. A mode change needs no Homey inventory read. Candidacy is the
PLANNED set: the plan device's own `control.managed`, the same answer the
planner filters on (`listModeTargetFillDevices` in `setup/appDeviceSupport.ts`).
A device with no `managed_devices` entry is not managed, so it gets no entry
until the owner opts it in. Capacity control being off is about shedding and
does not hand the setpoint back. A device whose home is not known yet — no
settled membership — is skipped and filled on a later refresh.

Writing it down is what makes ownership durable rather than nominal: a setpoint
re-derived from the device on every boot is followed, not owned.

## There is nothing else to remember

**The value PELS restores a device to is the target for the current mode.** It
is not a memory of what the device was set to before PELS lowered it, and PELS
keeps no such memory — no pre-shed value, no "what did I lower this from", no
per-device restore record of any kind.

This is the rule to check a design against, because the alternative is easy to
reinvent. It has been built once already: a persisted pre-shed anchor
(`lib/plan/preShedAnchor.ts` + a settings-backed adapter, 2026-08-25, removed
2026-08-27) recorded the setpoint each shed lowered a device FROM, so a release
had something to aim for. It existed only because a device could reach a plan
build with no target for its mode — and that is no longer a state, so the record
had nothing left to say. Restoring is reading the mode, not consulting a note.

The pull to rebuild it comes from asking "what if the mode's target is missing
or wrong?". Answer that where the target is produced — the mode catalog and the
pass that keeps it complete — never by adding a second place that also knows
what a device should be set to. Two sources of a device's intended setpoint is
the problem, not the safety net.

**A temperature override is not a second target.** It is an input to the
same resolver, standing where the mode target stands until its stored end time
(`lib/overrides/deviceOverrides.ts`, one `device_override.<deviceId>` key per
device, written by the settings UI or started by a Flow's temporary-temperature
card): no price shift, no surplus lift, the shed limit unchanged, and no change
when the home switches mode. It outranks a Smart task: the task's decoration
decides nothing for the device while it is in force, so no deadline floor or
deferred hold reaches it, and a deadline reached meanwhile disarms the task
without the fallback write. It records no restore value either: when it ends,
the next build reads the mode target. The "Save as current mode target" fence
admits it beside the saved target. Under that policy a change made on the device while
the override is in force is not saved to the mode
(`observed_temperature_mode_update_skipped_while_overridden`): the device
converges back onto the override, as it does onto a limit. The stored value is brought into
the device's range and onto its step in the resolver, whoever wrote it. While
the device is set to "Keep the new temperature" an override is not in force.
A write to the key rebuilds the plan only when it changes the temperature in
force (`DeviceOverridePlanInputs`): a Flow that repeats its target only moves the
end time, and every build reads afresh whether the override is in force.

## Consequences to keep true

- **Seed candidacy is the planned set (`control.managed`), not the power-limited
  set.** Narrowing it to `controllable === true` — the merged flag now spelled
  `control.commandAuthority` on a plan device — excluded price-only thermostats,
  which silently disabled price optimization for them (a price delta modulates a
  configured mode target and nothing else). Widening it past `control.managed`
  seeded first-boot setpoints for thermostats PELS does not plan.
- **A temperature device with no power reading is planned for its setpoints and
  nothing else** (owner ruling 2026-09-23). It enters the plan without a power
  axis (`MeteredPlanInputKind` absent, `lib/plan/planMeteredDevice.ts`): mode
  targets, the price shift and the rest of the setpoint logic apply to it, while
  power limiting, resuming, swaps, reserves, surplus absorption, usage sums and
  budget-pressure denial reach only devices with a real per-device reading.
  Nameplate/load estimates may size an action for a metered device; they never
  give a device a power axis. Do not "fix" the missing axis with a `0` draw —
  that is the placeholder this split exists to remove.
- **A reviewer report shaped "the owner changed the setpoint mid-shed, so PELS
  later restores a stale value" depends on the selected policy.** Under the
  default it is drift. Under Save as current mode target, an admitted external
  adjustment must update the saved mode target before the next plan. The next plan
  may limit power using another control axis, but never changes the temperature
  for limiting.
- **Restoring one device is one admission across its control axes.** A thermostat
  switched back to Return to mode target while off may need both turn-on and a raised
  setpoint. When the restore pass has already admitted that device, the subsequent
  setpoint hold pass preserves its target and the already-debited power allowance.
  Re-admitting it there can block the device on its own restore throttle forever.
  Other devices still pass through the ordinary timing and power gates. The
  SDK-boundary regression is in `test/e2e/heatpumpShedControl.e2e.test.ts`.
- **A setpoint policy has a DIRECTION, and it is the device's, not the policy's.**
  "Raise = more load" holds for a water heater and a panel radiator and is exactly
  backwards for a reversible unit running in cooling. The transport reports the
  device's raw `thermostat_mode` from every conforming read (a read that does not
  conform is ignored whole, `lib/device/transport/deviceReadContract.ts`; a `null`
  mode is withheld until the device reports one). A live capability event for the mode updates it too
  (`lib/device/transport/thermostatModeRealtime.ts`) and is published as a control
  change, but it is not freshness evidence; the observer owns the vocabulary that turns it
  into a `ThermalDirection` (`resolveThermalDirection`,
  `lib/observer/thermalDirection.ts`, `'cooling'` only on positive evidence), the
  way it already resolves `currentOn` from the raw binary axis.
  **The planner is never told the direction.** It decides outcomes — keep a
  device, lift it for surplus, limit it — and reads the setpoint each outcome
  commands from `TemperatureSetpoints` (`packages/planner-types/src/temperatureSetpoints.ts`),
  resolved once per build before it by `lib/thermostat/temperatureSetpoints.ts`
  through the builder's `resolveSetpoints` seam (`resolveTemperatureSetpoints` in that module), right after the
  smart-task decoration stamps any deadline floor. The same resolver compares a task with the active mode before admission.
  It shares the demand direction with the editor through `packages/shared-domain/src/everydayTarget.ts`.
  In `lib/thermostat/setpointDemand.ts`,
  the mode target, the price shift (`lib/thermostat/priceShift.ts`), the
  deadline floor and the surplus lift are all applied in the device's direction
  there, and every question that needs the order — does the limit release
  demand, is the commanded setpoint below the intended one, is the room short
  of it — reaches the planner as a fact. The planner compares setpoints only for
  equality: a resume is a write away from the limit the device sits at, never
  "a raise" (`no-plan-to-thermostat` in `.dependency-cruiser.cjs` holds it).
  The raw mode is stripped at `toPlanDevice` and never reaches the planner.
  The configured `set_temperature` shed follows the same rule: the owner's entry carries a limit per direction (`ConfiguredShedBehavior`
  in `packages/shared-domain/src/settings/shedBehaviors.ts`, `coolingTemperature`
  beside `temperature`), and
  `resolveTemperaturePolicyShedBehavior` picks the one for the device's direction
  at the single seam that hands the planner a `ShedBehavior`
  (`AppHostApi.getShedBehavior`). Every setpoint entry carries both limits —
  `readShedBehaviors` fills `COOLING_SHED_DEFAULT_C` for one persisted before
  the second existed — so no seam asks whether a limit is configured.
  The executor never orders setpoints either: its restore guard asks only
  whether the observation is still on the side of the target the plan decided
  from (`ExecutableTargetIntent.restoreFromTarget`).
  **Other temperature readers still assume heating, and the list is not closed.**
  Smart-task progress, learned-energy bands, milestones, and terminal history now
  use the device's resolved direction. `computeTemperatureGap`
  (`lib/observer/idleDetector.ts`) still computes `target - current`, so a
  cooling unit above its setpoint — working hardest — reads as `near_target_idle`;
  and the temperature boost trigger (`lib/device/deviceActionProjection.ts`)
  fires when the room is BELOW `boostBelowC`, which for a cooling unit is when it
  is already satisfied. Treat these as known remaining cases, not the complete
  set: anything that compares a temperature against a target has a direction in
  it.
