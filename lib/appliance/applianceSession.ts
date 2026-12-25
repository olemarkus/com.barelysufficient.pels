import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import type {
  ApplianceSettings, ApplianceTimeOfDay,
} from '../../packages/shared-domain/src/settings/applianceSettings';
import type {
  ApplianceAdmissionRequest, ApplianceCommandOutcome, ApplianceDeviceRead, ApplianceGridRead,
  ApplianceProgramAction, ApplianceProgramObservation,
} from '../ports/appliance';
import { chooseApplianceStart, readApplianceRoom, type ApplianceStartChoice } from './applianceStartChooser';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** The program length PELS plans for when it has neither seen one end nor read the machine's. */
export const APPLIANCE_DEFAULT_PROGRAM_MINUTES = 180;
/** How long past its longest run a started program is followed before PELS lets it go. */
export const APPLIANCE_SESSION_SLACK_MINUTES = 180;
/** How long past its latest start, or its arming if later, a run PELS could not start stays armed. */
export const APPLIANCE_UNSTARTED_SLACK_MINUTES = 60;
/** How long a resume PELS sent may go unconfirmed before PELS lets the program go. */
export const APPLIANCE_RESUME_CONFIRM_MINUTES = 30;
/**
 * How long after a pause a change in the readings is still no answer: an app
 * that reads its cloud every few minutes can report readings taken before the
 * pause took.
 */
export const APPLIANCE_PAUSE_SETTLE_MINUTES = 10;

/**
 * How PELS knows when a program started: it sent the start (for a run ready
 * by `readyByMs`), it saw the machine go from ready to running, or it first
 * saw the program already running.
 */
export type ApplianceRunStart = { kind: 'sent'; readyByMs: number } | { kind: 'seen' } | { kind: 'joined' };

/** A program in progress. `pausedMinutes`: how long it sat in pauses PELS held, which no length counts. */
export type ApplianceRun = { startedAtMs: number; start: ApplianceRunStart; pausedMinutes: number };

/**
 * Where one program run is. Each command PELS sends is spent in the phase
 * before it goes out, so a restart never sends it twice.
 * - `armed`: waiting for its start, ready by the appliance's `readyBy` time of
 *   day at `readyByMs`. `mark` is the progress reading when it armed, so a
 *   change shows that the owner started it by hand. `plan` is the start the
 *   last tick chose; it is never stored.
 * - `start_sent`, `pause_sent`, `resume_sent`: a command went out, and PELS
 *   waits for the reading that confirms it. `mark` is the reading it is judged
 *   against: only a change after it can contradict it. A pause is resumed by
 *   the end of the hour after `hourMs`, the home's clock hour it went out in.
 * - `running`: the program runs.
 */
export type ApplianceSessionPhase =
  | {
    kind: 'armed'; armedAtMs: number; readyBy: ApplianceTimeOfDay; readyByMs: number; mark: string;
    plan: ApplianceStartChoice | null;
  }
  | { kind: 'start_sent'; run: ApplianceRun; mark: string }
  | { kind: 'running'; run: ApplianceRun }
  | {
    kind: 'pause_sent'; run: ApplianceRun; atMs: number; hourMs: number; mark: string;
    confirmed: boolean; settled: boolean;
  }
  | { kind: 'resume_sent'; run: ApplianceRun; atMs: number; mark: string };

export type ApplianceSession = {
  /** The longest the program may run, fixed when the session opens. */
  programMinutes: number;
  /** `observe`: an owner action or a refused command ended PELS's control; PELS sends no more than a resume. */
  control: 'full' | 'observe';
  phase: ApplianceSessionPhase;
};

export const APPLIANCE_SESSION_END_REASONS = [
  'cycle_end', 'owner_started', 'owner_paused', 'owner_stopped', 'remote_start_withdrawn', 'start_refused',
  'resume_refused', 'resume_unconfirmed', 'not_started', 'clock_limit', 'simulated_start', 'cancelled', 'disabled',
] as const;
export type ApplianceSessionEndReason = typeof APPLIANCE_SESSION_END_REASONS[number];

