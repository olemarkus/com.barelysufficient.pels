// The status a smart task reports: list status ids, chip labels and tones, and
// the resolvers every surface reads its status through.
import type {
  DeferredObjectiveActivePlanDiagnosticReason,
  SmartTaskAssessment,
  SmartTaskPause,
  DeferredObjectiveLiveCompletion,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanStatusV1,
  DeferredObjectiveReportedStatus,
  DeferredObjectiveActivePlanV1,
} from '../../../contracts/src/deferredObjectiveActivePlans';
import { resolveFirstPlannedHourMs } from '../deferredPlanBookedHours';
import {
  resolveCurrentSmartTaskPendingReason, resolveExclusionPendingReason, resolveSmartTaskPendingReason,
} from './pendingReasons';
import {
  formatSmartTaskCarLimitListLine,
  resolveSmartTaskCarChargeLimit,
  type SmartTaskCarChargeLimit,
} from './shortfallCauses';

// Hero/list "live" status variants. Sits next to the kind chip and identifies
// the current operational state in plain language. `building_plan` /
// `queued` / `paused_unplugged` are the three disambiguated `Waiting` cases;
// `active` covers "Charging now"/"Heating now"; `ok` is the on-track no-op
// state when there is no active hour yet but a plan exists.
export type DeadlineLiveState =
  | 'active'
  | 'building_plan'
  | 'queued'
  | 'unavailable'
  | 'paused_unplugged'
  | 'paused_unmanaged'
  | 'paused_temperature_hold'
  | 'paused_prices_off'
  | 'ok';

// Display label for a smart task list card's status chip.
export type SmartTaskListStatusId =
  | 'building_plan'   // pending, no allocation yet
  | 'queued'          // plan ready, first hour in the future
  | 'unavailable'     // device moved to a separately-metered home
  | 'paused_unplugged' // EV: car unplugged / session ended
  | 'paused_unmanaged' // "Managed by PELS" turned off for the device
  | 'paused_temperature_hold'
  | 'paused_prices_off' // "Respond to prices" turned off for the home
  | 'on_track'
  | 'at_risk'
  | 'cannot_meet'
  | 'device_idle'
  | 'satisfied';

// Stable chip label strings for list card status — kind-agnostic.
// Sourced here (shared-domain) so runtime logging and UI use the same strings.
// Note: the internal status id `queued` is kept stable for log schemas /
// contracts; only the user-visible chip label changed (`Queued` → `Scheduled`,
// then `Scheduled` → `On track` in the 2026-07 coherence sweep:
// an allocated, healthy plan whose first hour is still ahead answers "am I on
// track?" the same way the detail hero does — one state, one word across the
// two surfaces; see notes/ui-terminology.md § Smart task list status chips).
export const SMART_TASK_LIST_STATUS_LABELS: Record<SmartTaskListStatusId, string> = {
  building_plan: 'Waiting for a plan',
  queued: 'On track',
  unavailable: 'Unavailable',
  paused_unplugged: 'Paused — unplugged',
  paused_unmanaged: 'Paused — not managed',
  paused_temperature_hold: 'Paused',
  paused_prices_off: 'Paused — prices off',
  on_track: 'On track',
  at_risk: 'At risk',
  cannot_meet: 'Cannot finish',
  device_idle: 'Tentatively met',
  satisfied: 'Satisfied',
};

// Shorter status labels used by the Smart tasks dashboard widget. The widget
// row at 320–480 px has roughly half the horizontal space the settings UI
// list card uses, so the `Paused — unplugged` em-dash variant truncates or
// pushes the row out of layout. The widget reuses the settings UI label for
// every other state — only the em-dash `Paused — …` labels are overridden.
// Keeping the overrides here (and not in the widget) preserves
// the "UI text shared with logs" rule: both the list label and the widget label
// resolve from shared-domain helpers, not from hardcoded widget strings.
export const SMART_TASK_WIDGET_STATUS_LABELS: Record<SmartTaskListStatusId, string> = {
  ...SMART_TASK_LIST_STATUS_LABELS,
  paused_unplugged: 'Unplugged',
  paused_unmanaged: 'Not managed',
  paused_temperature_hold: 'Temperature hold',
  paused_prices_off: 'Prices off',
};

