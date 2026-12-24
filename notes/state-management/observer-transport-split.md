# Observer / Transport Split

This is the design-of-record for splitting `DeviceManager` into two physically
separate modules. **The split shipped** across a 6-PR train (PRs #1095, #1102,
#1107, #1140, #1148, #1158); `DeviceManager` was renamed to `DeviceTransport`
and the observer now owns the typed-event emitter. A later follow-up (PR2a of the
actuator-write-seam train) moved the home-power read scalar onto the observer
(`lib/observer/observedHomePower.ts`, class `ObservedHomePower`; its net half was
removed 2026-09-01 and it now holds generation only); the snapshot
store — `latestSnapshot` / `latestSnapshotById` — deliberately stays on
`DeviceTransport`; see the "Shipped vs original target" callout below. The note
is kept as the single source for "why is it shaped like this" — runtime code in
`app.ts`, `lib/device/`, `lib/observer/`, `lib/plan/`, `lib/executor/`, and
`.dependency-cruiser.cjs` points here for the layering rationale. The
**Sequencing** section carries per-PR notes on what actually landed versus the
original target; see the "Shipped vs original target" callout under
**Target shape** for the bullets that stayed deferred.

> The **Why**, **Target shape**, and **Decisions** sections below are preserved in
> their original design-time voice (present tense describes the *pre-split* state and
> the *intended* end state). For what actually shipped, read the **Sequencing**
> section and the "Shipped vs original target" callout — those are authoritative.

## Why

`lib/device/manager.ts` (2060 LOC) plus ~30 `manager*.ts` helper files
(~7 kLOC total) carry two responsibilities welded together:

1. **Observation**: snapshot store, freshness, realtime merge, parsing pipeline,
   pending-command tracking, settle reconciliation, `getHomePowerW()`.
2. **Actuation transport**: `setCapability()`, `requestSteppedLoadStep()`,
   native EV wiring, native stepped-load wiring, flow-backed control.

Plan and executor both import `DeviceManager` directly, executor for both reads
and writes. This is a long-standing inversion: plan layer code at
`lib/plan/planBinaryControl.ts:217` calls `deviceManager.setCapability(...)`
directly. The cruiser already flags it as a warn-level rule
(`todo-narrow-plan-device-dep` at `.dependency-cruiser.cjs:146-151`) but does
not yet break the build.

The split makes the existing `observer→plan→executor` layering literal and lets
the cruiser rule promote to error.

## Target shape

> **Shipped vs original target** — the sub-sections below describe the
> design's original end state. Several bullets did not ship in the train
> (PRs #1095, #1102, #1107, #1140, #1148, #1158).
>
> **The write half is DONE, by a different route than this design named**
> (corrected 2026-09-13; the text here said otherwise for two trains). The
> abstract `write(intent)` API never landed, but it is not needed and is not
> deferred: the actuator-write-seam train made `lib/actuator/` the single write
> seam, and the executor holds no transport write surface at all — it calls
> `actuator.apply({kind})`, the stepped lane included
> (`lib/executor/steppedLoadExecutorCommand.ts`). See
> `notes/state-management/actuator-write-seam.md`.
>
> **The read half is DONE, likewise by a different route** (stage 7 of
> `snapshot-decomposition.md`, 2026-09-13): consumers cannot reach the snapshot
> array at all — `AppContext.deviceManager` is `DeviceTransportPort`
> (`Omit<DeviceTransport, 'getSnapshot'>`) and the reads live in
> `lib/device/deviceReads.ts`.
>
> **Still genuinely deferred: observer never gained snapshot OWNERSHIP**
> (`latestSnapshot` / `latestSnapshotById` are still private fields on
> `DeviceTransport` — PR2b, deferred by decision, see below). Note what stage 7
> did and did not do: it sealed ACCESS to the store, not ownership of it. Weigh
> PR2b on that basis — most of what the move was for has been bought without it,
> and moving the store means moving the fresher-wins merge with it. The
> home-power read scalar **did** move to the observer in PR2a of the
> actuator-write-seam train (`lib/observer/observedHomePower.ts`); the realtime
> "subscribe normalized events" surface was instead realised via the
> observer-owned `ObservedStateEmitter` + the `observedStateDispatcher` callback
> bag (PR #1158). For what actually shipped, see the **Sequencing** section.
>
> **PR2a — `getHomePowerW` shipped (actuator-write-seam train).** The observer
> now owns the whole-home power read. `lib/observer/observedHomePower.ts`
> (`ObservedHomePower`) holds the scalar; `DeviceTransport` no longer caches
> `latestHomePowerW` or exposes `getHomePowerW()` (removed from the
> `DeviceObservation` interface too). The *source* is unchanged — a Homey SDK
> energy report read in the device layer (`managerFetch` → `managerHomeyApi` →
> `managerEnergy`); `updateHomePowerFromReport` now pushes the resolved scalar
> to observer via a new `setHomePowerW(w)` method on the `observedStateDispatcher`
> callback bag; transport still does not import observer.
> Wiring read the value back through a `getHomePowerW` dep at the time; it no
> longer does — `recordImplicitHomeyEnergySample` (`setup/appSnapshotHelpers.ts`)
> takes the sample as a parameter, and `getHomePowerW` has no production caller
> left.
> Observer introduces **no** `lib/power/**` import — the correction to the
> original "fed via event/contract from `lib/power/`" wording below.
>
> **2026-09-01 — the home-power half of the holder was removed as write-only.**
> Once wiring took the sample as a parameter (previous paragraph), nothing read
> the holder's net scalar back: transport pushed it on every report while
> `getHomePowerW` had no production caller. The `homePowerW` field,
> `setHomePowerW`, and `getHomePowerW` are gone from `ObservedHomePower`, and the
> `setHomePowerW` leg is gone from both dispatcher shapes
> (`ObservedStateEmitterDispatcher`, `TransportObservedStateDispatcher`). The
> holder now carries generation only — the reading and its read time.
>
> **The holder later gained a second writer, and therefore a timestamp.** The
> generation half (`setGenerationW`) started out co-temporal with the net half:
> one energy report, one poll, both scalars pushed together. Production parity
> for the flow power source broke that pairing — there, net arrives through the
> `report_power_usage` Flow card while production comes from a separate reader
> (`lib/power/sources/generationPoll.ts`), so the two ride different clocks and a
> consumer cannot tell a fresh reading from one left behind by a poll that
> stopped. `setGenerationW(w, observedAtMs)` therefore carries a read time, and
> every writer supplies one. The holder stays a dumb value+time store; the
> staleness POLICY sits beside the layer's other freshness producers
> (`lib/observer/generationFreshness.ts`), so consumers read a producer-resolved
> answer instead of re-deriving one from a raw age.
>
> **PR2b — snapshot store move, DEFERRED BY DECISION.** Moving `latestSnapshot` /
> `latestSnapshotById` onto the observer was evaluated and dropped. It would be a
> dual-store: transport keeps the array as a pipeline scratchpad (the
> parse/merge/realtime pipeline mutates it in place during `refreshSnapshot`),
> and transport cannot import observer (`no-device-to-peer-except-power`). The
> move buys no behaviour change while adding a high snapshot-rollback regression
> surface. It is not worth doing until the read-side parse/merge pipeline itself
> relocates out of transport.

Two physical modules:

### `lib/device/transport/` (rename of DeviceManager's actuation half)

Pure Homey SDK seam plus all per-control-model wiring:

- `nativeEvWiring.ts`, `nativeSteppedLoadWiring.ts`
- `managerNativeEv.ts`, `managerNativeSteppedCommand.ts`
- `steppedLoadSyntheticCapabilities.ts` (synthetic capability IDs that hide
  native vs flow — already a transport-level abstraction)
- The native-vs-flow branching in `managerControl.ts`
- **The parse/overlay pipeline**: `managerParseDevice.ts` (497 LOC),
  `managerParseSnapshot.ts`, `flowReportedCapabilities.ts` (460 LOC),
  `managerFetch.ts`, the read half of `managerHomeyApi.ts`. Transport produces
  already-merged, already-admitted snapshots — observer never re-parses raw
  events.
- The per-model translation half of `managerRealtimeHandlers.ts`
  (`extractBinarySettleEvidence`, `extractRawBinaryValue`, native step
  capability admission).

External API is uniform across native and flow:

- `write(deviceId, intent)` — abstract intent
  (`{kind: 'set_step', value}` / `{kind: 'set_onoff', value}` / etc.).
  Transport routes to native or flow internally.
- `subscribe(handler)` — emits normalized events
  (`{deviceId, kind: 'step_reported', value, evidenceAt}`). Native-vs-flow
  source is resolved into admit-or-suppress before the event fires.

### `lib/observer/` (existing folder, expanded with a state store)

Owns the stored view, not the parse pipeline:

- Snapshot store (`latestSnapshot`, `latestSnapshotById`) — note: this stayed on
  `DeviceTransport`; the move (PR2b) is deferred by decision (see the callout
  above).
- Freshness, realtime fanout
- Pending-command tracking, settle reconciliation
- `getHomePowerW()` (whole-home value) — **shipped to the observer in PR2a**
  (`lib/observer/observedHomePower.ts`). The original design said this would be
  "fed via event/contract from `lib/power/`"; that was wrong about the source.
  The value originates from a **Homey SDK energy report read in the device
  layer**, and transport pushed the resolved scalar to the observer via the
  `observedStateDispatcher.setHomePowerW(w)` callback. Observer held it without
  importing `lib/device/` or `lib/power/`. **Since removed (2026-09-01, see the
  callout above):** the net half proved write-only once wiring took the sample
  as a parameter; the holder now carries generation only.
- Today's pure interpretation helpers (`observedState.ts`, `observedPower.ts`,
  `idleDetector.ts`). *(`observationTrust.ts` has since been deleted, and
  `devicePowerCalibration.ts` lives in `lib/device/`.)*

Model-agnostic. Never branches on native vs flow.

## Decisions

### Write path: executor → transport directly, observer subscribes

Observer does **not** mediate writes. Executor calls `transport.write(...)`
directly. Observer subscribes to transport events and records pending state
from event traffic, not from being on the call path.

Reasoning:

- `managerBinarySettle.ts` is already event-driven today —
  `notePendingBinarySettleObservation` is invoked from a realtime event
  subscriber, not from the write path. Nothing in the settle logic actually
  needs to be on the write call path.
- Putting observer on the write path would create an `observer → transport`
  edge that directly violates the existing `no-observer-to-peer` rule
  (`.dependency-cruiser.cjs:109-115`). That rule was deliberate; we keep it.

### Command confirmation is observer-owned and semantic

Pending binary commands are keyed by device and desired on/off state. No raw
capability identifier crosses into observer, planner, or executor state. The
observer confirms them from normalized telemetry within the window each
command was recorded with: the device's learned window, else 90 seconds
(`CONTROL_COMMAND_CONFIRMATION_MS`). An accepted SDK
or Flow dispatch records intent and accounting, but never fabricates observed
state. Transport alone retains the private capability/Flow binding needed to
translate the semantic command.

### Settle window: what settles it, and how long it waits

**What settles it.** The pending command asks "was PELS's write acknowledged?",
and the answer is the device's readback on the same semantic binary axis. For an
EV charger, `evcharger_charging=true` therefore settles only from a read of
`evcharger_charging=true`. `evcharger_charging_state` remains an independent
physical/session observation: a car may stay paused or refuse charging after the
command was accepted, without turning that accepted command into a timeout.

The 2026-08-11→13 production log measures why that ordering matters. Across 62
charger turn-ons:

| step | p50 | p90 | max | missing |
|---|---|---|---|---|
| raw `evcharger_charging` ack | 7.3 s | 7.8 s | 9.2 s | **0 / 62** |
| `evcharger_charging_state` → on | 30.7 s | 210.7 s | 286.8 s | 3 |
| device tracked-usage rise | 36.5 s | 136.7 s | 267.6 s | 6 |
| whole-home draw +600 W | 19.7 s | 129.7 s | 250.0 s | 2 |

The acknowledgement is the only step that is always present and tightly bounded.
Everything below it is long-tailed and sometimes never arrives at all — a full
battery, a car-side stop, or a vendor schedule legitimately leaves the plug-state
at `plugged_in` forever. Keying settlement there meant every charger write ran to
timeout and reported drift against a snapshot older than the write, on a command
the charger had in fact accepted.

**How long it waits.** One confirmation policy for every capability,
deliberately **not** sized per command kind. What is sized per device is the
on/off window, by direction: transport learns how long Homey takes to answer
PELS's on/off writes to each device (`lib/device/transport/writeAnswerTimes.ts`)
and gives an on/off command twice that time plus 15 s, never under 30 s. Only
an on/off write that reached the switch capability itself and reads back as
written teaches the window, because only then is the confirmation Homey's echo
of the write, which arrives with the answer. A switch the integration turns
into another write (a charger paused by 0 A), a switch read back from another
capability, a Flow-backed switch, a device not learned yet and every device
while the live feed is down keep the fixed window
(`CONTROL_COMMAND_CONFIRMATION_MS`, 90 s, `lib/ports/controlCommandConfirmation.ts`),
and so does every setpoint and step command, whose confirmation can be a device
report that comes minutes after Homey answered.

Only clean answers are learned: a write PELS sent, that Homey answered without
an error, that was the device's only PELS write in flight, sent after the
start-up warm-up. A direction needs three; with five or more the slowest is set
aside. An on/off command that goes unconfirmed, or any write to the device that
times out without an answer, clears the device's answers, so it relearns. The
diagnostics report lists every device's answers by kind of write ("Device
write answer times").

The window is armed before dispatch (a device echo can arrive before the write
promise resolves, so re-arming on acceptance would miss it), so it must cover
the round-trip plus the ack. A command takes its window when it is recorded
and keeps it (`PendingBinaryCommand.confirmationWindowMs`), so the settle window
and the pending window are the same number by construction: the observer's
expiry, the reachability deadline and every pending read use the window the
command carries.

The window also carries a second job, added 2026-08-17: it is the *only*
resolution mechanism for a write whose HTTP call timed out. Such a write is
neither accepted nor rejected — the socket was abandoned at our end while Homey
may still have been delivering it — so the dispatcher keeps the entry armed and
treats it as accepted rather than clearing it (`binaryControlDispatch.ts`). Every
window outlasts the transport's own 15 s timeout by at least as long again, so
telemetry still has room to settle it; if nothing arrives, the ordinary expiry fires
`onTimedOut` and the reachability backoff escalates as a dispatch failure would
have. Note this means the early-echo gate refuses settlement only for a
*rejected* dispatch, never for an unanswered one: a rejection makes the echo
untrustworthy, a timeout leaves it the best evidence available.

The two lanes differ in exactly one way, and deliberately: `onTimedOut` does NOT
request an immediate rebuild. The sweep that raises it runs on whichever lane
called it, including the observation lane, and an observation may not drive the
planner. The failure count, the backoff and the retry rebuild are identical on
both lanes; only the immediate request differs
(`lib/plan/admission/binaryCommandReachability.ts`).

A turn-ON the device confirms and then reports OFF again, with no PELS command in
between, is a third failure the same sweep reports, through `onTurnOnReverted`. It is
counted like a timeout, with no immediate request, on its own shorter ladder (5, 10,
then 15 minutes), so PELS waits that long before it turns the device on again. An OFF
within `CONTRADICTED_TURN_ON_WINDOW_MS` (30 s) of the ON is the device rejecting it,
which never starts the external-off hold; a later OFF can.

**What this window does not answer.** Whether the device then draws. Nothing answers
that any more, and nothing should try from here: the pending-restore reservation that
used to own the question was removed on 2026-08-28, because the whole-home meter is a
sum and cannot attribute a load to the device that was commanded — a heater switching
off while a charger starts nets to nothing. Pacing after a restore is the planner's
restore cooldown (`notes/state-management/actuation-clocks-and-settle.md`).

### Plan→device write inversion: killed in the same effort

`lib/plan/planBinaryControl.ts:217` `deviceManager.setCapability(...)`, plus
`:257` and `planBinaryControlHelpers.ts:107` `deviceManager.getSnapshot()`,
all go away. Binary-control writes move into executor. The new cruiser rule
"`lib/plan/**` must not import `lib/device/**`" lands as error from day one,
not as a transitional exception.

The plan-side `getSnapshot()` calls become observer reads (plan may consume
observer).

### Drift detection and reapply trigger: three-way split

Today `managerRealtimeHandlers.ts` (492 LOC) does translation, drift detection,
and reapply triggering all in one file. Post-split:

- **Translation** (raw Homey event → normalized capability changes) → transport.
- **Drift detection** (observed change disagrees with plan intent) → executor.
  Per `notes/state-management/README.md`, drift compares observed against
  plan intent; observer does not know plan intent.
- **Reapply trigger** (decide to ask planner for a new pass) → wiring
  (`lib/app/`). Observer emits "observed state changed for these capabilities"
  + cursor; wiring orchestrates the reapply.

> **Superseded since:** the wiring-layer reapply this section describes is gone
> in two steps — first its drift gate, then the device-event rebuild trigger
> itself (a capacity decision must not be triggered by a device event; see
> `notes/state-management/README.md` § Realtime event flow and root `AGENTS.md`
> § Control Flow). `appRealtimeDeviceReconcileRuntime.ts` no longer exists; what
> remains of that lane is `setup/appObservedControlStateRuntime.ts`. The emitter
> ownership this train shipped is unchanged.

Post-PR #5 reality check: the drift-against-plan-intent code already lived in
`lib/executor/planExecutionDrift.ts` (since PR #1b of this train), and
wiring's `appRealtimeDeviceReconcileRuntime.ts` already consulted it before
scheduling a planner reapply. The remaining gap PR #5 closes is the
event-emitter ownership: pre-PR transport emitted the post-translation typed
events directly via its own EventEmitter; post-PR observer owns the emitter
(`lib/observer/observedStateEvents.ts`, class `ObservedStateEmitter`) and
transport routes the events through it via a dispatcher callback bag
(`observedStateDispatcher`) injected at construction time. Same pattern as
the existing observer-dispatcher injection. The transport-side control-relevance boolean stays
inside transport — it is a snapshot-vs-snapshot change filter, not
drift-against-plan-intent. (Since renamed `observedControlStateChanged`; it was
`shouldReconcilePlan`, a producer naming a plan operation.)

## Cruiser rule changes

| Today | Target |
|---|---|
| `no-device-to-peer-except-power` (error) | Unchanged; transport stays SDK-leaf. |
| `no-observer-to-peer` (error) | Unchanged; observer remains a peer leaf. |
| `todo-narrow-plan-device-dep` (warn, plan→device) | Promoted to **error**. |
| (no rule today) | New error rule: `lib/executor/**` must not import `lib/device/**`. |
| (no rule today) | New error rule: `lib/observer/**` must not statically import `lib/power/**`. (PR2a reality: observer's `ObservedHomePower` receives the scalar from transport via the `observedStateDispatcher` callback bag — the *source* is a Homey SDK energy report in the device layer, not `lib/power/`. No `lib/power/` import is needed or introduced. The net leg, `setHomePowerW`, was later removed as write-only — 2026-09-01 callout above; the generation leg remains.) |

## Sequencing

Each step is independently mergeable. Steps 1–3 buy most of the layering
payoff without moving any files. Step 1+2 land in PR #1a; step 3 lands as
PR #1b after the read-side narrowing is proven; total train is 6 PRs.

1. **`getSnapshotByDeviceId(id)` helper** on DeviceManager. Kills the inline
   `getSnapshot().find()` pattern at the call sites we'd otherwise have to
   migrate. (PR #1a)
2. **Extract a `DeviceObservation` interface** from DeviceManager's read
   methods. DeviceManager implements it. Plan + executor depend on the
   interface for reads, not the concrete class. (PR #1a)
3. **Restructure plan to return binary control decisions instead of
   dispatching.** Move `dispatchBinaryCommand` and the `setCapability` call
   into executor. Add cruiser rules binding `lib/executor/**` and
   `lib/plan/**` to the `DeviceObservation` interface only, not the concrete
   class. Promote `todo-narrow-plan-device-dep` to error. (PR #1b)
4. **Move read-side files** (`managerObservation.ts`, `managerParseDevice.ts`,
   `managerParseSnapshot.ts`, `managerFreshness.ts`, `managerRealtimeHandlers.ts`,
   `managerFetch.ts`, the full `managerHomeyApi.ts`, plus the parse-adjacent
   helpers `managerParse.ts`, `managerParseIdentity.ts`,
   `managerParsedControlState.ts`, `managerRealtimeSupport.ts`,
   `flowReportedCapabilities.ts`, `managerManagedFilter.ts`,
   `managerHelpers.ts`) into `lib/device/transport/`. `manager.ts` stays put
   (becomes a facade in PR #3). (PR #2 — shipped)
5. **Extract write side as `DeviceTransport`.** DeviceManager goes away.
   (PR #3 — shipped: `lib/device/manager.ts` renamed to
   `lib/device/deviceTransport.ts`, class `DeviceManager` renamed to
   `DeviceTransport`. The actual write-side extraction step the design
   originally envisioned was simplified during the train — the class is
   already the single transport seam after PR #2, so PR #3 only needed
   to rename, kill the historical `DeviceManager` identifier, and fold
   in the secondary cleanup of moving `stateOfCharge.ts` into
   `lib/device/transport/`.)
6. **Move pending/confirmation state into
   observer. Observer subscribes to transport events. (PR #4 — shipped:
   pending-binary-command sync/store moved into `lib/observer/pendingBinaryCommands.ts`
   and `lib/observer/pendingBinaryCommandTypes.ts`; the dispatcher
   `lib/executor/binaryControlDispatch.ts` now returns a discriminated
   `{ok: true} | {ok: false; reason: 'dispatch_failed'}` result and owns
   pending writes/deletes through the observer-owned store; plan's
   `decideBinaryControl` no longer touches pending state. PR #5 inverted
   the event-ownership relationship instead of having observer subscribe
   to transport: observer now owns the emitter and transport dispatches
   into it via the injected `observedStateDispatcher` callback bag (same
   event dispatch pattern). No static observer
   import remains in `lib/device/`; the `no-device-to-peer-except-power`
   cruiser rule stays a single error rule with no exceptions.)
7. **Three-way realtime split**: translation in transport, drift detection in
   executor, reapply trigger in wiring. (PR #5 — shipped: observer owns the
   typed-event emitter at `lib/observer/observedStateEvents.ts`
   (`ObservedStateEmitter`, with event-name strings preserved verbatim from
   their pre-PR transport-side declarations); transport accepts an
   `observedStateDispatcher` callback bag supplied by wiring (`app.ts`) and
   routes every post-translation fan-out through it via two new private
   helpers (`dispatchObservedStateChanged`, `dispatchObservedControlStateChanged`).
   Transport originally kept its own EventEmitter as a fallback for when no
   dispatcher was wired, so direct-`DeviceTransport` tests could subscribe with
   the same event-name strings; that fallback is gone (see below).
   Drift detection against plan intent already lived in
   `lib/executor/planExecutionDrift.ts` since PR #1b — wiring's
   `appRealtimeDeviceReconcileRuntime.ts` consults that predicate before
   scheduling a planner reapply. The trigger
   (`scheduleAppRealtimeDeviceReconcile`) stays in wiring. No drift conditions
   changed; only the location of the post-translation event emitter moved. The
   transport-side control-relevance boolean stays in transport as a
   snapshot-vs-snapshot change-significance filter — it is not
   drift-against-plan-intent.

   Superseded in part by the drift/reconcile layering train (2026-08-06): the
   wiring layer no longer consults a drift predicate at all, and the trigger
   requests a plan REBUILD rather than a reapply. The boolean is now
   `observedControlStateChanged`. Superseded again 2026-08-20: there is no
   device-event trigger at all — a whole-home meter reading is what rebuilds, and
   `appRealtimeDeviceReconcileRuntime.ts` is gone. See `lib/plan/planRebuildTrigger.ts`,
   root `AGENTS.md` § Control Flow, and `README.md` in this directory.)

   Closed 2026-09-13: the fallback is deleted and this step is fully shipped.
   `observedStateDispatcher` and the `options` object that carries it are both
   required, `DeviceTransport` no longer extends `EventEmitter`, the three
   `this.emit(...)` else-branches are gone, and neither legacy event name is
   exported from `lib/device/deviceTransport.ts`. Observer's
   `ObservedStateEmitter` is now the only declaration of those strings and the
   only surface the events travel on — a reader of `DeviceTransport` can no
   longer mistake a second, untyped channel for a supported mode.

   What the fallback cost to remove was never the emit-deletion: making the
   dispatcher mandatory made `options` mandatory, which put every
   `new DeviceTransport(` site in specs into the blast radius. That was absorbed
   by `test/helpers/deviceTransportHarness.ts`, which constructs a transport with
   an observer-owned emitter injected and hands back `onObservedState` and
   `onObservedControlState` subscription helpers keyed off the transport itself —
   so migrating a spec is a textual swap at the call, not a rewrite of its setup.

   One divergence surfaced while doing it, and the guard meant to prevent it
   turned out to be two-thirds decorative. Transport mirrors observer's
   dispatcher type by hand (the cruiser blocks the import in both directions),
   and its copy declared `externalTemperatureAdjusted` optional while observer's
   had always been required and `asDispatcher` had always supplied it. The
   compile-time parity guard in `test/unit/observerObservedStateEvents.test.ts`
   asserted parity member by member, so a member nobody listed was a member
   nobody checked — and adding an assertion for this one did not help either,
   because a naked type parameter on the left of `extends` DISTRIBUTES over a
   union: an optional member is `F | undefined`, the check evaluates to
   `true | false` — that is, `boolean` — and `[true, true]` is assignable to
   `[true, boolean]`. The assertion passed on precisely the divergence it named.
   The guard is now a single `[A] extends [B]`-shaped assertion over the WHOLE
   dispatcher types: tuple-wrapped so nothing distributes, and whole-type so a
   member added to one side alone fails too, which no per-member scheme can see.
   Verified by probe — re-optionalizing the member, adding a member to one side,
   and changing one member's parameter type each fail the typecheck.

   The mirror itself has since gone, and the guard with it: the dispatcher and
   event shapes are declared once in `lib/ports/observedStateEvents.ts`, which
   both layers may import, so there is no second copy left to drift.

## Secondary cleanups surfaced during review

These are not strictly part of the split but block it in subtle ways:

- ~~`lib/device/steppedLoadSyntheticCapabilities.ts` is imported by
  `lib/executor/steppedLoadExecutor.ts:29`. Synthetic capability IDs are a
  contract, not transport — move to `packages/contracts/src/` so the executor
  doesn't strand when transport moves.~~ Shipped in PR #2: file moved to
  `packages/shared-domain/src/steppedLoadSyntheticCapabilities.ts` (not
  `packages/contracts/src/`; the latter is pruned from the Homey runtime
  build, which would have broken the value imports of
  `PELS_TARGET_STEP_CAPABILITY_ID` etc.). `SteppedLoadStepRequestResult` /
  `SteppedLoadStepRequestTransport` types moved with it; they have since
  moved to the backend port `lib/ports/steppedLoadWrite.ts`, since no
  browser code reads them.
- ~~`lib/device/stateOfCharge.ts` is consumed by both `managerRealtimeHandlers.ts`
  and `managerObservation.ts` (now under `lib/device/transport/`) plus
  `manager.ts` and `managerRuntime.ts` (which stay in `lib/device/`).~~
  Shipped in PR #3: file moved to `lib/device/transport/stateOfCharge.ts`.
  All current consumers are transport-side or in the renamed
  `deviceTransport.ts` / `managerRuntime.ts`, so the move converts the
  previous back-edge into a clean intra-transport import. Extracting the
  structural `DeviceCapabilityMap` and `FlowReportedCapabilities*` type
  deps to a neutral location is deferred to a follow-up cleanup (no PR #
  assigned).
- `lib/device/devicePowerCalibrationStore.ts` straddles the boundary. Decision:
  it stays in `lib/device/` (calibration enrichment happens at parse time, before
  the snapshot reaches observer). Observer reads enriched snapshots; it never
  imports calibration directly. PR #2 verified the only consumer is `app.ts`
  (wiring); PR #3 reconfirmed during the rename. Only app wiring imports it
  (`app.ts`, `lib/app/appContext.ts`, `setup/appRuntimeApi.ts`,
  `setup/appInit/wireDeviceTransport.ts`), so it stays put.

## Reconciled with other notes

Resolved when the train landed: `notes/state-management/README.md` and
`docs/architecture.md` were updated to describe transport as the SDK-leaf that
produces normalized snapshots and observer as the state-store peer (the
`DeviceManager` → `DeviceTransport` rename is reflected throughout). No
outstanding cross-note revisions remain.
