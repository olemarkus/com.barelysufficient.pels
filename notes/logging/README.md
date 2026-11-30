# Structured Logging Notes

> Status note: this document is still the logging policy reference, but the event inventory below
> is now a representative high-value slice rather than an exhaustive list. The codebase currently
> emits additional structured events beyond the ones enumerated here.

This note is for contributors changing runtime logging.

## Policy

- Runtime and operational logs are structured.
- Runtime events use stable fields rather than prose-only messages. Overview events also record
  the resolved UI/status wording in those fields so logs match the presentation.
- Debug-topic flags gate whether debug-level logging is emitted, not whether logs are structured.

## Legacy logging is banned

You cannot tell from a logging call site whether the line reaches the owner. Three receivers spell
`.debug(...)` identically and behave differently:

| Receiver | What actually happens |
|---|---|
| A pino module logger — `getLogger(module)` / `getStructuredLogger(component)` | **Dark.** The root is created at `info` and these children inherit it, so the line is never written. |
| The injected SDK `Logger` (`lib/utils/types.ts`), formerly wired to `ctx.logDebug('devices', …)` | Emitted as topic-gated **prose** (a printed object, not JSON) with no `event` field to filter, count or alert on. Its `debug` is gone since the device lane moved to `getDebugEmitter('devices', 'devices')`. |
| A hand-rolled `.child({component}, {level:'debug'})` | Emits correctly — it is `getDebugEmitter` rewritten by hand, free to drift from it. |

So all three are refused in runtime code (`app.ts`, `api.ts`, `lib/**`, `setup/**`, `flowCards/**`,
`drivers/**`) by `npm run logging:no-legacy`, which runs in `ci:checks`. The ban is not the claim
that every `.debug()` is invisible — it is that the reader cannot tell which kind they are looking
at, and one kind is invisible.

| Also banned | Why | Use instead |
|---|---|---|
| `logDebug(topic, '…')`, `this.log('…')` | Prose through the Homey SDK: no `event` field. | `getLogger(module).info({ event, … })` |
| `logger[level](…)` with a computed level | The call site does not say whether the line is visible, and one live instance resolves to a dark `debug`. | spell the level out |
| `console.*` | Bypasses the Homey destination, so it never reaches the app log at all. | any of the above |

The dark case is not hypothetical, and the cost is measured. Four events listed under "Current
Structured Events" below — `target_command_skipped`, `restore_command_skipped`,
`binary_command_skipped`, `stepped_load_command_skipped` — were emitted through a pino module logger
and appeared **zero** times in a production log carrying tens of thousands of debug lines, while
their neighbours on the same code paths were busy. They are the executor's "why was this device not
commanded?" events, the first thing anyone reaches for when a device will not respond. They now
resolve `getDebugEmitter('executor', 'plan')` and arrive with the `plan` topic the owner already
enables to read shed and restore decisions. Converting a working topic-gated emit onto that path DELETES the line, and that has
shipped: PR #2252 moved `fetchZoneTree` and silently lost `zone_tree_fetch_failed` /
`zone_tree_fetched`. `lib/device/transport/managerZones.ts` now emits them through
`getDebugEmitter('devices', 'devices')`, which keeps them on the topic the owner enables and makes
them JSON with an `event` field, and its own comment says why it is not a module logger.

Every runtime file is clean, so the guard allows no site at all. The app-API wrapper's pre-logger
boot `console.error` (`setup/api/defineRoutes.ts`) is the one exemption, by name in the guard.

## Current Model

- Root logger is created in `app.ts` with `createRootLogger(createHomeyDestination(...))` and
  registered process-wide with `setRootLogger(...)`.
- Modules obtain a scoped child via `getLogger('<module-name>')` from `lib/logging/logger.ts`.
  The child inherits the root's ALS mixin (so `rebuildId` and other `runWithContext` values
  land on every line) and adds a stable `module` binding for filtering.