// Shared chip-tone slug union. Matches the `.plan-chip--*` CSS variants in
// `packages/settings-ui/public/style.css` (`info`, `muted`, `ok`, `warn`,
// `alert`). Typing the list-status variant map and the pending-hero tone
// resolver against the same union keeps the two Smart-task surfaces
// (list card / plan-detail pending hero) on a single tone vocabulary so a
// future tone tweak can't drift into one surface only.
export type SmartTaskChipTone = 'alert' | 'info' | 'muted' | 'ok' | 'warn';

// Pending-state chip tone for the "Building plan…" pill, shared between the
// Smart-tasks list card and the plan-detail pending hero. Picked `info`
// (low-key blue, "something's happening") over `muted` so the state the user
// most wants to spot on the list isn't styled as "ignore me". Per
// `feedback_layering_resolution_in_producer.md`, this is a flat producer-side
// resolver — consumers never branch on the state, they just call the helper.
export const resolveBuildingPlanChipTone = (): SmartTaskChipTone => 'info';

// Paused-state chip tone for "Paused — unplugged" — EV plugged-out / discharging
// session. `warn` (amber) signals the user must act (plug back in) without
// the alarm of `alert` (red, reserved for cannot-finish). Same producer-side
// resolution pattern as `resolveBuildingPlanChipTone` so both pending states
// share one tone vocabulary across the list and the pending hero.
export const resolvePausedUnpluggedChipTone = (): SmartTaskChipTone => 'warn';

// Same tone, same reasoning, for "Paused — not managed": the owner has an
// action to take (manage the device again) and the task is unharmed until they
// do, so this is `warn`, never `alert`.
export const resolvePausedUnmanagedChipTone = (): SmartTaskChipTone => 'warn';

// And for "Paused — prices off": turning Respond to prices on again resumes
// the task, so the owner has an action to take.
export const resolvePausedPricesOffChipTone = (): SmartTaskChipTone => 'warn';

// CSS modifier class suffix for each list status id (appended to `plan-chip--`).
// `building_plan` / `paused_unplugged` delegate to the shared pending-tone
// resolvers above so the list card and the plan-detail pending hero can never
// disagree on tone — the pending hero's `pendingChipTone` reads the same
// helpers.
export const SMART_TASK_LIST_STATUS_CHIP_VARIANT: Record<SmartTaskListStatusId, SmartTaskChipTone> = {
  building_plan: resolveBuildingPlanChipTone(),
  // Same label AND tone as `on_track` — a queued plan that is allocated and
  // healthy is the same user-facing state; only the internal id differs.
  queued: 'ok',
  unavailable: 'warn',
  paused_unplugged: resolvePausedUnpluggedChipTone(),
  paused_unmanaged: resolvePausedUnmanagedChipTone(),
  paused_temperature_hold: 'warn',
  paused_prices_off: resolvePausedPricesOffChipTone(),
  on_track: 'ok',
  at_risk: 'warn',
  cannot_meet: 'alert',
  device_idle: 'info',
  satisfied: 'ok',
};

// Tone slug for the smart-task list card's "Ready by" accent row. The default
// `accent` (green) tone reads as "healthy" alongside an on-track chip; on
// at-risk / cannot-meet cards the accent green semantically contradicts the
// status pill.
//
// On `cannot_meet` the hero gradient and the status chip both go red; if the
// timestamp also went red, three red surfaces would stack on one card
// (alarming and redundant). Demote the timestamp to `warn` so the hero
// broadcasts context, the chip carries the definitive status, and the
// timestamp drops one tone without echoing the alert. `at_risk` and
// `cannot_meet` collapse to the same timestamp tone here — the chip
// preserves the distinction.
//
// Maps to 'neutral' (primary text, no colour) for healthy / pending / queued /
// satisfied states; 'warn' for at-risk / paused / cannot-meet. Colour on the
// Ready-by line is reserved to signal a PROBLEM — a healthy timestamp stays
// neutral so the brand green isn't overloaded onto a passive readout (it
// already carries nav-selection and primary actions elsewhere). The view layer
// renders `.deadline-list-card__when-row--neutral` / `--warn` / `--alert` per
// the resolved slug — never branches on status itself. The `--alert` CSS
// variant is currently unused by this resolver but kept in place for future
// status codes that may legitimately warrant the strongest tone on the line.
export type SmartTaskListReadyByTone = 'neutral' | 'warn' | 'alert';

