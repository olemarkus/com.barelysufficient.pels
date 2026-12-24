# State Management Notes

> The agent-facing invariants digest for this subsystem lives next to the code in
> `lib/device/AGENTS.md` (with the quiescence rules in `lib/observer/AGENTS.md`); these notes are
> the design-of-record behind it.

This note is for contributors working on runtime state, drift handling, snapshot refresh, and post-actuation behavior.

The core problem is simple:

- PELS has multiple overlapping views of device state
- those views arrive with different latency and reliability
- Homey can return older data after a newer local write or realtime update
- if PELS treats "requested" state as "observed" state, control becomes dishonest

This document exists to keep those distinctions explicit.

## Main Rule

PELS must keep these concepts separate:

- `planned` state: what the current plan wants
- `commanded` state: what PELS most recently asked Homey/device to do
- `observed` state: what trusted telemetry most recently says the device is doing
- `effective planning` state: what the producer resolves as the planner's input right now — a
  conservative still-on/still-high figure the planner reads as given
- `pending` state: requested but not yet confirmed

Most bugs in this area come from collapsing two of those into one.

Planner/device snapshot contributor rule:

- `reason` on a finalized plan device is a structured planner contract, not display prose
- planner/runtime logic may branch on `reason.code`
- `lib/plan` resolves UI/log wording into the required `DeviceStatus` read model;
  wording is presentation, not planner state
- finalized plan devices should always carry a `reason.code`; missing reason is a contract bug,
  and legacy snapshot reads should normalize older payloads at the boundary

## Stepped-Load Step Semantics

Stepped loads need the same separation, but for step identity rather than only binary on/off state.

Use these meanings consistently at their owning layer:

- observed step: trusted step telemetry from native reporting or admitted flow feedback.
- target step: the step PELS currently wants. This is planner/runtime intent.
- planning assumption: a conservative fallback, resolved by the producer, used only to keep
  planning possible when no observed step exists.
- restore preparation: explicit evidence that the device is already at the pre-restore step.

Internally, stepped-load feedback and intent use synthetic PELS capability IDs:

- `pels_measure_step`: observed stepped-load position, surfaced as `reportedStepId`.
- `pels_target_step`: requested stepped-load position, surfaced as `desiredStepId`.

These IDs are internal capability-shaped contracts. They are not Homey-declared device
capabilities unless a future change intentionally exposes them.

The planner consumes the producer-resolved `selectedStepId` directly. The producer
chooses the admitted `reportedStepId` or the ladder's lowest active planning fallback.
The planner does not reconstruct observation, intent, or restore-preparation state.
For restore preparation it compares the admitted `reportedStepId` with the requested
pre-restore rung; a planning fallback is never confirmation.

What was removed (2026-09-03) and must not come back: a second restore-preparation source
(`suppressed_flow`) admitted only when its observation was younger than a `maxAgeMs` policy. That
age test was the one real freshness call inside `lib/plan`, and it was unreachable — no production
caller ever passed the policy, so only unit tests constructed it. A reported step prepares restore
however long ago it arrived; the planner has no clock to weigh an observation by, and a Homey
driver only republishes on CHANGE, so an old stamp means "unchanged", not "unknown".

Layer ownership:

- `lib/device` chooses the usable control ladder with runtime configuration and admits native or
  Flow step feedback against that chosen ladder. Picker suggestions are not runtime control.
- `lib/observer` retains accepted observation truth. A missing or malformed external read does
  not clear the last accepted report; silence means unchanged, not unknown.
- `lib/planInput` purely composes that configuration, accepted observation, and executor command
  state into planner input. Its `decorateSnapshotWithDeviceControl` reads command stores; it does
  not confirm commands, expire latches, or prune sessions.
- `lib/plan` decides desired state and consumes the producer-resolved planning step. Its private
  helpers do not own device admission or configuration resolution.
- `lib/executor` owns requested-step execution, pending/retry state, and explicit command
  settlement. Materialization comes from admitted reported evidence, never a planning fallback.
- `PlanExecutor.getDeviceExecutionStates(plan)` is a read-only comparison of executable intent,
  accepted observations, and command stores. It does not settle stores or issue commands.
- `lib/plan` combines those execution conclusions with the committed decision and display
  measurements into `DeviceStatus`. Settings UI and overview logs use this same resolved status;
  the UI wire excludes raw binary/step state, target intent, pending commands, and planner reasons.
  Consumers render status instead of reconstructing it from runtime facts.
