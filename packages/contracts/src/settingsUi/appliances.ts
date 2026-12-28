/**
 * The appliances PELS starts once at a cheap time (a dishwasher's program), as
 * `/ui_devices` serves them for the settings UI's appliance page. Resolved by
 * the appliance owner (`lib/appliance/`); the UI renders it and never reads
 * the runtime's session record. See `notes/appliance-programs.md`.
 */

/** The requested finish time of a run PELS started and whether the planned duration puts it at risk. */
export type SettingsUiApplianceRunTarget = { atMs: number; mayFinishLate: boolean };

/**
 * Where the appliance's run is, as PELS holds it:
 * - `idle`: no run armed and none in progress. `unstarted`: the last run
 *   ended without running, within the last few hours: PELS could not start it
 *   by its latest start, the app refused the start, the run was cancelled, or
 *   PELS simulated the start.
 * - `armed`: a run waits for its start, with target `readyByMs`. `start` says when:
 *   `planned` at the cheapest start PELS chose, `choosing` before the first decision,
 *   `waiting_for_prices` when price coverage is incomplete, and `waiting_for_room`
 *   while the cheapest start is now but the capacity period has no room for the program's start.
 * - `starting`: PELS sent the start for the requested finish target and waits
 *   for the machine to show it.
 * - `running`: a program runs, started by PELS or by the owner, whether or
 *   not PELS holds a session for it. PELS-started runs carry their requested
 *   finish target. They also carry `startedAtMs` when the app cannot distinguish
 *   an owner's stop from a run.
 * - `paused`: `by: 'pels'` when PELS paused the program as a last resort and
 *   resumes it; `by: 'machine'` when the machine reports a pause PELS did not
 *   send (the owner's, at the machine), which PELS does not resume.
 * - `done`: the last run reached its end of cycle at `endedAtMs`, within the
 *   last few hours. Neither it nor `unstarted` shows while a program runs or
 *   is paused at the machine.
 * - `unavailable`: PELS cannot read its own record of this appliance's runs,
 *   so it starts nothing until it can.
 */
export type SettingsUiApplianceStatus =
  | {
    kind: 'idle';
    unstarted?: { reason: 'not_started' | 'start_refused' | 'cancelled' | 'simulated_start'; atMs: number };
  }
  | {
    kind: 'armed';
    readyByMs: number;
    start: { kind: 'planned'; atMs: number } | { kind: 'choosing' | 'waiting_for_prices' | 'waiting_for_room' };
  }
  | { kind: 'starting'; target?: SettingsUiApplianceRunTarget }
  | { kind: 'running'; target?: SettingsUiApplianceRunTarget; startedAtMs?: number }
  | { kind: 'paused'; by: 'pels' | 'machine' }
  | { kind: 'done'; endedAtMs: number }
  | { kind: 'unavailable' };

/**
 * What the owner has to do before PELS can start the appliance:
 * - `homey_api_key`, `flow_permission`: add a Homey API key, or one with Flow
 *   permission.
 * - `app_action`: the appliance's app does not offer the start card; update it.
 * - `remote_start`: turn on remote start at the machine.
 * - `machine_not_ready`: remote start is on, but the machine is not ready to
 *   start: select a program and leave it ready.
 * - `rearm_remote_start`: the machine offers a start, but this stretch of
 *   remote start already armed a run: turn remote start off and on again.
 * - `unavailable`: the appliance is offline, or PELS cannot read it now.
 */
export type SettingsUiApplianceNeed =
  | 'none' | 'homey_api_key' | 'flow_permission' | 'app_action' | 'remote_start' | 'machine_not_ready'
  | 'rearm_remote_start' | 'unavailable';

export type SettingsUiAppliance = {
  id: string;
  name: string;
  /** Its app offers pause and resume, so PELS may pause it as a last resort. */
  canPause: boolean;
  need: SettingsUiApplianceNeed;
  status: SettingsUiApplianceStatus;
};