// Total mapping (mirrors `SMART_TASK_LIST_STATUS_CHIP_VARIANT` above) so a new
// `SmartTaskListStatusId` member produces a TypeScript error here rather than
// silently falling through to the default tone.
const SMART_TASK_LIST_READY_BY_TONE: Record<SmartTaskListStatusId, SmartTaskListReadyByTone> = {
  building_plan: 'neutral',
  queued: 'neutral',
  unavailable: 'warn',
  paused_unplugged: 'warn',
  paused_unmanaged: 'warn',
  paused_temperature_hold: 'warn',
  paused_prices_off: 'warn',
  on_track: 'neutral',
  at_risk: 'warn',
  cannot_meet: 'warn',
  device_idle: 'neutral',
  satisfied: 'neutral',
};

export const resolveSmartTaskListReadyByTone = (
  status: SmartTaskListStatusId,
): SmartTaskListReadyByTone => SMART_TASK_LIST_READY_BY_TONE[status];

// Inline status word appended to the smart-task list card's "Ready by" line so
// the at-risk / cannot-finish / paused signal isn't carried by colour alone
// (`.deadline-list-card__when-row--warn/--alert` were the sole differentiator,
// which a red-green-deficient user can't read off the timestamp). Returns null
// for healthy / pending / queued / satisfied states: green is the default-
// positive case and the status chip already names it ("On track"), so no extra
// word is warranted — only the non-healthy states need the redundant text cue.
//
// The word reuses the canonical `SMART_TASK_LIST_STATUS_LABELS` strings so the
// inline word and the status chip can never disagree (per
// `feedback_ui_text_shared_with_logs.md`). Producer-resolved keyed off status
// so the view never branches on `statusId` itself (per
// `feedback_layering_resolution_in_producer.md`). The total mapping mirrors
// `SMART_TASK_LIST_READY_BY_TONE` so a new status id is a compile error here
// rather than a silent fall-through.
const SMART_TASK_LIST_READY_BY_STATUS_WORD: Record<SmartTaskListStatusId, string | null> = {
  building_plan: null,
  queued: null,
  unavailable: SMART_TASK_LIST_STATUS_LABELS.unavailable,
  // The inline word is joined to the timestamp with an em-dash separator
  // ("Ready by … — <word>"). For paused we use the compressed widget label
  // ('Unplugged') rather than the full chip label ('Paused — unplugged'): the
  // latter carries its own em-dash, which would render a confusing double-dash
  // ("… — Paused — unplugged") on the Ready-by line. The chip still shows the
  // full label; this is the same sanctioned shared-domain string, not a new
  // variant.
  paused_unplugged: SMART_TASK_WIDGET_STATUS_LABELS.paused_unplugged,
  // Compressed widget label ('Not managed') for the same double-em-dash reason
  // as paused_unplugged — the full chip label carries its own em-dash.
  paused_unmanaged: SMART_TASK_WIDGET_STATUS_LABELS.paused_unmanaged,
  paused_temperature_hold: null,
  paused_prices_off: SMART_TASK_WIDGET_STATUS_LABELS.paused_prices_off,
  on_track: null,
  at_risk: SMART_TASK_LIST_STATUS_LABELS.at_risk,
  cannot_meet: SMART_TASK_LIST_STATUS_LABELS.cannot_meet,
  device_idle: null,
  satisfied: null,
};

export const resolveSmartTaskListReadyByStatusWord = (
  status: SmartTaskListStatusId,
): string | null => SMART_TASK_LIST_READY_BY_STATUS_WORD[status];