- Prefer `getLogger(module)` over receiving a logger through deps. Treat logging as an
  ambient capability — the ALS context is the Node-side equivalent of Go's
  `context.Context` for request-scoped values. This eliminates the deps-propagation
  problem where every layer redeclares `structuredLog?` / `debugStructured?`.
- **`getLogger(module).debug(...)` emits nothing in production.** The root runs at `info`, so a
  child that inherits its level drops every debug line. Converting a topic-gated debug event onto
  the module logger therefore deletes it: PR #2252 did this to `fetchZoneTree` and silently lost
  `zone_tree_fetch_failed` / `zone_tree_fetched`. Reserve `getLogger` for `info`/`warn`/`error`.
- A debug event goes through `getDebugEmitter(component, topic)` (`lib/logging/logger.ts`), the
  ambient counterpart to `getLogger`: it resolves a child at `level: 'debug'` against the same
  process-wide root and gates on the topic set the owner toggles, published by
  `setDebugTopics(...)` from `updateDebugLoggingEnabled`. Use it in place of a threaded
  `debugStructured` parameter: it is the same emitter, so a file that drops the parameter changes
  nothing about what it emits. Inject an emitter only where one caller must stay silent: the daily
  budget's Budget Adjust candidate is the case. Specs read a topic with
  `captureDebugTopic(topic)` (`test/utils/loggerCapture.ts`).
  `component` and `topic` are separate arguments and stay that way: `devices` events are emitted
  under `devices`, `reconcile`, and `snapshot`, and Flow-card settings events are
  `component: 'flow'` on topic `settings`.
- Skipping work that exists only to build a debug payload — a signature, a JSON dump, a derived
  summary — asks `isDebugTopicEnabled(topic)`. Do not gate that on whether an emitter was passed
  in: the wiring supplies one unconditionally and the topic check lives inside it, so a presence
  gate is always open (`planDebugDedupe.ts` carried exactly that bug).
- Transport still routes by Homey SDK log level callbacks, but payloads should remain JSON
  objects with stable field names.
- AsyncLocalStorage lives in `lib/logging/alsContext.ts`. PlanService establishes
  the owning `homeId` around every queued operation, and nested
  `withRebuildContext(...)` adds `rebuildId`. Planner and executor descendants
  therefore inherit both fields without redeclaring logging dependencies.
  Global async handoffs must use `runWithoutContext(...)` when their later work
  no longer belongs to the home/rebuild that happened to schedule it.
- `incidentId` is still attached manually by `CapacityGuard`; other important flows still lack
  automatic correlation IDs.
- Debug-level structured events follow the debug-topic model above: with the topic enabled the
  emitter's child logs at `debug`, and with it disabled nothing is written, while higher-severity
  structured events still flow through `getLogger`.

## Current Structured Events


- `plan_rebuild_completed`
- `plan_rebuild_scheduler_intent_dropped`
- `plan_rebuild_scheduler_intent_replaced`
- `binary_command_applied`
- `binary_command_skipped`
- `binary_command_failed`
- `binary_command_outcome_unknown` — the write timed out, so neither `failed`
  nor `succeeded` is true. The command stays pending and telemetry settles it.
- `target_command_applied`
- `target_command_skipped`
- `target_command_failed` — `control_request_rejected` carries Homey's HTTP
  status. `device_manager_write_failed` covers other command errors whose HTTP
  outcome is unknown.
- `target_command_outcome_unknown` — the target write timed out, with
  `targetCommandId` for joining Homey's late response to the attempt.
- `target_command_echoed_after_timeout` — Homey echoed the matching write
  transaction. The echo acknowledges the request.
- `target_command_observed_after_timeout` — an independent realtime capability
  report matched the target after the latest attempt timed out. Matching
  observations show what the device reported and do not identify who set it.
- `stepped_load_command_requested`
- `stepped_load_command_skipped`
- `stepped_load_command_failed`
- `target_power_claimed` / `target_power_claim_refused` / `target_power_claim_failed`
  — the plan's claim of a device's watt target for Homey (`target_power_mode =
  homey`): accepted, rejected by the device's app, or failed without an answer.
