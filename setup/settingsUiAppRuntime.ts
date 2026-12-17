import type {
  DeferredObjectiveActivePlansUpdatedPayload,
  PlanStatusPublishedPayload,
  PowerTrackerPersistedPayload,
} from '../packages/contracts/src/realtimeEventPayloads';
import {
  DEFERRED_OBJECTIVE_ACTIVE_PLANS_UPDATED_EVENT,
  DEFERRED_OBJECTIVE_ROSTER_UPDATED_EVENT,
  MAIN_HOME_ID,
  PLAN_STATUS_PUBLISHED_EVENT,
  POWER_TRACKER_PERSISTED_EVENT,
  type HomeId,
} from '../lib/utils/settingsKeys';
import type Homey from 'homey';
import { readPelsHost, type PelsHost } from '../lib/app/pelsHost';
import type { PowerTrackerState } from '../lib/power/tracker';
import { hasPowerMeasurement, resolveDisplayedPowerUpdateMs } from '../lib/power/lastTotalPower';
import { resolvePowerReadingsForUi } from '../lib/power/trackerUiProjection';
import type {
  SettingsUiPowerStatus,
  SettingsUiPowerStatusRead,
} from '../packages/contracts/src/settingsUi/power';
import { getHourBucketKey } from '../lib/utils/hourBuckets';
export { appNotReadyError } from '../lib/app/settingsUiReadiness';

/** A home's live status, or its absence: nothing published this run, or the app shell is not there. */
export type PowerStatusBlobRead =
  | { readonly state: 'resolved'; readonly status: SettingsUiPowerStatus }
  | { readonly state: 'absent' };

/**
 * One home's status out of the running app's registry. `absent` before the
 * home's first plan of this run and after its teardown — never a previous
 * run's blob.
 */
export const readPlanStatusForUi = (host: PelsHost, homeId: HomeId): PowerStatusBlobRead => {
  const read = host.planStatuses.read(homeId);
  return read.state === 'resolved' ? { state: 'resolved', status: read.status } : { state: 'absent' };
};

/**
 * The measurement evidence a status read is classified against, passed
 * explicitly so every producer — both `ui_power` composers AND the realtime
 * push — answers the one liveness question through the one classifier below,
 * never through a second resolver that can drift.
 *
 * - `none` — the live tracker holds no latch: the home's plan-build gate is
 *   shut, and nothing this run vouches for a stored blob.
 * - `latched` — a measurement is latched (`hasPowerMeasurement`); the pull
 *   composers' evidence.
 * - `sample_recorded` — a sample just landed; the realtime push's evidence.
 *   Its stamp is the displayed power-update stamp: the sample's own, or when
 *   a suspect reading took its value. The stamp overlays `lastPowerUpdate`,
 *   and an absent blob still yields a live minimal status carrying just the
 *   stamp — the stale-data banner reads it during the
 *   first-sample-before-first-plan window.
 */
export type PowerMeasurementEvidence =
  | { readonly state: 'none' }
  | { readonly state: 'latched' }
  | { readonly state: 'sample_recorded'; readonly sampleAtMs: number };

/**
 * Classify the status AT THE READ. `none` evidence answers `no_measurement`
 * regardless of the status — a gated home is never served one as live.
 */
export const classifyPowerStatusRead = (
  evidence: PowerMeasurementEvidence,
  blob: PowerStatusBlobRead,
): SettingsUiPowerStatusRead => {
  if (evidence.state === 'none') return { state: 'unavailable', reason: 'no_measurement' };
  if (evidence.state === 'sample_recorded') {
    return {
      state: 'live',
      status: {
        ...(blob.state === 'resolved' ? blob.status : {}),
        lastPowerUpdate: evidence.sampleAtMs,
      },
    };
  }
  return blob.state === 'resolved'
    ? { state: 'live', status: blob.status }
    : { state: 'unavailable', reason: 'no_status_recorded' };
};

/**
 * The push's evidence: it rides a recorded sample, so the tracker handed in is
 * the live one. Its stamp is the displayed power-update stamp
 * (`resolveDisplayedPowerUpdateMs`), the one the published status carries
 * (`requireDisplayedPowerUpdateMs`), so `lastPowerUpdate` means the same on the
 * push as on the pull: the sample's own stamp, or when a suspect reading took
 * its value. A latched tracker without one is a torn state real ingest cannot
 * produce — it degrades to plain `latched` evidence and answers exactly as the
 * pull composers would for the same tracker.
 */