/**
 * What the appliance owner keeps per appliance (`appliance_sessions`).
 * `episodeConsumed`: the owner's remote-start switch at the machine has
 * armed a run, or the owner ran a program while it was on. A run arms once
 * per stretch of the switch on: only a reading with it off starts a new one.
 * `lastPauseHourMs`: the home's clock hour of the last pause PELS sent this
 * appliance, whatever came of it: at most one pause per hour.
 * `leftToOwner`: the owner paused the program in progress, or PELS let it
 * go, so PELS leaves that program alone until the machine shows a new run.
 * `longestProgramMinutes`: the longest program PELS has seen from its start
 * to its end of cycle on this appliance, less its pauses; `null` before one.
 */
export type ApplianceDeviceState = {
  episodeConsumed: boolean;
  session: ApplianceSession | null;
  lastEnd: { atMs: number; reason: ApplianceSessionEndReason } | null;
  lastPauseHourMs: number | null;
  leftToOwner: boolean;
  longestProgramMinutes: number | null;
};

export const EMPTY_APPLIANCE_DEVICE_STATE: ApplianceDeviceState = {
  episodeConsumed: false, session: null, lastEnd: null, lastPauseHourMs: null, leftToOwner: false,
  longestProgramMinutes: null,
};

/**
 * The session ends that leave a program in progress the owner's until the
 * machine shows a new run. An owner stop is not one: PELS sees it only once
 * the machine reads idle, which is that new run's start.
 */
const LEAVES_PROGRAM_TO_OWNER: ReadonlySet<ApplianceSessionEndReason> = new Set([
  'owner_paused', 'resume_refused', 'resume_unconfirmed', 'clock_limit', 'disabled',
]);

/** A structured log event the session decided; the owner logs it with the device id. */
export type ApplianceSessionEvent = { event: string } & Record<string, unknown>;

/** One appliance's inputs at a tick, all resolved by their owners. */
export type ApplianceTickInput = {
  nowMs: number;
  /** The start of the home's clock hour at `nowMs`. */
  hourStartMs: number;
  device: ApplianceDeviceRead;
  settings: ApplianceSettings;
  /** The next occurrence of the appliance's ready-by time of day. */
  readyByMs: number;
  prices: readonly PriceHorizonEntry[];
  grid: ApplianceGridRead;
};

/**
 * Why a command goes out: a start at the cheapest time, at the cheapest time
 * once the planner found room after it had none, or at the latest start; a
 * pause as the last resort; a resume once there is room, at the hour limit,
 * of a pause that never showed, or before PELS gives up its authority to hold
 * the pause (the clock net, the switch-off, or pause turned off).
 */
export type ApplianceCommandReason =
  | 'cheapest' | 'capacity_room' | 'latest_start' | 'last_resort' | 'room' | 'hour_limit' | 'pause_unconfirmed'
  | 'release';

/**
 * One tick's answer. `send`: the state already spent the command; `unspent`
 * is the state it was decided on, byte for byte, which a command that cannot
 * leave PELS gives back, so a blocked command writes nothing tick after tick.
 * `request`: the start or resume the planner must admit (a `hold` that waits
 * for it), or admitted (a `send` it let go); `null` when none applies.
 */
export type ApplianceTickDecision =
  | {
    kind: 'hold'; state: ApplianceDeviceState; events: ApplianceSessionEvent[];
    request: ApplianceAdmissionRequest | null;
  }
  | {
    kind: 'send'; state: ApplianceDeviceState; command: ApplianceProgramAction; reason: ApplianceCommandReason;
    unspent: ApplianceDeviceState; events: ApplianceSessionEvent[]; request: ApplianceAdmissionRequest | null;
  };

type Read = Extract<ApplianceProgramObservation, { kind: 'read' }>;
type Phase<K extends ApplianceSessionPhase['kind']> = Extract<ApplianceSessionPhase, { kind: K }>;

type AdmissionAsk = ApplianceAdmissionRequest | null;
type Step =
  | { kind: 'keep'; session: ApplianceSession; request: AdmissionAsk }
  | {
    kind: 'send'; session: ApplianceSession; command: ApplianceProgramAction; reason: ApplianceCommandReason;
    request: AdmissionAsk;
  }
  | { kind: 'end'; reason: ApplianceSessionEndReason };
const keep = (session: ApplianceSession, request: AdmissionAsk = null): Step => ({ kind: 'keep', session, request });
const send = (
  session: ApplianceSession, command: ApplianceProgramAction, reason: ApplianceCommandReason,
  request: AdmissionAsk = null,
): Step => ({ kind: 'send', session, command, reason, request });
const end = (reason: ApplianceSessionEndReason): Step => ({ kind: 'end', reason });
const withPhase = (session: ApplianceSession, phase: ApplianceSessionPhase): ApplianceSession => (
  { ...session, phase }
);
const running = (session: ApplianceSession, run: ApplianceRun): ApplianceSession => (
  withPhase(session, { kind: 'running', run })
);
const minutesSince = (atMs: number, nowMs: number): number => Math.max(0, nowMs - atMs) / MINUTE_MS;