// Resolve the list card status id from plan data.

/**
 * Live reason codes that downgrade a healthy reported status: the confirmed
 * device-side causes from the runtime delivery overlay (`deliveryEvidence.ts`). Planner decisions
 * (capacity, budget or priority limiting, settles) never reach this set: the
 * committed verdict already prices them in. Each code has its copy in
 * `resolveSmartTaskLiveCause`.
 */
const LIVE_RISK_REASON_CODES: ReadonlySet<unknown> = new Set([
  'objective_not_accepting_energy',
  'objective_device_limit',
  'objective_device_schedule',
] satisfies NonNullable<SmartTaskAssessment['cause']>[]);

export const isSmartTaskLiveCause = (value: unknown): value is NonNullable<SmartTaskAssessment['cause']> => (
  LIVE_RISK_REASON_CODES.has(value)
);

type SmartTaskLiveStatusFacts = Pick<
  DeferredObjectiveActivePlanV1, 'diagnosticReasonCode' | 'liveCompletion' | 'carChargeLimit' | 'targetValue'
>;

// A car that stopped below the target at a limit PELS does not know: the task
// still plans to its target and the car will not take it there, so it is not
// on track. A verdict that already says it cannot finish, or a target already
// met, keeps its word. A KNOWN limit below the target is different: the task
// plans to that limit and is met there, so its own verdict stands.
const resolveCarLimitStatus = (
  currentStatus: DeferredObjectiveReportedStatus,
): 'at_risk' | 'cannot_meet' | 'satisfied' => (
  currentStatus === 'cannot_meet' || currentStatus === 'satisfied' ? currentStatus : 'at_risk'
);

const resolveCurrentStatus = (
  planStatus: DeferredObjectiveActivePlanStatusV1,
  liveCompletion: DeferredObjectiveLiveCompletion,
): DeferredObjectiveReportedStatus => (
  liveCompletion.kind === 'unavailable' ? planStatus : resolveCompletionStatus(liveCompletion)
);

const resolveReportedStatus = (
  planStatus: DeferredObjectiveActivePlanStatusV1,
  diagnosticReasonCode: DeferredObjectiveActivePlanDiagnosticReason | undefined,
  liveCompletion: DeferredObjectiveLiveCompletion,
  carChargeLimit: SmartTaskCarChargeLimit | null,
): DeferredObjectiveReportedStatus => {
  // A car that stopped at its known limit met the task there, also once the
  // charger reads unplugged and the live completion is unavailable.
  if (carChargeLimit?.reached === true) return 'satisfied';
  const currentStatus = resolveCurrentStatus(planStatus, liveCompletion);
  if (currentStatus === 'device_idle' && (diagnosticReasonCode === 'objective_device_limit'
    || diagnosticReasonCode === 'objective_device_schedule')) return resolveCarLimitStatus(planStatus);
  return isSmartTaskLiveCause(diagnosticReasonCode)
    && currentStatus === 'on_track'
    ? 'at_risk' : currentStatus;
};

/**
 * The status a surface should REPORT, given the committed verdict plus the live
 * per-cycle causes on the plan. The single home for the live overlay: the list
 * chip, the widget row, and the detail hero all resolve through this, so a
 * user opening a row marked `At risk` can never land on a green on-track hero
 * or a `Cannot finish` one.
 *
 * Completion comes from the current diagnostic, independently of the allocation
 * revision. Accepted near-target holds and trustworthy reopening therefore appear
 * immediately without rewriting the frozen schedule. Legacy/unavailable completion
 * preserves the settled verdict; live causes still downgrade health:
 *  - a reason code in `LIVE_RISK_REASON_CODES` turns `on_track` into `at_risk`;
 *  - a car that stopped below the target at a limit PELS does not know
 *    (`objective_device_limit`) reads `at_risk` (or keeps `cannot_meet`);
 *  - a car that reached its KNOWN charge limit below the target
 *    (`resolveReportedCarChargeLimit`) reads `satisfied`: the task plans to
 *    that limit and is met there. Before the car gets there the plan's own
 *    verdict stands.
 *
 * EVERY surface that reports a task's status must resolve through here. The full
 * set, so a new one can be checked against it:
 *  - Smart-tasks list chip + Overview smart-task row → `resolveSmartTaskListStatus`
 *  - Smart-tasks widget row → the same resolver, via `smartTasksWidgetPayload`
 *  - Smart-task detail hero (status, tone, `cannotMeet`) and its trajectory →
 *    `deadlinePlan.ts:buildReadyPayload`
 *  - Flow condition `deadline_status_is` → `deadlineObjectiveCards.ts`
 *  - Flow trigger `deadline_status_changed` → the `effectivePlanStatus` carried
 *    on the revision event, published by the recorder when the overlay flips
 *
 * Deliberately NOT overlaid: the persisted revision itself, the frozen history
 * diagnostic, and the daily-budget cause derivation. Those record what the
 * TRAJECTORY was; a device-side stop is not a budget shortfall, and freezing the
 * overlay is what would make it outlive its cause.
 */
