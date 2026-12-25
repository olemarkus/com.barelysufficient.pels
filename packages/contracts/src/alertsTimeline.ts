import type { ContestedSetting, ContestedValue } from './controlContest.js';
import type { SilentMeterDirective } from './meterOutage.js';

/**
 * One row of the Alerts page: something PELS alerted the owner about, as facts
 * known when it was written, never a sentence. The settings UI words each row,
 * in the past tense, because a row outlives the situation it records. Written
 * by `lib/alerts/alertsTimeline.ts` into the `alerts_timeline` setting, read by
 * the settings UI; `id` is stable per incident, so a repeated decision updates
 * its row rather than adding one.
 */
export type AlertsTimelineEntry =
  | PeakDemandBreachAlert
  | ReadingsStoppedAlert
  | ReadingsBackAlert
  | ControlContestAlert
  | SmartTaskMissedAlert;

type AlertCommon = {
  id: string;
  /** When the alert was decided; for a conflicting control, its latest round. */
  atMs: number;
};

/** The immediate peak demand alert of one incident in one home. */
export type PeakDemandBreachAlert = AlertCommon & {
  kind: 'peak_demand_breach';
  homeId: string;
  /** The home as the Flow card's `home` tag named it then. */
  homeName: string;
  /** Whether the Homey had meter areas then, so the row names the home as the push did. */
  namesHome: boolean;
};

/** Why Main's power readings stopped counting: no new sample, or a reading that froze. */
export type ReadingsSilenceCause = 'no_samples' | 'frozen_reading';

/** Main's power readings stopped and the fail-closed pass acted. */
export type ReadingsStoppedAlert = AlertCommon & {
  kind: 'readings_stopped';
  cause: ReadingsSilenceCause;
  directive: SilentMeterDirective;
  /** How long readings had been silent when PELS said so. */
  silentForMs: number;
};

/** Main's power readings came back after a stop the owner was told about. */
export type ReadingsBackAlert = AlertCommon & {
  kind: 'readings_back';
  cause: ReadingsSilenceCause;
  directive: SilentMeterDirective;
};

/**
 * One contest on one device setting, as the executor's record holds it after
 * its latest round: the same values the device's warning reads.
 */
export type ControlContestAlert = AlertCommon & {
  kind: 'control_contest';
  deviceId: string;
  deviceName: string;
  setting: ContestedSetting;
  sinceMs: number;
  count: number;
  commanded: ContestedValue;
  observed: ContestedValue;
};

/** A user smart task that ended missed. */
export type SmartTaskMissedAlert = AlertCommon & {
  kind: 'smart_task_missed';
  deviceId: string;
  deviceName: string;
  /** The run's Smart task history entry. */
  historyId: string;
};

export type AlertsTimelineKind = AlertsTimelineEntry['kind'];
