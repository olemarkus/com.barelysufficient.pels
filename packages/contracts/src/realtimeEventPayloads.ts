// Payloads of the realtime events the runtime emits to the settings UI. The
// event names live with the shared settings keys in
// `packages/shared-domain/src/settings/settingsKeys.ts`.

import type { ResolvedDeferredObjectiveActivePlansV2 } from './deferredObjectiveActivePlans.js';
import type { SettingsUiPowerPayload } from './settingsUi/power.js';

/**
 * `power_updated`: emitted for every meter sample the Main home records. It
 * carries what a sample moves and never the usage history. `readings` is left
 * out while the home has no measurement.
 */
export type PowerUpdatedPayload = Pick<SettingsUiPowerPayload, 'status'>
  & Partial<Pick<SettingsUiPowerPayload, 'readings'>>;

/** `POWER_TRACKER_PERSISTED_EVENT`: emitted after every tracker persist, for every home. */
export type PowerTrackerPersistedPayload = { homeId: string };

/** `PLAN_STATUS_PUBLISHED_EVENT`: emitted after a status publish or device presentation refresh. */
export type PlanStatusPublishedPayload = { homeId: string };

/**
 * `DEFERRED_OBJECTIVE_ACTIVE_PLANS_UPDATED_EVENT`: emitted on every save of the
 * smart-task active plans; the resolved view the bootstrap carries.
 */
export type DeferredObjectiveActivePlansUpdatedPayload = ResolvedDeferredObjectiveActivePlansV2;