const toRealtimeMeasurementEvidence = (powerTracker: PowerTrackerState): PowerMeasurementEvidence => {
  if (!hasPowerMeasurement(powerTracker)) return { state: 'none' };
  const evidenceAtMs = resolveDisplayedPowerUpdateMs(powerTracker);
  return evidenceAtMs !== undefined
    ? { state: 'sample_recorded', sampleAtMs: evidenceAtMs }
    : { state: 'latched' };
};

const resolveRealtimePowerStatus = (
  status: PowerStatusBlobRead,
  powerTracker: PowerTrackerState,
): SettingsUiPowerStatusRead => classifyPowerStatusRead(
  toRealtimeMeasurementEvidence(powerTracker),
  status,
);

export const emitSettingsUiDevicesUpdatedForApp = (
  homey: Homey.App['homey'],
  onError: (message: string, error: Error) => void,
): void => {
  const api = homey.api as { realtime?: (event: string, data: unknown) => Promise<unknown> } | undefined;
  const realtime = api?.realtime;
  if (typeof realtime !== 'function') return;
  realtime.call(api, 'devices_updated', null)
    .catch((error: unknown) => onError('Failed to emit devices_updated event', error as Error));
};

export const emitSettingsUiPowerUpdatedForApp = (
  homey: Homey.App['homey'],
  powerTracker: PowerTrackerState,
  onError: (message: string, error: Error) => void,
): void => {
  const api = homey.api as { realtime?: (event: string, data: unknown) => Promise<unknown> } | undefined;
  const realtime = api?.realtime;
  if (typeof realtime !== 'function') return;
  // The push rides a recorded sample, so the app is running; a status the app
  // shell cannot answer (the boot/uninit window) is pushed as absent.
  const host = readPelsHost(homey);
  const status: PowerStatusBlobRead = host ? readPlanStatusForUi(host, MAIN_HOME_ID) : { state: 'absent' };
  // Status-only push: no tracker (the WebView preserves its cached one). The
  // readings fact resolves from the same tracker the status rode in on, by
  // the pull's own resolver; with no measurement latched the field is
  // omitted, and the WebView keeps its last-known readings fact.
  const readings = resolvePowerReadingsForUi(powerTracker);
  realtime.call(api, 'power_updated', {
    status: resolveRealtimePowerStatus(status, powerTracker),
    ...(readings.state === 'received' ? { readings } : {}),
  })
    .catch((error: unknown) => onError('Failed to emit power_updated event', error as Error));
};

/**
 * The tracker persisted for `homeId`. The WebView's change router treats it
 * exactly as it treated the `settings.set` echo of the home's tracker key —
 * a cache sweep of the home's power and devices read models and a refresh of
 * the visible surfaces — which the userdata store no longer produces.
 */
export const emitPowerTrackerPersistedForApp = (
  homey: Homey.App['homey'],
  homeId: string,
  onError: (message: string, error: Error) => void,
): void => {
  const api = homey.api as { realtime?: (event: string, data: unknown) => Promise<unknown> } | undefined;
  const realtime = api?.realtime;
  if (typeof realtime !== 'function') return;
  const payload: PowerTrackerPersistedPayload = { homeId };
  realtime.call(api, POWER_TRACKER_PERSISTED_EVENT, payload)
    .catch((error: unknown) => onError('Failed to emit power_tracker_persisted event', error as Error));
};

/**
 * A home's status published (`plan_status_published`). The status lives in
 * memory — no settings key, no `settings.set` echo — so, exactly like the
 * tracker push above, the WebView hears the home id and refetches that home's
 * power read model (Main's stale-data banner, an area's Overview and Limits
 * card).
 */
export const emitPlanStatusPublishedForApp = (
  homey: Homey.App['homey'],
  homeId: string,
  onError: (message: string, error: Error) => void,
): void => {
  const api = homey.api as { realtime?: (event: string, data: unknown) => Promise<unknown> } | undefined;
  const realtime = api?.realtime;
  if (typeof realtime !== 'function') return;
  const payload: PlanStatusPublishedPayload = { homeId };
  realtime.call(api, PLAN_STATUS_PUBLISHED_EVENT, payload)
    .catch((error: unknown) => onError('Failed to emit plan_status_published event', error as Error));
};