export const resolveEffectivePlanStatus = (
  planStatus: DeferredObjectiveActivePlanStatusV1,
  plan: SmartTaskLiveStatusFacts,
): DeferredObjectiveReportedStatus => resolveReportedStatus(
  planStatus, plan.diagnosticReasonCode, plan.liveCompletion, resolveReportedCarChargeLimit(plan),
);

/**
 * The car's charge limit as every surface reports it: the resolved cap
 * (`resolveSmartTaskCarChargeLimit`), or null when it explains nothing now.
 *  - A durable exclusion (separate meter, not managed) outranks every overlay:
 *    the task is paused.
 *  - A car unplugged before it reached its limit is just unplugged. The
 *    recorder keeps the last limit while the charger reports no level, but
 *    telling that owner the car stops at its limit instead of plugging in is wrong.
 *  - A REACHED limit outranks "unplugged": a charger that ends the session at
 *    the car's limit reads unplugged with the car still in.
 * The list chip, the widget, the detail page and both status Flow cards read
 * the limit through here, so none of them can report a status the others hide.
 */
export const resolveReportedCarChargeLimit = (
  plan: Pick<DeferredObjectiveActivePlanV1, 'diagnosticReasonCode' | 'carChargeLimit' | 'targetValue'>,
): SmartTaskCarChargeLimit | null => {
  if (resolveExclusionPendingReason(plan.diagnosticReasonCode) !== null) return null;
  const cap = resolveSmartTaskCarChargeLimit(plan.carChargeLimit, plan.targetValue);
  if (cap === null) return null;
  return cap.reached || plan.diagnosticReasonCode !== 'objective_invalid_session' ? cap : null;
};

const resolveCompletionStatus = (
  completion: Exclude<DeferredObjectiveLiveCompletion, { kind: 'unavailable' }>,
): DeferredObjectiveReportedStatus => completion.kind === 'unmet' ? completion.status : completion.kind;

type AssessmentSource = Pick<
  DeferredObjectiveActivePlanV1,
  'pending' | 'pendingReason' | 'diagnosticReasonCode' | 'liveCompletion' | 'carChargeLimit' | 'targetValue'
> & { latest: Pick<DeferredObjectiveActivePlanRevisionV1, 'planStatus'> | null };

const resolvePause = (
  plan: AssessmentSource, status: SmartTaskAssessment['status'], held: boolean, reachedLimit: boolean,
): SmartTaskPause | null => {
  const code = plan.diagnosticReasonCode;
  const policy = resolveCurrentSmartTaskPendingReason(code);
  if (policy !== null) return policy;
  const pending = plan.pending || !plan.latest;
  const reason = pending ? resolveSmartTaskPendingReason(plan.pendingReason) : null;
  if (reason === 'device_in_sub_home' || reason === 'device_unmanaged' || reason === 'price_feature_disabled') {
    return reason;
  }
  if (held && status !== 'satisfied') return 'temperature_hold';
  if (code === 'objective_waiting_for_car') return 'waiting_for_car';
  if (code === 'objective_waiting_for_plan') return 'not_yet_planned';
  if (code === 'objective_invalid_session' && !reachedLimit) return 'invalid_session';
  return reason;
};