- An observation may refresh presentation without rebuilding or reapplying the plan. Preserve the
  committed decision and its generation timestamp; meter readings trigger the next decision.

Executor boundary:

- Planner decisions are projected into `ExecutionPlan` intent (`lib/planContract/executionPlan.ts`). Only the planning/admission step
  needs observed current state and desired future state together. Execution reads current state from
  `ExecutableObservedDeviceState`, not from planner output carried into execution.
- `lib/plan` owns desired state, planner reasons, and admission decisions. A finalized plan should
  say what state PELS wants for each device; it should not encode whether the command is native,
  flow-backed, or otherwise transported.
- `DeviceTransport` translates device observations and owns device-specific actuation transport;
  Observer retains accepted current truth. Native binary/stepped capabilities, Flow requests,
  synthetic capability reporting, and Homey write details belong behind the transport boundary.
  Plan/executor carry semantic commands only.
- `lib/executor` owns desired-state execution: compare observed current state with desired state,
  issue semantic requests through `lib/actuator/`, and handle pending, retry, wait, skip, and
  materialization behavior. The actuator is the sole managed-device write seam into transport.
- `ExecutionPlan` (`lib/planContract/executionPlan.ts`) is the executor-facing decision set. Its
  entries carry `PlannedDeviceCommands`, not broad `DevicePlanDevice` wrappers and not current
  observed state.
- Executable intents should be commandable, not partially inferred planner snapshots. For example,
  a stepped `set_step` intent should carry a concrete requested step or be represented as
  non-executable / blocked before it reaches drift or dispatch code.
- `ExecutableObservedDeviceState` is the executor-facing observed state, one per device. One builder
  (`buildExecutableObservedDeviceState`) makes it from accepted Observer records joined with device
  configuration, not planner-carried current fields.
- Executor dispatch reconciles `PlannedDeviceCommands` with `ExecutableObservedDeviceState`.
  Re-reading observer state after awaited work is valid; carrying old current fields forward in
  executable intent is not.
- Binary command de-duplication compares intent with one strict command-equivalence bit
  (`resolveBinaryCommandCurrentOn`). For ordinary binary devices this is the observed binary state.
  For EV chargers it is observed charging activity OR the producer-resolved
  `evCharging=true` control bit: a connected charger whose charge control is already enabled
  does not need repeated ON commands merely because the car is not accepting charge, while
  observed charging still counts as on if the raw control read lags. This projection does not
  reinterpret `evcharger_charging_state`; transport/session/UI retain the separate plugged-in,
  charging, and paused states. An opposite pending command always wins over the equality skip so a
  newer intent can supersede work that may still materialize.
- Restoring a binary-capable stepped load is one executor-owned ordered operation: issue binary ON,
  then immediately reassert the planner's desired step in the same cycle. The executor does this
  even when that step was already reported while off, because activation may reset a device-side
  limit. A short executor-owned activation cursor suppresses duplicate binary ON writes from a
  delayed OFF echo while still allowing a contradictory step report to be reconciled.
- Drift detection runs in the rebuild's executor apply phase (`lib/executor/planExecutionDrift.ts`
  and `lib/executor/executorConvergence.ts`) using the executor-facing intent/observed split. Pending
  binary commands suppress drift only when their requested value matches the expected binary
  state. The transport-side `observedControlStateChanged` boolean is a snapshot-vs-snapshot change
  filter ("did this realtime event mutate a control-relevant capability?") — a FACT about the
  observation, not drift-against-plan-intent and not an instruction to the planner. It was called
  `shouldReconcilePlan`, which read as a producer naming a plan operation; the producer knows which
  capabilities are control-relevant, and nothing more.