const isPausable = (input: ApplianceTickInput): boolean => input.device.pausable && input.settings.pauseEnabled;
const isNotRunning = (read: Read): boolean => read.state === 'idle' || read.state === 'ended';
/**
 * The machine shows a program running, whoever started it: it reads running,
 * or shows progress it offers no start on while remote start is on (with it
 * off, Home Connect shows a selected program that has not begun the same way).
 */
export const showsProgramRunning = (read: Read): boolean => read.state === 'running'
  || (read.state === 'progress' && read.remoteStartEnabled && !read.remoteStartOffered);
/** A program that left running: through its end of cycle, or stopped by the owner straight to idle. */
const leftRunning = (read: Read): ApplianceSessionEndReason => (read.state === 'ended' ? 'cycle_end' : 'owner_stopped');
const advanced = (read: Read, mark: string): boolean => read.state === 'running'
  || (read.state === 'progress' && read.progressMark !== mark);
/** A session PELS opened to start a program: the armed run, and the program it started. */
const startedByPels = ({ phase }: ApplianceSession): boolean => (
  phase.kind === 'armed' || phase.run.start.kind === 'sent'
);

/**
 * The longest the program may run: the longest PELS has seen on this
 * appliance, or the machine's own reading of the selected program when it is
 * ready for a remote start and reads longer.
 */
function programMinutes(state: ApplianceDeviceState, read: Read): number {
  const reading = read.remoteStartOffered && read.remainingMinutes !== null && read.remainingMinutes > 0
    ? read.remainingMinutes : null;
  const known = [state.longestProgramMinutes, reading].filter((minutes): minutes is number => minutes !== null);
  return known.length === 0 ? APPLIANCE_DEFAULT_PROGRAM_MINUTES : Math.max(...known);
}

/**
 * The start or resume the planner admits like a last-resort start, with room
 * for the whole Maximum power: none without a Maximum power, or under
 * price-only control, where no room check applies.
 */
function admissionRequest(
  input: ApplianceTickInput, action: ApplianceAdmissionRequest['action'], sinceMs: number, limitedAtMs: number | null,
): AdmissionAsk {
  const { maximumW } = input.settings;
  if (maximumW === undefined || input.grid.room.kind === 'no_limit') return null;
  return { deviceId: input.device.id, name: input.device.name, action, sinceMs, maximumW, limitedAtMs };
}

/** The owner started a program by hand: a pausable appliance stays PELS's to pause and resume. */
function ownerStarted(session: ApplianceSession, input: ApplianceTickInput): Step {
  if (!isPausable(input)) return end('owner_started');
  return keep(running(session, { startedAtMs: input.nowMs, start: { kind: 'seen' }, pausedMinutes: 0 }));
}

function stepArmed(session: ApplianceSession, phase: Phase<'armed'>, read: Read, input: ApplianceTickInput): Step {
  if (advanced(read, phase.mark) || read.state === 'paused') return ownerStarted(session, input);
  if (read.state === 'delayed_start') return end('owner_started');
  if (!read.remoteStartOffered) return end('remote_start_withdrawn');
  const { nowMs } = input;
  const request = admissionRequest(input, 'start', phase.armedAtMs, null);
  const choice = chooseApplianceStart(
    nowMs, phase.readyByMs - session.programMinutes * MINUTE_MS, session.programMinutes, input.prices,
    readApplianceRoom(request, input.grid.room),
  );
  if (choice.kind === 'wait') {
    const asks = choice.reason === 'capacity' || choice.reason === 'room_check';
    return keep(withPhase(session, { ...phase, plan: choice }), asks ? request : null);
  }
  const reason = choice.reason === 'cheapest' && phase.plan?.reason === 'capacity' ? 'capacity_room' : choice.reason;
  const start: ApplianceRunStart = { kind: 'sent', readyByMs: phase.readyByMs };
  const run: ApplianceRun = { startedAtMs: nowMs, start, pausedMinutes: 0 };
  const sent = withPhase(session, { kind: 'start_sent', run, mark: read.progressMark });
  return send(sent, 'start', reason, choice.reason === 'cheapest' ? request : null);
}