- `stepped_load_command_outcome_unknown` — the stepped twin of
  `binary_command_outcome_unknown`: the write was abandoned (native transport
  timeout) or the Flow trigger went unacknowledged, so the command stays pending
  and telemetry settles it. Carries `effectiveTransition`, which says which
  cooldown clock it stamped.
- `homey_request_late_response` — a request the caller abandoned was answered
  anyway. `failed_after_abandon` carries the owning app's own error body (this is
  the only place a cloud device's real failure is visible); `landed_after_abandon`
  means Homey acknowledged the request after PELS stopped waiting. In a
  temperature write, `targetCommandId` and `transactionId` identify that
  request. The HTTP response alone does not confirm the device's setpoint.
- `homey_request_late_failure` — the abandoned request never produced a response.
- `stepped_load_flow_trigger_unacknowledged` — emitted by the transport for the
  Flow half of the above. Deliberately a distinct name so one occurrence is not
  counted twice; the executor owns the `outcome_unknown` line.
- `restore_command_skipped`
- `device_snapshot_refresh_completed`
- `plan_rebuild_completed` includes `sampleGridImportCeiling` when the triggering meter sample
  had a whole-home ceiling. Its `limitKw` is the effective ceiling before the automatic margin,
  and `source` is `grid_import_limit`, `main_fuse`, or `both` when the settings tie.
- `periodic_status`
- `daily_budget_periodic_status`
- `capacity_overshoot_escalation_blocked`
- `overshoot_entered`
- `overshoot_cleared`
- `hard_cap_shortfall_detected`
- `hard_cap_shortfall_alert_triggered`
- `hard_cap_shortfall_alert_deferred`
- `hard_cap_shortfall_alert_dropped`
- `hard_cap_shortfall_alert_failed`
- `hard_cap_shortfall_sustained_alert_triggered`
- `hard_cap_shortfall_sustained_alert_ended` (`reasonCode`: `condition_cleared` |
  `incident_cleared` | `runtime_discarded` | `max_reached` | `evidence_stale`)
- `hard_cap_shortfall_sustained_alert_failed`
- `hard_cap_shortfall_recovery_started`
- `hard_cap_shortfall_recovery_reset`
- `hard_cap_shortfall_recovered`
- `price_fetch_failed`
- `budget_recomputed`
- `app_initialized`
- `startup_step_failed`
- `startup_background_task_failed`
- `device_update_processed`
- `device_snapshot_refresh_processed`
- `device_snapshot_control_state_fallback`
- `energy_live_report_received`
- `device_overview_changed`
- `device_overview_changes`
- `device_starvation_started`
- `device_starvation_paused`
- `device_starvation_resumed`
- `device_starvation_cleared`
- `device_starvation_hard_reset`

## Gaps Still Open

- The executor lane is fully observable now: the skip paths emit on the `plan` debug topic, the
  failure paths at `error` (`binary_command_failed`, `target_command_failed`,
  `stepped_load_command_failed`) and the two `*_outcome_unknown` at `warn`. UI snapshot writes,
  startup step/background-task failures, and the main price/overshoot boundary transitions are
  structured and emit. The device/transport lane is done too: its fetch, zone, EV-command,
  live-feed and power-estimate events emit as JSON on the `devices` topic, and the entry-point,
  plan/observer and domain-module sites that followed them have migrated as well.
- Correlation coverage is narrow. Rebuild context exists, but there are no automatic helpers yet
  for `incidentId`, `snapshotId`, `priceRefreshId`, or broader flow-scoped correlation.
- Event payloads are still stringly typed. There is no central event schema, but the current
  high-value events in this slice now use bounded `reasonCode` values.
- We do not yet emit compact summary snapshots at important boundaries such as startup
  completion or broader degraded-mode transitions.
- Tests cover base ALS behavior, logger bindings, and Homey forwarding, but do not yet cover
  end-to-end correlation for overshoot incidents, snapshot flows, or price refresh flows.

## Migration Priorities