/** One assessment for the current goal. Never write these live facts back to its allocation. */
export const resolveSmartTaskAssessment = (
  plan: AssessmentSource, held = false, simulation = false,
): SmartTaskAssessment => {
  const code = plan.diagnosticReasonCode;
  const carChargeLimit = resolveReportedCarChargeLimit(plan);
  const status = plan.pending || !plan.latest ? null
    : resolveReportedStatus(plan.latest.planStatus, code, plan.liveCompletion, carChargeLimit);
  const pause = resolvePause(plan, status, held, status === 'satisfied' && carChargeLimit?.reached === true);
  const cause = isSmartTaskLiveCause(code) ? code : null;
  return { pause, status, carChargeLimit, cause, simulation };
};

export const resolvePendingLiveState = (reason: SmartTaskPause) => {
  if (reason === 'temperature_hold') return 'paused_temperature_hold';
  if (reason === 'device_in_sub_home') return 'unavailable';
  if (reason === 'invalid_session') return 'paused_unplugged';
  if (reason === 'device_unmanaged') return 'paused_unmanaged';
  if (reason === 'price_feature_disabled') return 'paused_prices_off';
  return 'building_plan';
};

type SmartTaskListStatusPlan = {
  report: SmartTaskAssessment;
  latest: Pick<DeferredObjectiveActivePlanRevisionV1, 'planStatus' | 'hours' | 'partialPriceSchedule'> | null;
};

export const resolveSmartTaskListStatus = (
  plan: SmartTaskListStatusPlan,
  nowMs: number,
): SmartTaskListStatusId => {
  const { pause, status } = plan.report;
  if (pause !== null) return resolvePendingLiveState(pause);
  if (status === null) return 'building_plan';
  if (status !== 'on_track' && status !== 'invalid') return status;
  const firstActionAtMs = resolveFirstPlannedHourMs(plan.latest, nowMs);
  return firstActionAtMs !== null && firstActionAtMs > nowMs ? 'queued' : 'on_track';
};

// ─── Smart task status token id ──────────────────────────────────────────────

// Stable lowercase ids surfaced by the `deadline_status_changed` flow-card
// `status` token. This is a **frozen public-API contract**: renaming a value
// breaks user flows that filter on it. Repeated here (rather than imported
// from `flowCards/`) because shared-domain must not pull from runtime layers.
//
// Intentionally distinct from `SmartTaskListStatusId` above — that one is the
// richer UI list-card status (with `building_plan`, `queued`,
// `paused_unplugged`, `cannot_meet`) which is allowed to evolve as the UI
// grows. This one collapses those finer states to the values Flow
// authors filter against (`waiting` absorbs the three pending sub-states;
// `unachievable` is the trigger-side name for `cannot_meet`). Do not merge
// the two enums.
export type SmartTaskStatusNotificationId =
  | 'waiting'
  | 'on_track'
  | 'at_risk'
  | 'unachievable'
  | 'device_idle'
  | 'satisfied';

// The statuses whose task has a plan for the car's limit to cap. Beside
// "Building plan…", a pause or an unavailable chip the line would say nothing.
const CAR_LIMIT_LINE_STATUSES: ReadonlySet<SmartTaskListStatusId> = new Set([
  'queued', 'on_track', 'at_risk', 'cannot_meet', 'satisfied',
]);

/**
 * The short line beside a task's target while the car's own reported limit
 * caps it ("Car stops at 70%"), as the list card and the Smart tasks widget
 * show it; null on a status it would not explain, or with no cap.
 */
export const resolveSmartTaskCarLimitLine = (
  statusId: SmartTaskListStatusId,
  carChargeLimit: SmartTaskCarChargeLimit | null,
): string | null => (
  carChargeLimit !== null && CAR_LIMIT_LINE_STATUSES.has(statusId)
    ? formatSmartTaskCarLimitListLine(carChargeLimit) : null
);