function stepRunning(
  session: ApplianceSession, phase: Phase<'running'>, read: Read, input: ApplianceTickInput,
  lastPauseHourMs: number | null,
): Step {
  if (isNotRunning(read)) return end(leftRunning(read));
  if (read.state === 'paused') return end('owner_paused');
  const { nowMs, hourStartMs } = input;
  if (!isPausable(input) || session.control !== 'full' || !input.grid.lastResortExhausted
    || lastPauseHourMs === hourStartMs) return keep(session);
  return send(withPhase(session, {
    kind: 'pause_sent', run: phase.run, atMs: nowMs, hourMs: hourStartMs, mark: read.progressMark,
    confirmed: false, settled: false,
  }), 'pause', 'last_resort');
}

/**
 * A pause is resumed once the home is no longer past its last resort and the
 * planner admits the program again at its full Maximum power (`request`),
 * and in any case by the end of the hour after the pause hour. With pause off
 * PELS has no authority to hold it, so it resumes it at once. None needs a
 * reading.
 */
function resumeDue(
  phase: Phase<'pause_sent'>, input: ApplianceTickInput,
): { reason: ApplianceCommandReason | null; request: AdmissionAsk } {
  const { nowMs } = input;
  if (nowMs >= phase.hourMs + 2 * HOUR_MS) {
    return { reason: phase.confirmed ? 'hour_limit' : 'pause_unconfirmed', request: null };
  }
  if (!isPausable(input)) return { reason: 'release', request: null };
  if (!phase.confirmed || input.grid.lastResortExhausted) return { reason: null, request: null };
  const request = admissionRequest(input, 'resume', phase.atMs, phase.atMs);
  return { reason: readApplianceRoom(request, input.grid.room) === 'admitted' ? 'room' : null, request };
}

/** Send the resume of PELS's own pause; the time it held a confirmed pause is no part of the program. */
function sendResume(
  session: ApplianceSession, phase: Phase<'pause_sent'>, mark: string, nowMs: number, reason: ApplianceCommandReason,
  request: AdmissionAsk,
): Step {
  const pausedMinutes = phase.run.pausedMinutes + (phase.confirmed ? minutesSince(phase.atMs, nowMs) : 0);
  const run = { ...phase.run, pausedMinutes };
  return send(withPhase(session, { kind: 'resume_sent', run, atMs: nowMs, mark }), 'resume', reason, request);
}

function resumeWhenDue(
  session: ApplianceSession, phase: Phase<'pause_sent'>, mark: string, input: ApplianceTickInput,
): Step {
  const { reason, request } = resumeDue(phase, input);
  return reason === null ? keep(withPhase(session, phase), request)
    : sendResume(session, phase, mark, input.nowMs, reason, request);
}

/**
 * PELS's pause is in force until it sends the resume: a Paused reading is its
 * own, whatever came before. A change past the settle window is judged
 * against the readings at the settle, never against the pause itself.
 */
function stepPauseSent(
  session: ApplianceSession, phase: Phase<'pause_sent'>, read: Read, input: ApplianceTickInput,
): Step {
  if (isNotRunning(read)) return end(leftRunning(read));
  const { nowMs } = input;
  if (read.state === 'paused') return resumeWhenDue(session, { ...phase, confirmed: true }, read.progressMark, input);
  if (phase.confirmed) {
    // The owner resumed it.
    const pausedMinutes = phase.run.pausedMinutes + minutesSince(phase.atMs, nowMs);
    return keep(running(session, { ...phase.run, pausedMinutes }));
  }
  // With pause off the settle has nothing left to decide: the resume goes out now.
  if (isPausable(input) && nowMs - phase.atMs >= APPLIANCE_PAUSE_SETTLE_MINUTES * MINUTE_MS) {
    if (!phase.settled) return keep(withPhase(session, { ...phase, mark: read.progressMark, settled: true }));
    // It ran on: no further pause, though the resume of this one still goes out.
    if (read.progressMark !== phase.mark && session.control === 'full') return keep({ ...session, control: 'observe' });
  }
  return resumeWhenDue(session, phase, read.progressMark, input);
}

function stepResumeSent(session: ApplianceSession, phase: Phase<'resume_sent'>, read: Read, nowMs: number): Step {
  if (isNotRunning(read)) return end(leftRunning(read));
  if (read.state !== 'paused') return keep(running(session, phase.run));
  return nowMs - phase.atMs >= APPLIANCE_RESUME_CONFIRM_MINUTES * MINUTE_MS ? end('resume_unconfirmed') : keep(session);
}

