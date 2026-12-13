# Executor Layer

`lib/executor/` owns command execution, pending and retry state, and confirmation that a requested state materialized. The planner decides desired state; the executor reads that decision plus observer truth and converges the device through `lib/actuator/`.

## Decision boundary

- The plan's `plannedShedTargetKind` names the selected end state (`binary_off`, `step`, or `target_value`). A configured `turn_off` behavior is only the deepest floor the planner may choose; the current plan may leave a stepped device running at an intermediate rung. Binary shed dispatch consumes the selected end state and must not re-read shed policy.
- The ordinary `shed_release` and lifecycle fallback lanes consume resolved postures. The planner selects the idle-task axis and target before execution; the executor never reads shed policy.
- Consume the planner-emitted `ExecutionPlan` from `lib/planContract/`. The planner selects commands and qualifies stable work; execution attaches current command sessions and accepted observations. Keep planner admission, UI wording, snapshot serialization, and raw planning inputs out of this layer.

## Convergence

- The live side comes from Observer and executor-owned in-flight stores, never from a plan with old observations merged onto it. An unseen device is skipped, not assumed converged. Compare against the observation revision captured before the awaited build; if it changed during the build, decline actuation and let a fresh decision run.
- `hasPlanExecutionDriftAgainstIntent` is the actuation predicate, run against the plan the rebuild just built. There is no plan-to-plan settle comparison: the published plan is never refreshed by merging device inputs onto it.
- There is one actuation lane. Do not revive a reconcile mode that bypasses retry suppression or cooldowns, and do not add executor-side pacing that silently drops a planner decision. Skip a write for the write's own facts: already matching state, unreachable device, an equivalent command in flight, or the same value the device just reported away from (the contest back-off below). The post-activation `force: stepRestore.wroteBinary` is a narrow exception because activation may reset a device's step limit.
- `ControlContestRecord` (`controlContest.ts`) counts settings that do not keep what PELS sets: a command sent again after the device reported another value. Every send on the target, binary and step axes reports to it, as do the device's own reports (transport's `controlReported` for the switch and setpoint, the stepped command store for the level) and every stepped command session that ends; a retry with no report in between never counts. It blames no one, since Homey does not say who set a value. It also paces the fight: before re-sending a value the device reported away from, every axis asks `reassertHoldUntilMs` (`contestedReassertHold.ts`) and waits on `CONTESTED_REASSERT_DELAYS_MS`, longer for each re-send undone in a row. The unconfirmed-write ladders start over on every confirmation, so they cannot do this. A new write path reports its sends there and checks the hold.
- `ExecutableObservedDeviceState.observedBinaryAxis` is the raw on/off handle; `observedEffectiveOn` is the producer fold of binary and stepped axes. Use the field that answers the question at hand; do not merge them into one ambiguous state.
- `lib/executor/` must not import `lib/plan/`, including types and re-exports. `npm run executor:plan-edge` enforces zero imports and prevents neutral contracts from importing runtime owners. `ExecutionState` owns actuation history and pending command backing; planner feedback uses the narrow `PlannerExecutionFeedback` port. A historical `stepBaseline` is not a current observation.

Timing details are in `notes/state-management/actuation-clocks-and-settle.md`.
