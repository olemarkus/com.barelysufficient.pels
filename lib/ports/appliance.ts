import type { SettingsUiAppliance, SettingsUiApplianceNeed } from '../../packages/contracts/src/settingsUi/appliances';

/**
 * The seam between the appliance session owner (`lib/appliance/`) and the
 * device layer that reads an appliance's app and runs its Flow action cards
 * (`lib/device/applianceAppActions.ts`). See `notes/appliance-programs.md`.
 */

/**
 * Where the appliance's program is, as its integration reads its app:
 * - `idle`: no program in progress (off, idle, or waiting for a start).
 * - `running`: a program runs.
 * - `progress`: the app shows a program's progress, which reads the same while
 *   a program runs and after one stopped early. Only a change between readings
 *   shows that it runs (`progressMark`).
 * - `paused`, `delayed_start`, `ended` (end of cycle) and `alarm`, as the app
 *   reports them.
 */
export type ApplianceProgramState = 'idle' | 'running' | 'progress' | 'paused' | 'delayed_start' | 'ended' | 'alarm';

/**
 * One appliance reading. `unreadable` when a field the integration needs is
 * missing, malformed or holds a value it does not know; PELS never guesses.
 */
export type ApplianceProgramObservation =
  | { kind: 'unreadable'; capabilityId: string }
  | {
    kind: 'read';
    state: ApplianceProgramState;
    /**
     * The owner's remote-start switch at the machine is on. It may stay on
     * across programs, so one stretch of it on arms one run.
     */
    remoteStartEnabled: boolean;
    /** The switch is on and the machine accepts a remote start now. */
    remoteStartOffered: boolean;
    /** Minutes left of the program as the app reports them, `null` when it reports none. */
    remainingMinutes: number | null;
    /** The progress readings in one comparable string; a change shows that the program advanced. */
    progressMark: string;
  };

export type ApplianceProgramAction = 'start' | 'pause' | 'resume';

/** Start, pause or resume an appliance's program through its own app. Never a stop. */
export type ApplianceProgramCommand = { deviceId: string; action: ApplianceProgramAction };

/**
 * Whether a command can be sent now, or what the owner has to do first: add a
 * Homey API key, give it Flow permission, or update the appliance's app so it
 * offers the card. `unavailable`: the appliance is gone or offline.
 */
export type ApplianceCommandReadiness =
  | 'ready' | Extract<SettingsUiApplianceNeed, 'homey_api_key' | 'flow_permission' | 'app_action' | 'unavailable'>;

/** An appliance PELS reads, from the device layer's last accepted raw read. */
export type ApplianceDeviceRead = {
  id: string;
  name: string;
  /** Its app offers pause and resume cards. */
  pausable: boolean;
  /** Its app shows an owner's stop apart from a program in progress. */
  showsOwnerStop: boolean;
  observation: ApplianceProgramObservation;
};

/** The device layer's appliances, read at each tick. */
export type ApplianceSource = {
  devices(): readonly ApplianceDeviceRead[];
  readiness(deviceId: string, action: ApplianceProgramAction): ApplianceCommandReadiness;
};

/**
 * What became of an appliance command: `sent` once the app accepted the run
 * (not the appliance's confirmation); `unsent` when nothing left PELS (card
 * missing, key not ready or refused, Homey's address unresolved, another
 * action in flight); `refused` when the app answered the run with an error;
 * `unknown` when the request went out and no answer says what came of it;
 * `simulated` when Simulation mode sent nothing on purpose.
 */
export type ApplianceCommandOutcome = 'sent' | 'unsent' | 'refused' | 'unknown' | 'simulated';

/** Where the appliance owner sends its commands (`lib/actuator/`). */
export type ApplianceCommandSink = {
  applyApplianceProgram(command: ApplianceProgramCommand): Promise<Exclude<ApplianceCommandOutcome, 'simulated'>>;
};

/** The appliance owner's clock: its decisions are time-based, like the car-link probe's 30 s heartbeat. */
export const APPLIANCE_TICK_INTERVAL_MS = 30 * 1000;

/**
 * A start, or the resume of PELS's own pause, that the appliance owner asks
 * the planner to admit the way it admits turning a last-resort device back
 * on: room for the full `maximumW` plus the restore buffer under the
 * tightest live limit. `sinceMs` is the session's own identity (its arming
 * for a start, the pause for a resume), so a verdict answers this request and
 * no earlier one. `limitedAtMs`: when PELS paused it, for a resume.
 */
export type ApplianceAdmissionRequest = {
  deviceId: string;
  name: string;
  action: Extract<ApplianceProgramAction, 'start' | 'resume'>;
  sinceMs: number;
  maximumW: number;
  limitedAtMs: number | null;
};

/** What a plan decided on a request it saw (`DevicePlan.applianceVerdicts`). */
export type ApplianceAdmissionVerdict = { request: ApplianceAdmissionRequest; admitted: boolean };

/** A start or resume that left PELS on an appliance with a Maximum power: the planner keeps room for it. */
export type ApplianceStart = { deviceId: string; maximumW: number; atMs: number };

/**
 * The room question as the latest plan answers it (`lib/plan/applianceGridRead.ts`):
 * - `no_limit`: price-only control, with no meter to judge room on: price alone decides;
 * - `unavailable`: no measured plan for this period, so nothing is admitted;
 * - `judged`: the verdicts of the latest measured plan on the requests it saw.
 */
export type ApplianceRoomRead =
  | { kind: 'no_limit' }
  | { kind: 'unavailable' }
  | { kind: 'judged'; verdicts: readonly ApplianceAdmissionVerdict[] };

export type ApplianceGridRead = {
  room: ApplianceRoomRead;
  /**
   * The last-resort lane admitted escalation on the latest measured plan and
   * found no configured last-resort relay left to cut: every limitable device
   * is at its floor and the home is still over its limit.
   */
  lastResortExhausted: boolean;
};

/**
 * The planner as the appliance owner reaches it: the latest plan's read, the
 * requests the owner stands on after each tick (the whole set, replacing the
 * last one), and each start or resume that left PELS.
 */
export type ApplianceAdmission = {
  read(nowMs: number): ApplianceGridRead;
  submit(requests: readonly ApplianceAdmissionRequest[], nowMs: number): void;
  recordStart(start: ApplianceStart): void;
};

/**
 * The appliance owner's read for the settings UI: each appliance it reads,
 * with its status from the owner's own session record.
 */
export type ApplianceUiRead = { readForUi(nowMs: number): SettingsUiAppliance[] };

/**
 * The appliance owner as the app's runtime handles hold it: its settings-UI
 * read, and its tick, which an `appliance_settings` write runs at once.
 */
export type AppliancePrograms = ApplianceUiRead & { tick(nowMs: number): Promise<void> };