function stepStartSent(session: ApplianceSession, phase: Phase<'start_sent'>, read: Read): Step {
  if (read.state === 'paused') return end('owner_paused');
  if (read.state === 'ended') return end('cycle_end');
  return advanced(read, phase.mark) ? keep(running(session, phase.run)) : keep(session);
}

/**
 * The clock safety net: a session never outlives its program, whatever the
 * readings say. An unstarted run counts from its latest start, or from its
 * arming when it armed later: such a run starts at once. A started run counts
 * from its start, the pauses PELS held left out.
 */
function pastClockLimit(session: ApplianceSession, nowMs: number): ApplianceSessionEndReason | null {
  const { phase } = session;
  if (phase.kind === 'armed') {
    const fromMs = Math.max(phase.readyByMs - session.programMinutes * MINUTE_MS, phase.armedAtMs);
    return nowMs > fromMs + APPLIANCE_UNSTARTED_SLACK_MINUTES * MINUTE_MS ? 'not_started' : null;
  }
  const { run } = phase;
  // A pause PELS holds counts as held until its resume, as the resume will count it.
  const holding = phase.kind === 'pause_sent' && phase.confirmed ? minutesSince(phase.atMs, nowMs) : 0;
  const limitMinutes = session.programMinutes + run.pausedMinutes + holding + APPLIANCE_SESSION_SLACK_MINUTES;
  return nowMs > run.startedAtMs + limitMinutes * MINUTE_MS ? 'clock_limit' : null;
}

/** End the session, but resume PELS's own pause first: a pause PELS sent is never left in force. */
function release(session: ApplianceSession, reason: ApplianceSessionEndReason, nowMs: number): Step {
  const { phase } = session;
  if (phase.kind !== 'pause_sent') return end(reason);
  return sendResume({ ...session, control: 'observe' }, phase, phase.mark, nowMs, 'release', null);
}

type Followed = { session: ApplianceSession; events: ApplianceSessionEvent[] };

/** An armed run follows the appliance's Ready by setting, counted from when it changed. */
function followReadyBy(session: ApplianceSession, input: ApplianceTickInput): Followed {
  const { phase } = session;
  if (phase.kind !== 'armed' || phase.readyBy === input.settings.readyBy) return { session, events: [] };
  return {
    session: withPhase(session, {
      ...phase, readyBy: input.settings.readyBy, readyByMs: input.readyByMs, armedAtMs: input.nowMs,
    }),
    events: [{ event: 'appliance_ready_by_changed', readyByMs: input.readyByMs, previousReadyByMs: phase.readyByMs }],
  };
}

