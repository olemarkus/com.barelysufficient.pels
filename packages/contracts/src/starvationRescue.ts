// Browser-safe contract for the starvation-rescue widget. The runtime backend
// produces a `StarvationRescueDevicesPayload` (the currently-starved devices),
// and the widget reuses the deferred-objective plan-preview + create contracts
// for the bounded rescue. Type-only; imports nothing from `lib/`.

import type {
  DeferredObjectivePlanPreviewEstimate, SmartTaskCandidatePreview,
} from './deferredObjectivePlanPreview.js';
import type {
  DeferredObjectiveEvSocGoal,
  DeferredObjectiveTemperatureGoal,
} from './deferredObjectiveSettings.js';
import type { SmartTaskHomeScope } from './smartTaskHomeScope.js';

/**
 * The target PELS holds a starved device below: a thermostat's mode
 * temperature, or a charger's target battery level. Each member is the target
 * half of the matching smart-task goal, so `kind` carries the unit and a rescue
 * aims its task at this target as it stands.
 */
export type StarvationTarget =
  | Pick<DeferredObjectiveTemperatureGoal, 'kind' | 'targetTemperatureC'>
  | Pick<DeferredObjectiveEvSocGoal, 'kind' | 'targetPercent'>;

// One currently-starved device the rescue widget lists. `accumulatedMs` is the
// counted starvation duration (the widget renders it as whole minutes, rolling
// over into hours).
//
// `intendedTarget` is the device's normal target — the mode temperature or the
// charger's target battery level the rescue must drive the device to. Null
// when the last observation carried none (the rescue is then not offered).
export type StarvationRescueDevice = {
  deviceId: string;
  deviceName: string;
  accumulatedMs: number;
  intendedTarget: StarvationTarget | null;
  // Current semantic authority for the rescue action. A transient unavailable
  // Main authority keeps the diagnostic row visible while disabling rescue;
  // durable sub-home and active-source rows are omitted by the producer.
  smartTaskHomeScope: Exclude<SmartTaskHomeScope, 'sub_home' | 'source_device'>;
  // Whether the device already has a smart task (deferred objective). Such a
  // device is STILL shown in the held-back list (so the user sees it is
  // struggling), but its rescue button is suppressed — the rescue is a fresh
  // one-shot task and must never replace the device's own task; the existing task
  // is what should bring it to target. Producer-resolved.
  hasSmartTask: boolean;
};

/**
 * Why starvation cannot measure a device at all, resolved by the planner's
 * diagnostics producer (`lib/plan/planDiagnostics.ts`).
 *
 * - `no_target`: it has no target temperature or battery level.
 * - `no_battery_target`: a charger with no target battery level set.
 * - `battery_level_unknown`: a charger whose car has reported no level yet.
 */
export type StarvationUnmeasuredReason = 'no_target' | 'no_battery_target' | 'battery_level_unknown';

/**
 * Why a device PELS limits for power is not on the held-back list, in the
 * device's own terms: one starvation cannot measure, or one it measures that
 * is not held back.
 *
 * - `at_target`: it is at its target, so PELS is not holding it below it.
 * - `still_charging`: a charger limited to a lower step while the car is below
 *   its target battery level; it is still charging, so it is not held back.
 * - `listed_soon`: held below its target, not yet for 15 minutes;
 *   `remainingMs` is how long until it is listed if the hold continues.
 */
export type StarvationNotListedReason =
  | { kind: StarvationUnmeasuredReason }
  | { kind: 'at_target' }
  | { kind: 'still_charging' }
  | { kind: 'listed_soon'; remainingMs: number };

/** A device PELS limits for power that the held-back list does not show. */
export type StarvationNotListedDevice = {
  deviceId: string;
  deviceName: string;
  reason: StarvationNotListedReason;
};

// Both states carry the limited devices the list leaves out, so the widget can
// say why a device the owner sees limited elsewhere is not here.
export type StarvationRescueDevicesPayload = {
  state: 'ready';
  devices: StarvationRescueDevice[];
  notListed: StarvationNotListedDevice[];
} | {
  state: 'empty';
  // Why the list is empty: nothing is starved (the calm steady state), no data
  // could load, or the widget is still wiring up to the app.
  subtitle: string;
  notListed: StarvationNotListedDevice[];
};

// ─── Settings-UI overview device-card rescue (the "Let it run now" chip) ─────
//
// The overview chip offers the SAME bounded budget-exempt rescue as the
// starvation_rescue widget, surfaced from the device card. The settings UI talks
// to the same app methods over these endpoints, so the request/response shapes
// live here (contract-homed) rather than the widget-local types — both the
// runtime handlers (`api.ts` / `setup/settingsUiApi.ts`) and the settings UI
// import them.

// NOT composed from `SmartTaskWriteRejectReason` (smartTaskEdit.ts): the two
// vocabularies overlap but differ — the rescue lane has no `invalid_ready_by`
// (its deadline is a fixed now+3h horizon) and adds two rescue-only gates.
export type StarvationRescueRejectReason =
  | 'invalid_request'
  // The device is not a currently-rescuable starved row (it cleared, or it has a
  // smart task of its own that will bring it back).
  | 'not_rescuable'
  // No intended normal target known for the device yet, so there is nothing to
  // aim the rescue at.
  | 'no_target'
  // The resolved near-term deadline slipped into the past (clock skew) — retryable.
  | 'deadline_passed'
  | 'device_not_found'
  | 'device_not_planned'
  | 'device_not_eligible'
  // The device belongs to a separate-meter sub-home; smart tasks (and so the
  // rescue, which is a smart-task create) are main-home-only in v1. The live
  // starved list (`getStarvedRescueDevices`) excludes sub-home devices, so this
  // surfaces only on the stale-row race — the device relocated between listing
  // and tap — or a tampered request; either way the surfaces show the dedicated
  // separate-meter copy instead of collapsing into `invalid_candidate`.
  | 'device_in_sub_home'
  | 'invalid_candidate'
  // The hardened write primitive refused (suspected transient-empty settings
  // read while other tasks are live). Transient — the user can retry.
  | 'write_conflict'
  | 'unavailable';

// What the app's rescue preview returns to both rescue routes.
// `dailyBudgetEnabled` says whether the budget exemption every rescue carries
// lifts anything today: the surfaces name the consequence from it (over today's
// budget, or within the hard cap) and list the budget permission only while a
// budget is on. The exemption itself always persists, because it is one of the
// conditions under which the planner fully reserves the rescue's steps.
export type StarvationRescuePlanPreview = {
  estimate: SmartTaskCandidatePreview;
  deadlineAtMs: number;
  hasExistingObjective: boolean;
  dailyBudgetEnabled: boolean;
};

// Optional bounded-window readout shown on the confirm step (the rescue reaches
// the device's normal target BY `deadlineAtMs`). Mirrors the widget's preview.
export type SettingsUiStarvationRescuePreviewResponse = {
  ok: true;
  deadlineAtMs: number;
  // Pre-formatted local deadline label ("Today 17:00"), server-side in the app
  // timezone so the browser does no Date math.
  deadlineLabel: string;
  estimate: DeferredObjectivePlanPreviewEstimate;
  dailyBudgetEnabled: boolean;
} | {
  ok: false;
  reason: StarvationRescueRejectReason;
};

export type SettingsUiStarvationRescueCreateResponse = {
  ok: true;
  // Whether the just-persisted plan schedules the CURRENT clock hour without
  // reporting a pressed house power limit — drives the honest success flash.
  runsCurrentHour: boolean;
} | {
  ok: false;
  reason: StarvationRescueRejectReason;
};
