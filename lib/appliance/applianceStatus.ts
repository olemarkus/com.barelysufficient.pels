import type {
  SettingsUiAppliance, SettingsUiApplianceNeed, SettingsUiApplianceRunTarget, SettingsUiApplianceStatus,
} from '../../packages/contracts/src/settingsUi/appliances';
import type { ApplianceCommandReadiness, ApplianceDeviceRead } from '../ports/appliance';
import {
  showsProgramRunning, type ApplianceDeviceState, type ApplianceRun, type ApplianceSession,
  type ApplianceSessionEndReason, type ApplianceSessionPhase,
} from './applianceSession';
import type { ApplianceStateRead } from './applianceSessionStore';

const MINUTE_MS = 60_000;

/** How long after its end a run still shows as done, or as not started. */
export const APPLIANCE_DONE_SHOWN_MS = 12 * 60 * MINUTE_MS;

function armedStart(
  { plan }: Extract<ApplianceSessionPhase, { kind: 'armed' }>,
): Extract<SettingsUiApplianceStatus, { kind: 'armed' }>['start'] {
  if (plan?.kind !== 'wait') return { kind: 'choosing' };
  if (plan.reason === 'prices_incomplete') return { kind: 'waiting_for_prices' };
  if (plan.reason === 'capacity' || plan.reason === 'room_check') return { kind: 'waiting_for_room' };
  return plan.plannedStartMs === null ? { kind: 'choosing' } : { kind: 'planned', atMs: plan.plannedStartMs };
}

/** The estimate PELS planned with stays anchored to the start, plus the time it held the program paused. */
function runTarget(run: ApplianceRun, programMinutes: number, nowMs: number): SettingsUiApplianceRunTarget | undefined {
  if (run.start.kind !== 'sent') return undefined;
  const atMs = run.start.readyByMs;
  const finishMs = run.startedAtMs + (programMinutes + run.pausedMinutes) * MINUTE_MS;
  // Compare displayed minutes so the normal delay until the next tick does not warn on its own.
  return { atMs, mayFinishLate: nowMs >= atMs || Math.floor(finishMs / MINUTE_MS) > Math.floor(atMs / MINUTE_MS) };
}

/**
 * A session's phase as the owner sees it: a pause shows once the machine
 * confirmed it, and stays shown while PELS's resume is on its way; an
 * unconfirmed pause is a program that still runs.
 */
function sessionStatus(
  { phase, programMinutes }: ApplianceSession, device: ApplianceDeviceRead, nowMs: number,
): SettingsUiApplianceStatus {
  const runningStatus = (run: ApplianceRun): SettingsUiApplianceStatus => {
    const target = runTarget(run, programMinutes, nowMs);
    if (target === undefined) return { kind: 'running' };
    return device.showsOwnerStop
      ? { kind: 'running', target }
      : { kind: 'running', target, startedAtMs: run.startedAtMs };
  };
  switch (phase.kind) {
    case 'armed':
      return { kind: 'armed', readyByMs: phase.readyByMs, start: armedStart(phase) };
    case 'start_sent': {
      const target = runTarget(phase.run, programMinutes, nowMs);
      return target === undefined ? { kind: 'starting' } : { kind: 'starting', target };
    }
    case 'running': return runningStatus(phase.run);
    case 'pause_sent': return phase.confirmed ? { kind: 'paused', by: 'pels' } : runningStatus(phase.run);
    case 'resume_sent': return { kind: 'paused', by: 'pels' };
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

/** The ends of a run that never ran, as the owner reads them. */
type Unstarted = NonNullable<Extract<SettingsUiApplianceStatus, { kind: 'idle' }>['unstarted']>;
const UNSTARTED: Partial<Record<ApplianceSessionEndReason, Unstarted['reason']>> = {
  not_started: 'not_started', start_refused: 'start_refused',
  remote_start_withdrawn: 'cancelled', cancelled: 'cancelled', simulated_start: 'simulated_start',
};

function deviceStatus(
  state: ApplianceDeviceState, device: ApplianceDeviceRead, nowMs: number,
): SettingsUiApplianceStatus {
  if (state.session !== null) return sessionStatus(state.session, device, nowMs);
  // A program in progress outranks the last outcome, also one paused at the machine, which PELS did not pause.
  const { observation } = device;
  if (observation.kind === 'read' && observation.state === 'paused') return { kind: 'paused', by: 'machine' };
  if (observation.kind === 'read' && showsProgramRunning(observation)) return { kind: 'running' };
  const { lastEnd } = state;
  if (lastEnd === null || nowMs - lastEnd.atMs >= APPLIANCE_DONE_SHOWN_MS) return { kind: 'idle' };
  if (lastEnd.reason === 'cycle_end') return { kind: 'done', endedAtMs: lastEnd.atMs };
  const unstarted = UNSTARTED[lastEnd.reason];
  return unstarted === undefined ? { kind: 'idle' }
    : { kind: 'idle', unstarted: { reason: unstarted, atMs: lastEnd.atMs } };
}

/**
 * What stops PELS from starting the appliance, first what only the owner's
 * Homey can fix, then the switch at the machine. Remote start matters only
 * while PELS may arm or start a run: while one runs it has no bearing.
 */
function deviceNeed(
  device: ApplianceDeviceRead, readiness: ApplianceCommandReadiness, status: SettingsUiApplianceStatus,
  episodeConsumed: boolean,
): SettingsUiApplianceNeed {
  if (readiness !== 'ready') return readiness;
  const { observation } = device;
  if (observation.kind === 'unreadable') return 'unavailable';
  const canArm = status.kind === 'idle' || status.kind === 'done' || status.kind === 'armed';
  if (!canArm) return 'none';
  if (!observation.remoteStartEnabled) return 'remote_start';
  if (observation.remoteStartOffered) return episodeConsumed && status.kind !== 'armed' ? 'rearm_remote_start' : 'none';
  // A program the owner runs, with no session of PELS's on it, is no machine to make ready.
  return observation.state === 'idle' || observation.state === 'ended' ? 'machine_not_ready' : 'none';
}

/**
 * One appliance as the settings UI shows it, apart from what a command's
 * readiness adds to its need: the owner compares it tick to tick to tell an
 * open page to read again, and asking readiness can read the card inventory.
 */
export function describeApplianceShown(
  device: ApplianceDeviceRead, stateRead: ApplianceStateRead, nowMs: number,
): SettingsUiAppliance {
  return describeApplianceForUi(device, stateRead, 'ready', nowMs);
}

/**
 * One appliance as the settings UI shows it, from the session owner's own
 * record, the device layer's reading and whether a start can be sent.
 */
export function describeApplianceForUi(
  device: ApplianceDeviceRead, stateRead: ApplianceStateRead, startReadiness: ApplianceCommandReadiness,
  nowMs: number,
): SettingsUiAppliance {
  const status: SettingsUiApplianceStatus = stateRead.kind === 'unavailable'
    ? { kind: 'unavailable' } : deviceStatus(stateRead.state, device, nowMs);
  const consumed = stateRead.kind === 'resolved' && stateRead.state.episodeConsumed;
  return {
    id: device.id,
    name: device.name,
    canPause: device.pausable,
    need: deviceNeed(device, startReadiness, status, consumed),
    status,
  };
}