/**
 * The smart-task active plans saved (`deferred_objective_active_plans_updated`).
 * The plans live in the userdata store — no settings key, no `settings.set`
 * echo — so the push carries the resolved view itself, the one the bootstrap
 * gives, and the WebView applies it without a route call.
 */
export const emitDeferredObjectiveActivePlansUpdatedForApp = (
  homey: Homey.App['homey'],
  payload: DeferredObjectiveActivePlansUpdatedPayload,
  onError: (message: string, error: Error) => void,
): void => {
  const api = homey.api as { realtime?: (event: string, data: unknown) => Promise<unknown> } | undefined;
  const realtime = api?.realtime;
  if (typeof realtime !== 'function') return;
  realtime.call(api, DEFERRED_OBJECTIVE_ACTIVE_PLANS_UPDATED_EVENT, payload)
    .catch((error: unknown) => onError('Failed to emit deferred_objective_active_plans_updated event', error as Error));
};

export const emitDeferredObjectiveRosterUpdatedForApp = (
  homey: Homey.App['homey'], onError: (message: string, error: Error) => void,
): void => {
  const api = homey.api as { realtime?: (event: string, data: unknown) => Promise<unknown> } | undefined;
  const realtime = api?.realtime;
  if (typeof realtime !== 'function') return;
  realtime.call(api, DEFERRED_OBJECTIVE_ROSTER_UPDATED_EVENT, null)
    .catch((error: unknown) => onError('Failed to emit deferred_objective_roster_updated event', error as Error));
};

/**
 * "Reset usage history": the tracker with every completed period erased and
 * the current hour kept, handed to the app, which persists and republishes it.
 */
export const resetPowerStatsForUi = (host: PelsHost): PowerTrackerState => {
  const currentState = host.powerTracker;
  const currentHourKey = getHourBucketKey();
  const preserveCurrentHour = (collection?: Record<string, number>): Record<string, number> => (
    collection && collection[currentHourKey] !== undefined
      ? { [currentHourKey]: collection[currentHourKey] }
      : {}
  );
  const nextState: PowerTrackerState = {
    ...currentState,
    buckets: preserveCurrentHour(currentState.buckets),
    hourlySampleCounts: preserveCurrentHour(currentState.hourlySampleCounts),
    controlledBuckets: preserveCurrentHour(currentState.controlledBuckets),
    uncontrolledBuckets: preserveCurrentHour(currentState.uncontrolledBuckets),
    exemptBuckets: preserveCurrentHour(currentState.exemptBuckets),
    uncontrolledExemptBuckets: preserveCurrentHour(currentState.uncontrolledExemptBuckets),
    hourlyBudgets: preserveCurrentHour(currentState.hourlyBudgets),
    // Solar families (generation + export). Without these the `...currentState`
    // spread leaves them intact, so "Reset usage history" would leave the Solar
    // card's produced/exported history behind. Clear history, keep the current
    // hour, matching the consumption buckets above.
    generationBuckets: preserveCurrentHour(currentState.generationBuckets),
    exportBuckets: preserveCurrentHour(currentState.exportBuckets),
    generationDailyTotals: {},
    exportDailyTotals: {},
    dailyBudgetCaps: {},
    dailyTotals: {},
    hourlyAverages: {},
    controlledDailyTotals: {},
    uncontrolledDailyTotals: {},
    exemptDailyTotals: {},
    uncontrolledExemptDailyTotals: {},
    controlledHourlyAverages: {},
    uncontrolledHourlyAverages: {},
    exemptHourlyAverages: {},
    uncontrolledExemptHourlyAverages: {},
    unreliablePeriods: [],
    // Completed-quarter history is part of the usage history the owner asked
    // to erase. Keep the active capacityQuarter from `currentState`, matching
    // the current-hour buckets above, so the running control window continues.
    capacityMonthlyPeak: undefined,
  };
  host.replacePowerTrackerForUi(nextState);
  return host.powerTracker;
};
