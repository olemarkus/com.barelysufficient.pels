# Native wiring — flow-conflict detection

Engineering note for the initiative that lets PELS default native device
control ON while refusing that default where a user's own Homey Flow already
writes the same capability PELS would take over.

## Background

"Native wiring" = PELS controlling a device directly through Homey
capabilities instead of round-tripping through user-authored Flow cards.

- **Zaptec EV**: legacy app versions use `charging_button` for start/stop,
  with PELS exposing synthetic `evcharger_charging` / `evcharger_charging_state`.
  Newer app versions expose those standard EV capabilities themselves. On that
  surface the app's `plugged_in` is a car connected while the charger has not
  started its session, and Zaptec resumes only a session that was paused: the
  adapter reads it as `plugged_in_waiting_for_charger`, which takes no start
  (`withZaptecSessionState`, `notes/ev-charger-state-copy.md`). PELS
  offers Automatic and its recommendation only when the device publishes a
  writable `target_power` with a usable runtime range, step and exclusion band;
  the Zaptec model or app version alone grants no support. Current-only devices
  keep their existing current/Flow setup without that option or recommendation.
  For devices with the watt interface, the driver owns
  phase selection and conversion to installation current; no PELS EV phase
  preset is needed for this native watt path. In Automatic, a usable published
  watt ladder takes precedence over saved EV presets, custom ladders and the
  older built-in current route. Unconfigured devices default to Automatic;
  existing models and current setups remain Manual until the owner switches.
  The review names inactive manual limits before the choice is saved. Manual
  settings are retained for switching back. Native watt steps do not use EV
  reachability probes or calibration of the old amp-labelled steps.
  The native step is read back from the charger's own `target_power`, not from
  installation current times a PELS phase preset. Because the app applies watt
  targets to the installation current, a charger sharing its installation with
  another Zaptec is read without `target_power` and `target_power_mode`, as
  built-in current control refuses that installation. The Zaptec session owns
  that decision on full refresh, retaining it on device updates. A charger
  already in `homey` mode keeps its existing watt control rather than being
  left at PELS's last target. PELS does not hand that shared installation back to
  `device`: it writes no mode other than `homey` (below).
- **Hoiax water heaters / generic `target_power` steppers**: native stepped
  control writes the step capability *directly*
  (`max_power_3000` / `max_power_2000` / `max_power`, plus `onoff` for the off
  step; or `target_power` for the generic case). This is still gated by an
  opt-in toggle (the misnamed `NATIVE_EV_WIRING_DEVICES` setting). These are
  the devices that motivate this initiative: we want native stepped control
  ON by default, but a user who already built a Flow writing `max_power_*`
  would then have two writers racing the same capability.

Generic target-power ladders use multiples of the advertised watt step from
zero, starting at the first multiple at or above `excludeMax` and ending at
the last multiple within `max`.

`target_power_mode` is Homey's: `homey` means the device carries out the watt
target Homey sets, and any other value means it controls its own power and
ignores that target. A saved target in another mode is dormant and cannot
confirm a PELS step; under `homey` the target the device holds is the step it
runs. PELS's own Manual and Automatic are a different question and never map
onto the mode.