- Realtime event flow (post-PR #5 of the observer/transport split): transport translates the
  raw Homey event, observer's emitter fans out the typed `OBSERVED_STATE_CHANGED_EVENT` /
  `OBSERVED_CONTROL_STATE_CHANGED_EVENT` events, plus `OBSERVED_STATE_REFRESH_EVENT` once per
  full snapshot refresh (`lib/observer/observedStateEvents.ts`; via a dispatcher callback injected into transport at
  construction time so transport never imports observer), and wiring (`setup/`) updates observed
  state, the external-off hold, and the rebuild suppression latches. See
  `notes/state-management/observer-transport-split.md`.

  **Wiring requests no plan rebuild for an observation.** It once compared the device against the
  committed plan and asked `PlanService` to re-apply it, which caused a hard-cap breach in
  production (inc_26449fb9); consulting a planner comparison from `setup/` was the second of the
  three layering inversions behind it. Replacing the re-assert with a full re-decide fixed the
  inversion but left the device event as the TRIGGER for a capacity decision — and a rebuild driven
  by a device event runs against a whole-home reading taken before the change. A meter reading is
  the trigger now (root `AGENTS.md` § Control Flow); the observation reaches the planner as state,
  in the reading that carries it.

  What an observation may still do is clear the rebuild suppressions
  (`PlanRebuildThrottle.onObservation`, `lib/plan/rebuildScheduler/throttle.ts`), so the reading already on its way is not
  throttled away by an "unactionable" verdict about a house that has since changed. That changes
  whether the next reading decides, never what it decides from.
- Transitional stepped-load action adapters may still use planner-effective step fields as command
  baselines, such as a previous step id for request metadata. Materialization and binary restore
  readiness must still come from reported/admitted snapshot evidence.
- Behavioral cleanups, including the stepped-load non-executable hold model, should stay separate
  from move-only or projection-only PRs.

Flow-reported step feedback is admitted as observed truth on the same terms as native step
telemetry, including a non-off step reported while `currentOn=false`. **Superseded 2026-07-25:**
that report used to be suppressed at the app/snapshot boundary, on the theory that a non-off step
could not be real while the device was off. It can: devices change their own step while paused (an
Easee charger reverts its temporary charging limit on every charging-session start), and the report
also lands during the 17-37 s window between PELS writing the binary on and the on-echo arriving, so
suppression left the planner modelling a 6 A charger that was drawing 32 A. The binary axis still
owns the on/off fold (`resolveCurrentOn` is `!(binaryOff || steppedOff)`), so a non-off observed
step never resurrects an off device. See `snapshot-decomposition.md` for the disjointness argument
that keeps this clear of the stepped shed-release dispatch path.

Pending binary confirmation is observer-owned and keyed only by device plus desired on/off state.
The planner and executor never receive capability identifiers or EV-specific settlement state.
Transport privately translates semantic commands to native capabilities or Flow cards; accepted
dispatch records intent but does not alter observed truth. Normalized snapshot/realtime telemetry
confirms the command within the device's confirmation window: learned from how fast Homey answers its writes, else the fixed 90 s (`CONTROL_COMMAND_CONFIRMATION_MS`; see `observer-transport-split.md`). The injected
`observedStateDispatcher` handles post-translation event fan-out without a static transport-to-observer import.

Internal compatibility fields keep distinct meanings; they are not settings-UI wire fields:

- `selectedStepId`: planner-effective current step. This may be reported or inferred.
- `desiredStepId`: on the planner input, the step the device was last commanded to; on the plan
  device, the step this plan decided it should be on (the one field the executor and its Flow
  step feedback read).

The retired `actualStepId` / `assumedStepId` / `actualStepSource` trio is not a source of runtime
truth. Normalize older persisted payloads at their boundary rather than restoring these fields.

Contributor rules:

- planner/runtime restore decisions must not treat `selectedStepId` as proof of preparation;
  materialization and restore readiness use admitted reported evidence at the executor boundary
- fallback lowest-active-step assumptions are planning inputs only, never restore proof
- the planner consumes the producer's best available effective/planning step and does not weigh
  its provenance; trust/provenance belongs at the observer boundary and the executor restore gate
- a just-issued pre-restore step command is pending intent, not preparation proof for the same
  executor pass
- restore preparation must come from explicit admitted reported evidence; do not add a second
  suppressed-flow source or an observation-age policy
- the backend status producer uses observed reported evidence for a confirmed step; without a
  report, it must not infer a human-facing step from measured power or a planning fallback
- `DeviceStatus` may explain pending intent, but must not display fallback or preparation as
  reported truth; the UI receives the resolved wording and rail, not raw step evidence
- planner logic should reason from actual measured power directly when it needs live load
- do not use the planning-effective `selectedStepId` as human-facing observed truth

### One-shot initialization of an unknown running step

An active stepped device can start a runtime session without any reported step. In that cold-unknown
case, execution requests the lowest active step once before applying a higher planned target. A
transport-accepted initialization creates an in-memory command-axis latch for that on-session:

- the conservative lowest-step fallback remains the effective planning state
- the latch is not `reportedStepId`, materialization, restore preparation, command success, or
  pending/retry state
- the Overview therefore continues to show `Level unknown` until real feedback arrives
- a later planned step change uses the ordinary confirmation and retry lifecycle
- observed off, a changed lowest configured step, or app restart clears/recreates the premise

This is a deliberate optimistic execution policy, not a weakening of observed-state truth. It
prevents an unknown fallback from suppressing the first step request while avoiding a confirmation
retry loop for the idempotent lowest-step initialization.

A device that prepares its native limit before starting can also lose its accepted
target while it is running. Under a hold or a decided step shed, measured draw
above the lowest active level authorizes preparation of that lower limit. This
is a downward command, not a reported level or permission to start. Dispatch
rechecks the current observation and refuses it after an off report or when draw
has fallen to that level. Preparation remains executable when the planning
fallback already names the lowest level or an earlier command exists.

## Generic Device-State Assumptions

These rules are intentionally generic. They apply across vendors, transports, and device models.

PELS should reason only from formal PELS concepts such as:

- observed binary state
- observed target / selected step
- measured power
- planner intent
- local writes
- pending confirmation windows
- estimated power when telemetry is missing or contradictory

PELS should not let vendor-specific diagnostic fields become a source of truth unless those fields
are explicitly part of the formal device model.

Contributor rule:

- use vendor-specific details to explain weird logs to humans
- do not let vendor-specific capability quirks shape generic planner truth rules unless the
  capability is formally modeled

### Binary confirmation is not full convergence

A device can confirm `onoff=true` or `onoff=false` before the rest of its state has converged.

Keep these separate:

- binary state confirmed
- measured power converged
- final device behavior converged

Do not assume binary confirmation means full convergence.

### Restore success is not defined by power shape

PELS restore intent is established by the write path:

- `onoff=true` for binary restores
- a higher target/step for target-based restores

Power telemetry is still useful after that, but only as advisory evidence for headroom and
diagnostics.

Contributor rules:

- do not treat a later tracked power drop by itself as proof that a restore failed
- use reconcile / observed device-state disagreement for "PELS wanted on, device is not on"
- keep normal device duty cycling out of penalty-bearing restore-failure paths

### Measured power may lag state transitions

A device may expose a new binary state quickly while measured power or final behavior still lags.

Do not assume fresh power simply because the command or binary state already changed.

### Local writes are provisional, not proof

Local writes are strong evidence that PELS requested a change.
They are not proof that the device has already converged.

Treat a local write as:

- requested state change
- provisional transition
- awaiting observed confirmation

Activation-backoff rule:

- do not treat tracked power shape by itself as proof that a restore succeeded or failed
- do not treat planner-driven sheds as failed activations
- use explicit device-state contradiction for settlement, drift detection, actuator retry, and
  reconcile
- only tight recent-restore overshoot attribution should create restore-blocking setback state

### Observation paths can disagree temporarily

Different observation paths may briefly disagree:

- one path says on, another still says off
- measured power is non-zero while another state field still looks stale
- state looks updated while power lags
- power looks updated while state lags

Assume this can happen for any managed device, not just one vendor or model.

### Fallback estimates are planning inputs, not measured truth

Fallback estimates are necessary for planning when telemetry is missing or contradictory.

Keep the distinction explicit:

- measured power is telemetry
- estimated power is a planning assumption

### Fresh observed state should eventually win

Even with laggy or contradictory telemetry, fresher trusted observations must eventually replace
older local-write assumptions, older snapshot assumptions, and older fallback estimates.

### Reconciliation-only tracked transitions are not restore proof

Tracked power transitions seen during startup, snapshot refresh, or other reconciliation are useful
diagnostics, but they are not by themselves proof that PELS restored a device.

Contributor rule:

- do not let reconciliation-only or inferred tracked rises open penalty-bearing activation attempts
- restore-blocking backoff must start from trusted restore actuation, not from snapshot churn

## Data Sources

### 1. Local command/write path

Examples:

- `setCapabilityValue(...)`
- pending binary/target/step command state
- local "just wrote this" timestamps

Use it for:

- recording intent
- suppressing immediate false drift after our own command
- tracking pending confirmation windows
- retry/backoff decisions

Do not use it as:

- proof that the device has already changed
- proof that Homey's next full snapshot is fresh
- proof that power draw has already changed

Reliability:

- very reliable for "PELS requested X"
- not reliable for "device is now X"

Known failure mode:

- optimistic local writes make devices appear restored before telemetry confirms them

### 2. Realtime device updates

Examples:

- `device.update`
- capability change payloads from Homey

Use it for:

- freshest observed state for the changed capability
- fast drift detection
- clearing pending state when the update is trustworthy and matches the requested result

A `device.update` carries the whole device. The device-read contract
(`lib/device/transport/deviceReadContract.ts`) validates each capability
independently, before and after vendor conversion. A null, malformed, missing,
or undated field rejects only that field; valid siblings still update. A
rejected binary control field such as `onoff` removes the binary facet even
when a previous value was accepted. Its declaration, descriptor, or old value
must not force binary admission. Other observation fields keep their last
accepted value and original timestamp according to their owner's policy, or
are withheld when none exists; no value or timestamp is invented.

The device owner then applies its admission gates to the remaining semantic
facets. Healthy facets remain usable; if all gates fail, the device is omitted
rather than represented by a blank unsupported row. A rejected native-limit
reading preserves independently usable native-control metadata and range, so
it cannot turn a stepped charger into a binary-only start at an unknown limit.
That metadata is neither an observed value nor binary authority. The write
owner gates start prerequisites. A payload without a usable identity or
capability list is dropped at the SDK parse (`parseHomeyDevicePayload`), which
also normalizes Homey's older `driverUri` and local `driverId` shape.
Per-capability events (`homey:device:{id}`) carry one capability by design and
are their own, narrower read.

Homey's capability event for a write carries the transaction id its writer
supplied. PELS sends its own with every capability write, so the transport
recognises the echo of PELS's write exactly however late it comes
(`lib/device/transport/ownCapabilityWrites.ts`); Homey answers a write only once
the driver's listener returns, which takes tens of seconds for some cloud
drivers. Any other event is not PELS's, including a device report of the value
PELS just wrote. Homey does not say who else wrote a value: a write without an
id and the driver's own reports get random ids. A driver that sets a value the
capability already holds produces no event and leaves `lastUpdated` alone.

The echo of a switch or setpoint write confirms it (`echoSettlesWrite`): Homey
sends it once it holds the value, which is what a read would return then. The
read after a command (`SnapshotRefreshScheduler.schedulePostActuationRefresh`)
therefore runs only for what no echo settled: a command a Flow card or a battery
app carried out, a write a vendor adapter routed to another capability or
device, and a write Homey answered without an echo.

Do not assume:

- unchanged fields in the event are fresh
- event ordering is perfect relative to local writes and snapshot refreshes

Reliability:

- usually the freshest source for the specific capability that changed
- can still race with local writes or later stale refreshes

Known failure modes:

- a later snapshot refresh can overwrite fresher realtime state
- cloud/laggy devices may emit confirmation much later than local devices

### 3. Full snapshot refresh

Examples:

- device list refresh
- refresh of `latestTargetSnapshot`

Use it for:

- broad state reconstruction
- capabilities not covered by a recent realtime event
- availability, metadata, and full-device shape

Do not assume:

- a full fetch is newer than a recent local write
- a full fetch is newer than a recent realtime event for every field

Reliability:

- broadest coverage
- not necessarily freshest per field

Known failure modes:

- stale Homey snapshot overwrites a fresher local write or realtime observation
- planner starts reasoning from rolled-back state

### 4. Measured power telemetry

Examples:

- `measure_power`
- `meter_power`
- Homey live energy `values.W`
- whole-home power samples

Use it for:

- actual load attribution
- headroom safety
- detecting whether a supposedly restored device is probably already drawing load

Do not use it as:

- direct proof of binary/onoff state
- direct proof of selected stepped-load state

Reliability:

- strongest source for "power is being drawn"
- weaker for "which exact device state caused it"

Known failure modes:

- power arrives later than the command
- whole-home power is authoritative for safety, but not for exact per-device attribution

### 5. Static config / estimated power

Examples:

- `settings.load`
- expected power override
- stepped-load planning power

Use it for:

- restore planning
- conservative budgeting
- candidate ordering when measured power is absent

Do not use it as:

- observed live power
- proof that a command has taken effect

Reliability:

- useful for planning
- not telemetry

## Trust Order By Question

### "What did PELS ask for?"

Trust:

1. local command state
2. pending command records

### "What is the freshest observed capability value?"

Trust:

1. recent realtime capability update
2. recent full snapshot
3. otherwise unknown/stale

Local write intent does not answer this question.

### "What is the planner handed?"

The producer resolves this before the plan build; the planner applies no trust rule of its own:

- for restore/upward movement, the producer's admission bits already account for a requested,
  unconfirmed command
- for shed/downward movement, the producer hands over the conservative still-high/still-on figure
- for hard-cap safety, whole-home power outranks per-device attribution, and `lib/power` answers
  with it

### "Did the command succeed?"

Trust:

1. confirming telemetry
2. timeout expiry means "unknown/failed to confirm", not "confirmed"

Local write alone is not success.

## Observed Homey Challenges

These are the recurring patterns behind the open problem areas listed at the
end of this note.

### Homey can be stale in both directions

- A device may already have changed, while Homey still reports the old state
- A later full refresh may also be older than a recent local write or realtime event

This is why "just compare live vs plan" is too naive.

### A per-capability event is fresh for its one capability

A realtime `onoff` capability event may be newer than the snapshot for `onoff`, while the target temperature or power field is still only known from the last full read. (A `device.update` carries the whole device, with fields validated independently before admission — see § 2.)

### Snapshot refresh is broad but can roll state backward

A full fetch can improve coverage while still being older for one or two important fields.

### Power is authoritative for safety, not attribution

Whole-home metering protects against hard-cap overshoot even if PELS misattributes which device changed.
That lowers the severity of some attribution bugs, but it does not make them harmless for restore order, drift reasoning, or user-visible diagnostics.

### Slow/cloud devices need a generous confirmation window

A device can take tens of seconds before trusted telemetry reflects a command.
During that window, PELS should:

- remember the request
- avoid claiming confirmation early
- avoid declaring drift too early
- avoid retry loops caused by a too-short pending timeout

## Practical Rules For Convergence Work

There is one lane: a fresh decision triggers a plan REBUILD, and the rebuild actuates when the
executor still has work outstanding against the plan it just built. In a metered home a whole-home
meter reading is the normal trigger; in Main price-only mode price changes, price settings and the
Smart task clock trigger it (`PLAN_REBUILD_TRIGGERS`, `lib/plan/planRebuildTrigger.ts`). The executor has no
clock of its own — `applyPlanActions` is reachable only from `maybeApplyPlanChanges` — so every
executor tick IS a rebuild. The old second lane, re-applying the committed plan without re-deciding
it, is gone (see inc_26449fb9 above).

When changing convergence logic, prefer these rules:

1. Convergence compares observed state against the plan's intended state, not against the last
   stored snapshot value.
2. Realtime updates must update the observed view before convergence evaluation reads that field.
3. An observation is a planner INPUT, not an actuation trigger and not a rebuild trigger. If a
   device moved, the next reading re-plans with it; do not re-assert, and do not re-plan off the
   device event either — that decides a capacity question from a reading that never saw the change.
   The planner is entitled to answer "leave it where it landed and shed something else", and a
   re-assert can never reach that answer.
4. Logs should distinguish:
   - observed transition
   - planned target
   - commanded/pending target
5. If an equivalent command is already pending, suppress the duplicate. Retry suppression and
   cooldown stamping are unconditional — there is no mode or flag that exempts a write, because the
   exemption is what let a re-assert outrun the planner's admission gate.

## Practical Rules For Refresh Merging

When merging snapshot refreshes with local/runtime state:

1. Never let an older full fetch erase a fresher local or realtime observation without evidence it is newer.
2. Preserve pending command state until confirmation or timeout.
3. Treat "no confirmation yet" as pending/unknown, not success.
4. Keep `measure_power`-derived observations separate from estimated/planning power.

## Flow-Reported Observations

Flow-backed reports are observed state, not commanded state.

Rules:

1. Store flow-backed values under the real canonical capability ids such as `onoff`,
   `measure_power`, `evcharger_charging`, and `evcharger_charging_state`.
2. Apply flow-backed values as an overlay during parse/snapshot building; do not introduce a
   parallel device model.
3. Treat flow-backed values as freshness-bearing observed state for snapshot admission and live
   status, but not as proof that PELS issued a command.
4. Do not infer binary or EV charging state from flow-reported power alone.

## Open Problem Areas

This note does not solve the implementation by itself. The active backlog still includes:

- binary pending confirmation semantics
- same-value refresh-cycle freshness stamping
- conservative downward stepped-load semantics
- provisional post-command state for laggy devices
- binary drift/reconcile consistency
- explicit source-of-truth logging for stepped devices