function stepSession(
  session: ApplianceSession, read: Read | null, input: ApplianceTickInput, lastPauseHourMs: number | null,
): Step {
  const { nowMs } = input;
  // Switched off: an armed run is cancelled, and a program PELS started is left to the owner.
  const switchedOff = session.phase.kind === 'armed' ? 'cancelled' : 'disabled';
  const forced = pastClockLimit(session, nowMs)
    ?? (!input.settings.enabled && startedByPels(session) ? switchedOff : null);
  if (forced !== null) return release(session, forced, nowMs);
  const { phase } = session;
  if (read === null) {
    return phase.kind === 'pause_sent' ? resumeWhenDue(session, phase, phase.mark, input) : keep(session);
  }
  switch (phase.kind) {
    case 'armed': return stepArmed(session, phase, read, input);
    case 'start_sent': return stepStartSent(session, phase, read);
    case 'running': return stepRunning(session, phase, read, input, lastPauseHourMs);
    case 'pause_sent': return stepPauseSent(session, phase, read, input);
    case 'resume_sent': return stepResumeSent(session, phase, read, nowMs);
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

type Opened = { state: ApplianceDeviceState; events: ApplianceSessionEvent[] };

/** No session: arm on a remote start the owner offered, or follow a program the owner started by hand. */
function openSession(state: ApplianceDeviceState, read: Read, input: ApplianceTickInput): Opened {
  const { nowMs, settings } = input;
  // A program the owner runs while the switch is on spends that stretch, however PELS first sees it.
  const consumed = state.episodeConsumed || (read.remoteStartEnabled && showsProgramRunning(read));
  const programLength = programMinutes(state, read);
  if (read.state === 'running' && isPausable(input) && !state.leftToOwner) {
    const run: ApplianceRun = { startedAtMs: nowMs, start: { kind: 'joined' }, pausedMinutes: 0 };
    const session: ApplianceSession = {
      programMinutes: programLength, control: 'full', phase: { kind: 'running', run },
    };
    return {
      state: { ...state, episodeConsumed: consumed, session },
      events: [{ event: 'appliance_session_armed', origin: 'hand_start' }],
    };
  }
  // Home Connect offers its start on a selected program at 0%, which reads as progress.
  const startable = read.state === 'idle' || read.state === 'ended' || read.state === 'progress';
  if (!settings.enabled || !read.remoteStartOffered || consumed || !startable) {
    return { state: { ...state, episodeConsumed: consumed }, events: [] };
  }
  const phase: ApplianceSessionPhase = {
    kind: 'armed', armedAtMs: nowMs, readyBy: settings.readyBy, readyByMs: input.readyByMs, mark: read.progressMark,
    plan: null,
  };
  return {
    state: { ...state, episodeConsumed: true, session: { programMinutes: programLength, control: 'full', phase } },
    events: [{ event: 'appliance_session_armed', origin: 'machine', readyByMs: input.readyByMs }],
  };
}

function plannedEvents(before: ApplianceSessionPhase, after: Phase<'armed'>): ApplianceSessionEvent[] {
  const { plan } = after;
  if (plan === null || (before.kind === 'armed' && JSON.stringify(before.plan) === JSON.stringify(plan))) return [];
  return [{
    event: 'appliance_start_planned', reason: plan.reason,
    plannedStartMs: plan.kind === 'wait' ? plan.plannedStartMs : null, readyByMs: after.readyByMs,
  }];
}

function describeStep(before: ApplianceSession, step: Step): ApplianceSessionEvent[] {
  if (step.kind === 'end') return [{ event: 'appliance_session_ended', reason: step.reason, phase: before.phase.kind }];
  const after = step.session;
  const pauseConfirmed = before.phase.kind === 'pause_sent' && after.phase.kind === 'pause_sent'
    && !before.phase.confirmed && after.phase.confirmed;
  return [
    ...(after.phase.kind === 'armed' ? plannedEvents(before.phase, after.phase) : []),
    ...(before.control === 'full' && after.control === 'observe' && step.kind === 'keep'
      ? [{ event: 'appliance_pause_not_applied', reason: 'ran_on', phase: before.phase.kind }] : []),
    ...(before.phase.kind !== 'running' && after.phase.kind === 'running'
      ? [{ event: 'appliance_program_running', after: before.phase.kind }] : []),
    ...(pauseConfirmed ? [{ event: 'appliance_pause_confirmed' }] : []),
  ];
}

/**
 * A program seen through to its end of cycle, from a start PELS saw, sets
 * the longest program when it ran longer, its pauses left out. A start that
 * never showed running is no length, nor is a program first seen mid-run.
 */
function longestAfter(state: ApplianceDeviceState, reason: ApplianceSessionEndReason, nowMs: number): number | null {
  const phase = state.session?.phase;
  const longest = state.longestProgramMinutes;
  if (reason !== 'cycle_end' || phase === undefined || phase.kind === 'armed' || phase.kind === 'start_sent'
    || phase.run.start.kind === 'joined') return longest;
  const ran = Math.round(minutesSince(phase.run.startedAtMs, nowMs) - phase.run.pausedMinutes);
  return longest === null ? ran : Math.max(longest, ran);
}

function ended(state: ApplianceDeviceState, reason: ApplianceSessionEndReason, nowMs: number): ApplianceDeviceState {
  return {
    ...state, session: null, lastEnd: { atMs: nowMs, reason },
    leftToOwner: state.leftToOwner || LEAVES_PROGRAM_TO_OWNER.has(reason),
  };
}

function afterStep(state: ApplianceDeviceState, step: Step, read: Read | null, nowMs: number): ApplianceDeviceState {
  if (step.kind === 'end') {
    // A program the owner ran while the switch is on spends that stretch too.
    const spends = step.reason === 'owner_started' && read?.remoteStartEnabled === true;
    return {
      ...ended(state, step.reason, nowMs), longestProgramMinutes: longestAfter(state, step.reason, nowMs),
      episodeConsumed: state.episodeConsumed || spends,
    };
  }
  const { phase } = step.session;
  const paused = step.kind === 'send' && phase.kind === 'pause_sent';
  return { ...state, session: step.session, ...(paused ? { lastPauseHourMs: phase.hourMs } : {}) };
}

/**
 * One appliance at one tick: open, advance or end its session, and say which
 * command, if any, to send now. Pure: the owner persists the returned state
 * before it sends the command (`ApplianceController`). An unreadable machine
 * still meets the clock net, the switch and the resume of PELS's own pause.
 */
export function decideApplianceTick(state: ApplianceDeviceState, input: ApplianceTickInput): ApplianceTickDecision {
  const { observation } = input.device;
  const read = observation.kind === 'read' ? observation : null;
  const offered = read === null ? state : {
    ...state,
    // One stretch of the owner's remote-start switch arms one run; only a reading with it off starts the next.
    episodeConsumed: state.episodeConsumed && read.remoteStartEnabled,
    // A program left to the owner stays theirs until the machine shows a new run.
    leftToOwner: state.leftToOwner && !isNotRunning(read) && !read.remoteStartOffered,
  };
  if (offered.session === null) {
    return read === null ? { kind: 'hold', state: offered, events: [], request: null }
      : { kind: 'hold', ...openSession(offered, read, input), request: null };
  }
  const followed = followReadyBy(offered.session, input);
  // A blocked command gives back the moved run, so the move logs once.
  const decidedOn = { ...offered, session: followed.session };
  const step = stepSession(followed.session, read, input, offered.lastPauseHourMs);
  const after = afterStep(decidedOn, step, read, input.nowMs);
  const events = [...followed.events, ...describeStep(followed.session, step)];
  if (step.kind === 'send') {
    return {
      kind: 'send', state: after, command: step.command, reason: step.reason, unspent: decidedOn, events,
      request: step.request,
    };
  }
  return { kind: 'hold', state: after, events, request: step.kind === 'keep' ? step.request : null };
}

/** What became of a command the session spent and that left PELS, or was simulated. */
export type ApplianceDelivery = Exclude<ApplianceCommandOutcome, 'unsent'>;

function deliveredState(
  state: ApplianceDeviceState, command: ApplianceProgramAction, delivery: ApplianceDelivery, nowMs: number,
): ApplianceDeviceState {
  const { session } = state;
  if (session === null || delivery === 'sent' || delivery === 'unknown') return state;
  // A simulated start leaves the program to the owner: nothing more to decide for it.
  if (command === 'start') return ended(state, delivery === 'simulated' ? 'simulated_start' : 'start_refused', nowMs);
  // A resume always goes out, since the pause it undoes was real: only a refusal answers here.
  if (command === 'resume') return ended(state, 'resume_refused', nowMs);
  const { phase } = session;
  if (phase.kind !== 'pause_sent') return state;
  // Simulated: the program runs on, and the hour's one pause is spent as a live one would be.
  // Refused: the hour's one attempt is spent, and the program is the owner's.
  const back = running(session, phase.run);
  return { ...state, session: delivery === 'simulated' ? back : { ...back, control: 'observe' } };
}

export type ApplianceDeliveryOutcome = { state: ApplianceDeviceState; events: ApplianceSessionEvent[] };

/**
 * Apply a spent command's outcome. Sent or unknown keep it spent: PELS never
 * sends the same command again on a missing answer. A command that never left
 * PELS takes the decision's `unspent` state instead. Refused (the app
 * answered with an error) ends PELS's control: a refused start or resume
 * ends the session, a refused pause leaves the program to the owner.
 * Simulated decides on as if the program ran on.
 */
export function applyApplianceDelivery(
  state: ApplianceDeviceState, command: ApplianceProgramAction, delivery: ApplianceDelivery, nowMs: number,
): ApplianceDeliveryOutcome {
  const after = deliveredState(state, command, delivery, nowMs);
  const before = state.session;
  if (before === null) return { state: after, events: [] };
  const endEvent = after.session === null && after.lastEnd !== null && after.lastEnd !== state.lastEnd
    ? [{ event: 'appliance_session_ended', reason: after.lastEnd.reason, after: command }] : [];
  const notApplied = before.control === 'full' && after.session?.control === 'observe'
    ? [{ event: 'appliance_pause_not_applied', reason: delivery, phase: before.phase.kind }] : [];
  return { state: after, events: [...endEvent, ...notApplied] };
}