For a device PELS steps through `target_power`, the plan claims the watt target
for Homey in every cycle PELS may command the device (Power-limit control, or a
smart task's authority) while the mode reads anything but `homey`, an unknown or
never-set value included (`lib/device/targetPowerControlClaims.ts`). The claim
is one write, `target_power_mode = homey`, dispatched before the device's other
commands, and the mode is then left there. PELS writes no other mode: it never
hands the target back to reset a device, on a restart, a ladder change or a
switch between Manual and Automatic. A step is the watt target alone. When an
Automatic watt ladder changes, the target the device holds was set under the
old one, where the same watts could come to another current, so it is no step
reading until the device reports a target again; PELS then writes its step in
the new ladder without stopping the device. A device
PELS only watches, a charger on an installation shared with another Zaptec, and
a Zaptec whose Manual model steps installation current are not claimed.

A device whose app rejects the claim, or whose mode does not read `homey` within
six minutes (which covers the periodic full device read),
is read without `target_power` and `target_power_mode` until the claim is
tried again, after 15, 30, then 60 minutes. Until then PELS plans it through
its switch alone, and its card reads `PELS can only turn it on and off: its app
does not accept level control`. A battery or solar inverter is claimed by its
own owner.

Zaptec 1.13.0 has two behaviours that matter here and are the app's to
fix; PELS does not work around them. When the mode becomes `homey`, the charger
applies the `target_power` it already holds, which the app keeps across a
return to its own control. And a watt target that comes to the current the app
last applied is not sent to the charger again, so a current changed outside
Homey stays until the target changes.
- **Easee EV charger current** (`no.easee`, charger driver): native stepped
  control writes the EV preset step's whole-amp current to the setable
  `target_charger_current` (0 A for the off step) and reads the step back from
  the same capability, replacing both halves of the bridge Flow. On Easee
  2.0.5 a write to the capability and the app's "Set dynamic charger current"
  card (`setDynamicChargerCurrent`) set the same dynamic charger current, and
  the app publishes the charger's value back on `target_charger_current`. Automatic derives whole-amp levels from the published
  current maximum, phase mode, detected grid and available charger/circuit limits;
  IT three-phase uses √3 × 230 W/A. Those levels follow fresh charger settings.
  Without enough integration data, the owner can use a Manual EV phase model.
  Manual preserves an existing EV preset and native-control choice. The transport
  keeps the same opt-in gate and flow-conflict
  auto-enable as Hoiax. The session-start reset to the charger maximum
  arrives as an observed step and is corrected by the ordinary stepped
  mismatch path, as it was with the Flow.

  **Connection state is resolved at the SDK seam.** When the driver declares
  `charger_status`, the Easee adapter uses that dated observation for the plug
  state, whether built-in control is on or off. `Completed` means the car is
  still connected but has stopped requesting charge; it resolves to
  `plugged_in_finished`, despite the Easee app publishing `plugged_out` for that
  mode. `Car connected` and `Awaiting Authentication` have no session running
  and resolve to `plugged_in_awaiting_start`. `Standby` is a disconnect. Realtime status reports use the same mapping, and
  the app's redundant plug-state publications do not overwrite it. A mode the
  adapter does not know (the app names it `UNKNOWN (n)`) is still a valid read,
  so the charger stays readable: a full read carries the app's own plug state,
  and the session keeps the last mode it knew for realtime updates. The
  finished state is the charge-completion evidence car-link diagnostics read;
  completion does not turn an observed off switch into an on switch.

  **The charging switch is translated at the SDK seam, and nowhere else.**
  Everything above `lib/device` treats `evcharger_charging` as this charger's
  switch, like any EV charger's. The Easee app turns `false` into
  `stop_charging`, which ends the session: an RFID-authorised charger then
  needs its card again (community thread 147496, post 159), and every
  restart opens a new session at the 32 A maximum. So
  `resolveEaseeSwitchWrite` (`lib/device/easee/switch.ts`, called
  from `transport/deviceWrites.ts`) writes `false` as 0 A, which Easee
  answers with `Paused` (`plugged_in_paused`), the session still open.
  `true` writes 6 A, the smallest current it charges at, except on a session
  that waits for a start (`plugged_in_awaiting_start`: Easee's `Car connected`
  or `Awaiting Authentication`, stopped in the Easee app), which still goes to
  the switch and starts a new one: the plan decided the charger should run, and
  no current can restart a session that is gone. A session the car has completed
  (`Completed`, `plugged_in_finished`) is still open, and a start would open a
  new one at 32 A for a full car, so it gets the current like any open session.
  The session state says which of the two applies (`resolveEvChargeAction`).
  Every other session gets current, never a start, even while the charger
  holds off: Easee waits about 5 minutes after a current is raised before
  it offers the car current again (production, 2026-09-25: 08:11:26 to
  08:16:27 and 08:50:58 to 08:55:55), longer than PELS waits for the switch
  to confirm, and a start in that window reset the charger to 32 A. That
  includes a plug state PELS does not know (an out-of-enum report reads as
  none): a current is harmless on a stopped session, a start is not on an open
  one. The write changes only what reaches the SDK: the local-write record and
  the settle evidence stay on `evcharger_charging`, which is also what keeps
  PELS's own pause from reading as an outside turn-off. No echo of an Easee
  current is taken as PELS's own, whether PELS wrote it for the switch or as a
  step (`transport/nativeSteppedRealtime.ts`): Homey's echo is the current the
  charger now holds, and it sets the charger's level like any current report.

  The switch is read back (`withEaseeObservedCharging` on a read,
  `resolveEaseeRealtimeUpdates` on realtime events, both in
  `lib/device/easee/switch.ts`) from the plug state and the current,
  never from the app's own `evcharger_charging`: on while the charger is
  `plugged_in_charging`, and while it is `plugged_in_paused` or
  `plugged_in_finished` holding 6 A or more; off otherwise. The app 2.0.5 derives its switch from the same charger
  mode as the plug state (on only in `Charging`) and publishes the two
  together, switch first, so the switch adds nothing the plug state does not,
  except a value PELS wrote itself: Homey keeps a written switch until the app
  next publishes, which it does only when the charger mode changes. The
  current tells a paused charger PELS switched on from one it switched off.
  After a resume Easee holds the charger in `Awaiting Start`, which the app
  publishes as `plugged_in_paused`, for about 5 minutes before it offers the
  car current, so a charger paused at 6 A is on and waiting, and one paused
  at 0-5 A is off. A completed session is read the same way: its current is
  what PELS keeps on offer for the car, so the 6 A PELS writes for a wish to
  charge confirms as on. Read as off, that write never confirmed: the car
  ending its session read as an outside turn-off, a restore countdown labelled
  the charger limited, and the unconfirmed restore held every other device's
  restore behind it. A realtime current or plug-state report carries the switch
  it implies (the realtime path reads the held current as the reported step,
  which puts 0-5 A on the off step); the app's switch events are dropped, and
  a malformed plug state or current implies nothing, as does a paused or
  completed report while no level has been read. A read always has the current: the read
  contract admits no Easee read without one (`transport/deviceReadContract.ts`),
  so a current Homey never set leaves the charger not yet readable. The level
  must follow PELS's own current writes for this to hold: Easee reports a pause
  about 6 s after PELS writes 0 A (production, 2026-09-25, three pauses),
  before the refresh that follows every command, and while the echo of the
  0 A was marked as PELS's own the level still read the old current, so the
  pause read as on and never confirmed. PELS's own write to the
  switch is no observation of it either (`readBackAsWritten` in
  `transport/deviceWrites.ts`): a recorded local write would otherwise win
  over any later read Homey dated before it (`observationMerge`,
  `retained_fresher`), and the app never re-dates a switch it did not
  republish, so a start that never charged would read on for good.

  This is what lets a resume confirm. Reading "never on while paused" (the
  first shipped rule) left every resume unconfirmed for the whole hold: the
  90 s confirmation window expired, the reachability back-off armed, and the
  plan held the charger inactive ("did not respond") with its power
  unreserved, until the charger started unplanned about 5 minutes later
  (production, 2026-09-25, on every resume). Now the current's echo confirms
  within seconds and the plan keeps the charger's power booked through the
  hold. A charger PELS restarts inside a hold reads on too, so a plan that
  wants it off pauses it rather than skipping a charger it read as off.

  A pause confirms later than it writes: a charger still `plugged_in_charging`
  reads on whatever its current, so after PELS's 0 A the switch reads off once
  Easee reports the pause (17-37 s in production), when the charger has
  stopped drawing, not when the current lands. A current of 0-5 A set in the
  Easee app pauses the charger the same way, and the app reports it within
  seconds (4 s in production), so it reads as the switch going off outside
  PELS, which PELS decides about again like any outside turn-off. A charger
  Easee pauses for its own reasons while holding 6 A or more (its load
  balancer, a remote authorisation) reads on and draws nothing, like a car
  that is not taking current.

  **Open:** whether raising the current inside the hold restarts it. While the
  charger reads on, the planner ramps it at its ordinary cadence (6 A to 16 A
  over about 5 minutes when there is room) before it draws anything. The
  production hold was only ever measured from a 0 A to 6 A resume. A second
  6 A write inside it did not restart it (2026-09-25: 12:14:14 resume, 6 A
  again at 12:15:44, charging at 12:19:50; 15:13:06, 15:14:36, 15:18:34), but
  a raise to a higher current is untested. If one restarts it, the ramp
  pushes the start out to about 5 minutes after the last raise. The SDK e2e
  models the hold as timed from the resume.

  A switch-on that is not followed by PELS's own step commands leaves the
  charger at the lowest charging step, where a start used to reset it to its
  maximum. That is the case when PELS lets go of a paused charger, for
  instance when Power-limit control is turned off for it.

  With built-in control off the switch is the app's, read and written as any
  EV charger's, with two exceptions. A switch-on for a session paused below
  6 A writes 6 A, because no start command resumes it. That is PELS's own 0 A
  pause when the owner turned built-in control off before PELS resumed it;
  without the exception nothing would raise the current again. The raw
  current comes from the tracked Homey device, since the snapshot has no
  native step for a charger PELS does not step itself. A switch-on for a
  session the car has completed sends nothing: the session is open and the
  car is done, a start would open a new one, and PELS sets no current on a
  charger it does not control. The charger charges again by itself when the
  car asks. The transport sends no device command for it (`SwitchWrite`
  `none`), but the executor still books the switch-on as sent, so it goes
  unconfirmed and the ordinary back-off follows.

  Unlike a stopped session, a paused one resumes on any current of 6 A or
  more, so a charging step written while the plan holds the charger off would
  restart charging. The plan does not avoid that by planning the off step: a
  plan holding the charger off still carries its lowest charging step (6 A in
  production). What holds it is the executor. A binary-driven off that has
  settled skips every step command (`isSettledAtPlannedOff`,
  `lib/executor/steppedLoadExecutor.ts`), the step goes out before the
  shed-off in a pass that sheds, and the desired step of a shed device never
  rises above the step the charger reports (`resolveDesiredStepId`,
  `lib/executor/executableSteppedLoadProjection.ts`), which for a paused
  charger is the off step. The SDK e2e
  (`test/e2e/easeeNativeChargerCurrentSdkE2E.test.ts`) holds the mode change
  back past two meter readings and asserts no current is put back on offer.

  **Phase auto-selection excludes IT three-phase.** `resolveChargerPhaseReport`
  never assigns the TN three-phase preset to a reported `IT_3_PHASE` grid, including
  a locked-three-phase report. Locked single-phase remains supported. The existing
  presets assume 230 W/A or 690 W/A; IT three-phase needs about 398 W/A. Calibration
  cannot repair the higher rungs because their actual draw falls below the previous
  rung's nominal calibration band. An unconfigured charger keeps its existing
  binary control path; authored configurations are not migrated or erased. Proper
  IT three-phase stepping requires a topology-aware profile and consistent readback
  conversion before auto-selection can support it.

## The conflict rule

> A device has a flow conflict when some user Flow **action** writes a
> capability that PELS would **own** under native wiring for that device.

Observation flows (reading the device, or PELS *report* cards that push state
*into* PELS) are never conflicts — only writes to PELS' own control
capability fight PELS.

The same Flow inventory also exposes one separate UI fact: enabled
**Report battery level for charger** actions, normalized by target charger.
That action is not a native-control conflict. It becomes redundant only when
the owner selects a car for the same charger, because selected-car mode ignores
Flow and charger-device battery reports (see `notes/ev-car-link/README.md`
§ Adoption: an ordinary charger cannot know the car's level).

Per-device-class native-write capability sets (the right-hand side of the
intersection, consumed by the conflict classifier in `lib/flowApi/flowConflict.ts`):

| Device class | PELS native-write capabilities |
|---|---|
| Zaptec EV | `charging_button` |
| Hoiax stepped | `max_power_3000`, `max_power_2000`, `max_power`, `max_power_2elem` |
| Generic `target_power` stepped | `target_power` |
| Easee EV charger | `target_charger_current`, plus the `setDynamicChargerCurrent` card id |

A Hoiax off step also writes `onoff`, but `onoff` is not in the set: PELS
switches a managed device with built-in control off as well, so a Flow that
only switches the heater is not a built-in-control conflict, and holding
built-in control back would only cost the power levels that Flow never touches.

The Easee card id is not a capability, but a user Flow's device action card is
recorded under the same `homey:device:<deviceId>:<suffix>` key as a capability
write, so listing the card that performs the same write makes the classifier
catch the bridge Flow owners actually build (prod "Elbillader" uses the card,
not the capability).

A bridge Flow (PELS `desired_stepped_load_changed` trigger → vendor action)
is **not** detected via the PELS card. It surfaces through the vendor
capability its action writes — which is captured as an ordinary
device-capability write. For Zaptec that write is `installation_current_control`
(not in the native-write set → no conflict, correctly). For a Hoiax bridge it
would be `max_power_*` (in the set → conflict, correctly).

## Web API shapes

Read via the owner token (`homey.api.getOwnerApiToken()` +
`getLocalUrl()`), the same auth the device transport already uses. Two
endpoints, two shapes:

### `GET /api/manager/flow/flow/` — standard flows

```jsonc
{
  "<flowId>": {
    "trigger":    { "uri": "...", "id": "...", "args": {} },
    "conditions": [ { "uri": "...", "id": "...", "args": {} } ],
    "actions":    [ { "uri": "...", "id": "...", "args": {} } ]
  }
}
```

### `GET /api/manager/flow/advancedflow/` — advanced (card-graph) flows

```jsonc
{
  "<flowId>": {
    "name": "Zaptec stepped load",
    "cards": {
      "<cardId>": {
        "ownerUri": "homey:device:<deviceId>",
        "id":       "homey:device:<deviceId>:<capabilityId>",
        "args":     { ... },
        "type":     "trigger" | "condition" | "action"
      }
    }
  }
}
```

Advanced flows were the easy thing to miss: the early spike only hit
`/flow/flow/` and saw `{}` on a Homey whose Flows were all advanced. **Both
endpoints must be read.**

The `cards` map also holds `start`, `delay`, `any`, `all`, and `note` blocks.
They have no device-write card id and must not invalidate the inventory.
Production verification on 2026-09-16 found `start`, `delay`, `any`, and `note`
in unrelated Flows; rejecting them hid the valid `Elbillader` Easee conflict.
The boundary accepts these known non-action types, while malformed actions,
missing types, and unrecognized types still fail closed. Only action cards
contribute device writes.

### Card id → device-capability write

In both shapes a direct device-capability card carries:

```
id === "homey:device:<deviceId>:<capabilityId>"
```

`deviceId` is a UUID (no colons); `capabilityId` may contain dots
(`alarm_generic.car_connected`) but never colons. Parse: strip the
`homey:device:` prefix, split the remainder on the first `:`.

PELS-app cards (`homey:app:com.barelysufficient.pels:*`) and manager cards
(`homey:manager:*`) do not match the prefix and are not device-capability
writes. The battery-report card is additionally recognized as the separate
charger-reporting fact described above.

`args.device` differs between shapes (bare string id in flat flows, `{ id,
name }` object in advanced flows, with a legacy `{ data: { id } }` form also
accepted). Native-control writes key off the card `id`; the battery-report fact
uses this normalized target argument.

## Fail-closed contract

The reader returns a typed two-arm result, never a bare boolean:

```ts
type FlowReadResult =
  | { status: 'ok';      facts: {
                            writes: FlowCapabilityWrites;
                            evSocReporters: EvSocFlowReporter[];
                            powerUsageReporters: PowerUsageFlowReporters
                          } }
  | { status: 'unknown'; reason: string };
```

- `ok` with an empty map = read succeeded, genuinely no writes.
- `unknown` = a read threw, returned a non-object, contained an active Flow
  whose action/card topology could not be trusted, or otherwise can't be
  trusted. If **either** endpoint is unreadable the whole result is
  `unknown` — we cannot prove the absence of a conflicting Flow in an
  endpoint we never saw.

This distinction is load-bearing: a later auto-enable step must treat
`unknown` as "do not auto-flip", so a transient Web API failure can never
silently enable native wiring over a real conflict. Mirrors the
"never delete persisted state on one bad SDK read" rule used elsewhere.

The topology check lives at the Homey API boundary. `unknown` never becomes a
business-logic input: the conflict probe emits no auto-enable decision, so the
previous control choice carries forward unchanged.

The HTTP capability is **injected** (`get`) so `lib/flowApi/` stays pure and
free of any cross-peer dependency on the device transport. Wiring supplies a
`get` backed by the transport's REST client (`getRawFromHomeyApi`).

## PR decomposition

1. **PR1 (shipped):** `lib/flowApi/` defensive reader + pure normalizer →
   `Map<deviceId, Set<capabilityId>>`, fail-closed two-arm result, plus a
   fire-and-forget startup telemetry probe (now
   `lib/device/nativeWiringConflictProbe.ts`)
   that structured-logs read outcome + write counts. No behaviour change.
2. **PR2 (shipped):** pure conflict classifier (`lib/flowApi/flowConflict.ts`)
   — intersects the write map with each device's owned native-write
   capabilities and returns the conflicting capability ids. Deliberately
   **class-agnostic**: the caller passes already-resolved owned capabilities,
   so `lib/flowApi` keeps no per-class capability constants and no cross-peer
   dependency on `lib/device`. Resolving each device's owned native-write set
   (`charging_button`; `max_power_3000`/`max_power_2000`/`max_power`;
   `target_power`) is PR3's job, at the entry layer where importing
   `lib/device` is allowed. No wiring/behaviour change yet.
3. **PR3 (shipped):** resolve each native stepped-load device's owned
   native-write capabilities (`resolveNativeSteppedLoadWriteCapabilities` in
   `lib/device/nativeSteppedLoadWiring.ts`) and run the PR2 classifier against
   the PR1 read inside the startup probe, structured-logging the per-device
   conflict verdict (`candidateCount` / `conflictCount` / `conflicts`).
   **Telemetry only — no default flip.** Validates the full detection pipeline
   on real Homeys before any behaviour changes. The candidate enumeration +
   owned-cap resolution it adds is reused by PR4.
4. **PR4 (shipped):** native stepped wiring defaults ON for supported Hoiax
   (`max_power_*`) and Easee (`target_charger_current`) devices unless a Flow
   conflict is found.
   - **Runtime default, not a settings write.** `resolveNativeWiringEnabled`
     resolves: an explicit user entry in `NATIVE_EV_WIRING_DEVICES` (true or
     false) always wins (a known conflict now holds either back; see 6); an untouched device falls back to an in-memory,
     conflict-gated auto-decision (held by `BuiltInControlFlowConflicts`). Nothing is
     persisted, so there is no migration and no risk of corrupting user state,
     and an explicit opt-out is never auto-reverted.
   - **Startup:** a candidate awaits the scan unless it already has a Flow
     route. The last accepted inventory can authorize a route across restart
     or an unreadable scan. An explicit native opt-out or a known conflict can
     also authorize a legacy Flow route. A readable inventory without its
     trigger revokes that route. Level commands wait for a fresh snapshot if
     the scan changes which route the device uses.
   - **Gating:** `classifyNativeWiringConflicts` (`lib/device/nativeWiringConflictProbe.ts`)
     auto-enables supported candidates with no conflicting Flow or verified
     stepped Flow pair; an `unknown` read (`readNativeWiringFlowFacts`)
     yields no decisions (fail-closed). The first scan runs after the snapshot
     warm-up gate; each scan, and each re-check after a committed device list,
     re-parses the affected device views and rebuilds the plan so the decision
     takes effect.
   - **Scope:** `target_power` steppers are already default-ON (via the
     `targetPowerSteppedCandidate` branch in `managerNativeEv.ts`) and are left
     untouched. Detection runs each startup, so a restart picks up
     newly-added conflicting Flows.
   - **Late devices:** the scan waits, with a bounded retry, for a non-empty
     device list. A device that loads after the scan, or after a startup
     snapshot that stayed empty past the retries, gets its decision at the
     next committed device list, from the Flows the last scan accepted (see
     the follow-ups below).
5. **PR5 (shipped):** device-detail conflict banner. The per-device verdict is
   surfaced on the snapshot as `flowConflict.conflictingCapabilities`
   (`BuiltInControlFlowConflicts` holds the accepted conflicts and serves them
   through the `getFlowConflict` parse provider, attached in
   `resolveParsedDeviceSettings`); the settings-UI
   `syncFlowConflictNotice` shows a non-interactive banner when it is set.
   Browser-only copy lives beside its consumer in
   `packages/settings-ui/src/ui/deviceDetail/nativeWiringCopy.ts`. It names a
   single conflicting Flow when the producer can resolve one, but never exposes
   raw capability ids (`max_power_3000` would be jargon). The banner ties itself
   to the visible built-in-control switch and describes the safe handoff: keep
   the Flow, turn off only its conflicting device-control action, then enable
   built-in control.

   The two notices answer separate questions. **Setup & recommendations**
   recommends available built-in control while it is off, even without Flow
   metadata; in that case its advice is conditional and never claims a Flow
   was detected. A detected conflict adds the safe migration instructions and
   Flow name. A supported legacy Flow setup is not labelled unusable.

   There is one built-in-control switch, which saves the owner's choice
   directly. There is no "only device controller" confirmation: PELS cannot
   guarantee exclusive control or disable another app or Flow.

6. **A conflict holds built-in control back.** PELS cannot stop a Flow, and a
   Flow writing the setting PELS writes overrides it (a raised Easee current can
   pass the house limit). So `resolveNativeWiringEnabled`
   (`lib/device/builtInControlFlowGate.ts`) returns the owner's choice (explicit
   entry, else the auto-decision) only while no conflict is known. This
   supersedes PR4's "explicit entry always wins" for a conflicted device. The
   charging-current setup (every charger or car with a charging-current binding) refuses to enable built-in
   control over a conflict (`assertBuiltInActivationAllowed`) and holds a
   selected route back by the same rule (`ChargingCurrentControl.routesBuiltIn`),
   fed the same accepted Flow list (`acceptFlowFacts`). Its setup read
   (`BuiltInControlFlowConflicts.readChargingCurrent`) reports the accepted Flow
   facts and route in effect (`currentRoute`) without another scan, so the page
   says **Built-in current control is paused** exactly when PELS has handed the
   current to the Flow. A save still reads Flows fresh. **Check again** runs the
   same scan, so a cleared Flow resumes the route at once. While held
   back, the device behaves exactly as with built-in control off: PELS fires its
   stepped-load trigger and reads the step the Flow reports. The saved choice is
   kept, so clearing the Flow (the 30-minute re-query or **Check again**) re-parses
   the snapshot and built-in control resumes. An `unknown` read keeps the last
   accepted conflicts, so a transient Web API failure flips nothing.

   One owner applies every scan: `BuiltInControlFlowConflicts`
   (`lib/device/builtInControlFlowConflicts.ts`) holds the auto-decisions and
   the native conflicts, hands the Flow list to `ChargingCurrentControl`, and on
   a change re-reads and re-parses only the affected device views and rebuilds the
   plan. This read does not poll the whole-home meter or ask Flow-backed devices
   for a report. A failed read or rebuild puts back the previous decisions and
   Flow-write list so the next scan retries. Restoring the list marks its
   readiness unknown; affected current routes are refreshed, along with any
   other views the failed apply may already have committed. If that recovery
   read also fails or an assigned power source may have disappeared, PELS
   requests an inventory refresh. Every apply runs
   through one `FlowConflictRefreshCoordinator`, so a rollback restores the
   decisions that were in effect before its own scan.

   The device-detail switch cannot be turned on while a conflict is known; an
   owner who turned it on can still turn it off. The notice says built-in
   control is paused when the owner chose it, and that the Flow keeps the
   setting otherwise. The **Setup & recommendations** entry for a held-back
   choice is versioned separately, so an earlier dismissal of the old "remove
   the Flow" wording does not hide it.

   Both owners' accepted conflicts are kept across a restart
   (`lib/flowApi/acceptedFlowConflictStore.ts`, userdata tables
   `native_flow_conflicts` and `charging_current_flow_writes`), so a boot starts
   from the last accepted answer rather than from none: the first scan runs only
   after the snapshot warm-up gate, and an unreadable Flow list would otherwise
   leave an explicit choice running over a known conflict for as long as it
   stayed unreadable.
   - Native: `NativeFlowConflictState` (`lib/device/nativeFlowConflictState.ts`,
     held by `BuiltInControlFlowConflicts`) is seeded when the userdata database opens,
     before the transport's first parse, and saves every accepted scan,
     unchanged ones included, which costs no row write and heals a failed save.
     A device no classification has seen since the boot, such as one a partial
     startup list lacks, keeps its saved conflict while a Flow still writes one
     of those settings, and loses it when none does. Once listed, it answers
     for its own declared writes.
   - Charging current: `ChargingCurrentControl` seeds in its constructor and
     saves only the current-setting Flows of devices with a charging-current
     binding; the store writes only the rows that changed, so an unreadable
     store is rewritten by the next accept. It resolves a route against the committed device record, or,
     for a device the committed list does not hold yet, the record of the read
     being projected (`observeDevices`, pruned on a full inventory), so the
     first refresh after a boot, whose committed list is still empty, already
     holds a saved conflict back.
   - Manual stepped loads: the scan keeps the last verified trigger and report
     cards by device in `stepped_load_flow_cards`. A saved Flow profile keeps
     Default control while either card is missing. A successful inventory read
     can revoke command authority immediately, even when snapshot refresh or
     plan rebuild needs a retry. Built-in and target-power profiles keep their
     own control paths. After activation, repeated unanswered requests still
     raise the level-confirmation warning.
   - The stores are bound to the open database (`whileDatabaseOpen`); a save
     after it closes (teardown) is dropped. A save failure is logged and costs only that
     restart window.

   *Follow-ups:*
   - **Shipped:** a user-triggered **Check again** action on the
     device-detail warning and setup recommendation. It runs the same
     fail-closed conflict detection immediately, then refreshes the existing
     device read model so a fixed Flow no longer leaves the warning visible
     until the 30-minute background re-query.
   - ~~Re-run conflict detection after snapshot refreshes so a Flow added after
     startup is reflected without a restart and a degraded empty-snapshot startup
     recovers automatically.~~ **Shipped** (`0dd6dafe`): periodic conflict
     re-query every 30 min, so a Flow added after startup is picked up.
   - **Shipped:** accept, then classify. A scan hands the Flow list to the
     charging-current routes and stepped-load cards and re-reads the device
     views it changes before it classifies, so a charger whose built-in
     control waits on a verified list (chargers sharing an installation) is a
     candidate in that same scan. The accepted Flow facts stay in memory; after
     each committed device list, a device whose declared native writes differ
     from what the last classification saw is classified against them without
     a Flow read (`recheckAfterDeviceListChange`). A failed scan forgets the
     facts, so only a real scan retries. A failed re-check restores the
     decisions it replaced, leaves the accepted Flow list as it was, and
     tries again at the next committed device list (the device poll commits
     one every 5 minutes).
   - ~~Plumb the conflicting Flow's name through the conflict reader so the
     banner can name which Flow to edit.~~ **Shipped** (`d9513dd7`):
     `resolveConflictFlowName` in `lib/flowApi/flowConflict.ts` sets `flowName`
     when a single named Flow is responsible, and the banner copy
     (`packages/settings-ui/src/ui/deviceDetail/nativeWiringCopy.ts`) names it.

## Validation reference

See `test/unit/flowApiUserFlows.test.ts` for fixtures covering ordinary and
Advanced Flow responses.
