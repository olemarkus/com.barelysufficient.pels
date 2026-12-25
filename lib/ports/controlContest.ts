import type {
  ContestedControl, ContestedSetting, ContestedValue,
} from '../../packages/contracts/src/controlContest';
import type { HomeId } from '../utils/settingsKeys';

/** A setpoint, an on/off state or a step id. */
export type ControlValue = ContestedValue;

type PlannedContestedSetting = Exclude<ContestedSetting, 'charging_current'>;

/** What the plan just built asks of each setting; `null` where it asks nothing. */
export type PlannedControls = Readonly<Record<PlannedContestedSetting, ControlValue | null>>;

/** Handoff current stays with the linked charging session rather than a home's planned device axes. */
export type ControlCommandOwner =
  | { setting: PlannedContestedSetting; homeId: HomeId }
  | { setting: 'charging_current' };

export type TemperatureCommandPurpose = 'comfort' | 'plan' | 'restore' | 'limit' | 'task_release';

/** One command PELS sent. */
export type ControlCommandSent = ControlCommandOwner & {
  deviceId: string;
  deviceName: string;
  value: ControlValue;
  atMs: number;
  /** Present on temperature-target sends, which distinguish comfort from control work. */
  temperaturePurpose?: TemperatureCommandPurpose;
};

/**
 * The device's own report of a setting: never Homey's echo of PELS's write
 * (`lib/device/transport/ownCapabilityWrites.ts`). Transport reports the switch
 * and the setpoint from the live feed, and the stepped command store the level.
 */
export type ControlReported = {
  deviceId: string;
  setting: ContestedSetting;
  value: ControlValue;
  reportedAtMs: number;
};

/**
 * The executor's record of settings that do not keep what PELS sets, as its
 * writers and the device's reports feed it: every home's execution state, the
 * stepped command store, and the observed-state events. One record serves the
 * app; `lib/executor/controlContest.ts` is the only implementation, and setup
 * hands it to each home by this port.
 */
export type ControlContestRecording = {
  /**
   * Record a command PELS sent. `true` when it re-asserts the value PELS already
   * stood behind after the device reported another one: a round of a contest,
   * not a new decision.
   */
  commandSent(sent: ControlCommandSent): boolean;
  controlReported(report: ControlReported): void;
  /**
   * Until when a send of `value` should wait, because the device reported away
   * from that same value after PELS last sent it; `undefined` when nothing holds
   * it back. The wait grows with each re-send the device undoes in a row.
   */
  reassertHoldUntilMs(
    deviceId: string, setting: ContestedSetting, value: ControlValue, temperaturePurpose?: TemperatureCommandPurpose,
  ): number | undefined;
  commandReleased(deviceId: string, setting: ContestedSetting): void;
  /** `planned`: what `homeId`'s plan just built asks of each device it holds, by device id. */
  retainPlanned(homeId: HomeId, planned: ReadonlyMap<string, PlannedControls>): void;
};

/** A contest reported by the executor, with the time span of its counted rounds. */
export type ControlContestOccurrence = {
  deviceId: string;
  setting: ContestedSetting;
  firstAtMs: number;
  lastAtMs: number;
};

/** The record's answer for one device, as the settings UI reads it. */
export type ControlContestReading = {
  contestedControl(deviceId: string, nowMs: number): ContestedControl | undefined;
};

/**
 * One setting's contest right after the round that started it or counted
 * another round in it: the values `contestedControl` serves for it from then
 * on, with the device it is on and that device's name as the command named it.
 */
export type ControlContestUpdate = ContestedControl & { deviceId: string; deviceName: string };

/**
 * Told each time the record starts a contest or counts another round in one,
 * at that decision. It must return at once and never throw: it rides a
 * command send.
 */
export type ControlContestListener = {
  onContestUpdated(update: ControlContestUpdate): void;
};
