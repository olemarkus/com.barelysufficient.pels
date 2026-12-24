import type {
  SettingsUiPowerStatus,
  SettingsUiPowerStatusRead,
} from '../../packages/contracts/src/settingsUi/power';
import type { PowerTrackerState } from './trackerTypes';
import { hasPowerMeasurement } from './lastTotalPower';

/** A home's live status, or its absence: nothing published this run, or the app shell is not there. */
export type PowerStatusBlobRead =
  | { readonly state: 'resolved'; readonly status: SettingsUiPowerStatus }
  | { readonly state: 'absent' };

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
 * The pull composers' evidence, from the same predicate the home's plan-build
 * gate asks of the same live tracker (`PowerMeasurementGate.isOpen` ⇔
 * `hasPowerMeasurement(getPowerTracker())`): a latch is what makes the stored
 * blob a live claim. A home whose gate is shut builds no plan, so nothing this
 * run rewrites the persisted blob — serving it as live would show the PREVIOUS
 * run's watts and available power labelled `'fresh'` for as long as the home
 * stays unmeasured. The gate's refusal is correct and the blob is deliberately
 * PRESERVED; only what this read CLAIMS about it changes. One classifier for
 * every producer — both pull composers (`setup/settingsUiApi.ts`) and the
 * realtime push — through `classifyPowerStatusRead` above.
 */
const latchEvidence = (measured: boolean): PowerMeasurementEvidence => (
  measured ? { state: 'latched' } : { state: 'none' }
);

/** A pull composer's read: `tracker`'s latch as the evidence `blob` is classified against. */
export const classifyLatchedPowerStatusRead = (
  tracker: Pick<PowerTrackerState, 'lastPowerW' | 'lastTimestamp'>,
  blob: PowerStatusBlobRead,
): SettingsUiPowerStatusRead => classifyPowerStatusRead(latchEvidence(hasPowerMeasurement(tracker)), blob);