- Replace remaining high-value prose runtime logs with structured event logs.
- Expand automatic ALS correlation beyond rebuilds.
- Add bounded `reasonCode` fields for important failure and fallback events.
- Emit compact boundary snapshot events only at key lifecycle points, not continuously.
- Keep child logger bindings for stable component/module fields and ALS for flow-scoped IDs.
- New modules declare `const logger = getLogger('<module-name>')` at module scope for
  `info`/`warn`/`error`, and `const emitDebug = getDebugEmitter('<component>', '<topic>')` for
  debug payloads. `logger.debug(...)` is banned — it emits nothing. Do not add `structuredLog?` /
  `debugStructured?` to deps types.

## Contributor Guidance

- Prefer stable field names over embedding meaning in a formatted message string.
- `deviceId` is the identity field in structured logs and diagnostics. `deviceName` is only a
  display label when actually known; do not rewrite a missing name to the id.
- Per-device overview wording is resolved once by `lib/plan/deviceStatusReadModel.ts` into
  `DeviceStatus`. Settings UI renders that status, and `lib/plan/deviceOverviewLog.ts` copies its
  label, power, fact, and reason text into activity history and structured transition events.
  Activity history records a row only for a change of state: a device PELS leaves on running or
  resting by itself, a figure moving inside the same sentence (a hold's length counts as one
  figure, so `Held 1 h 59 min` and `Held 2 h` are the same sentence), and a countdown wait
  (`Waiting after limiting a device`, `Waiting to resume — 270s`) never add one. A countdown wait
  carries the device's last reason and hold cause through it, and a stored row names a countdown
  wait without its countdown. The card, and the event's `cardReasonText`, keep the countdown
  (owner, 2026-10-25). Every way of waiting for power (a shortfall, other devices ahead, a new
  reading, the hour ending, a budget) is one state, so moving between them adds no row, and on a
  device PELS leaves on it is no reason at all; a step command the device never answered stays a
  reason of its own (owner, 2026-10-27). A row the device leaves within ten seconds of its start
  is replaced by the next and keeps that start (`DEVICE_ACTIVITY_SETTLE_MS`), and one back where
  it was within that time leaves none.
  Device-log and diagnostics surfaces should render those recorded fields without reconstructing
  status from raw runtime state or calling a separate overview formatter.
- Shared-domain wording helpers remain appropriate where both browser and runtime consumers need
  them. Sharing a resolved `DeviceStatus` already keeps overview UI and logs in lockstep; it does
  not require moving backend-only status decisions into shared-domain.
- Overview transition logging keeps `device_overview_changed` for single-device transitions and
  emits `device_overview_changes` when one rebuild produces multiple changed device rows. The
  batched `devices` entries should keep the same per-device fields as the single-device event.
- Plan rebuild scheduler transition logs should stay structured and rate-limited by the
  intent-kind/reason tuple so repeated coalescing does not flood debug logs.
- When adding a new event, keep payload fields machine-friendly and consistent with existing unit
  naming such as `durationMs`, `powerW`, `kWh`, and explicit IDs.
- Capacity-state summary fields should stay semantically explicit. Do not reuse one counter name
  for planned shed selection, pending shed actuation, and currently active shed devices; log
  separate counters plus `summarySource`/`summarySourceAtMs` when the source snapshot can differ.
- Every home-scoped plan, executor, status, and hard-cap incident record must
  carry the stable `homeId`; use `'main'` for the Main home. Device-feed events
  remain device-scoped unless their producer has authoritative home ownership
  at the moment it emits.
- Do not label hourly-budget-derived thresholds or margins as plain hard-cap headroom. If a field
  comes from remaining-hour budget math, say so explicitly in the field name or adjacent text, and
  reserve `hardCapHeadroomKw` for actual `limitKw - totalKw` semantics.
- Add or update tests when changing the transport, correlation context, or emitted event shape.
- If a code path currently uses prose logging only, either migrate it fully to structured events
  or leave a TODO entry explaining the remaining gap instead of adding more prose logs.
