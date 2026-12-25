import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { SettingsPort } from '../ports/homeyRuntime';
import { isApplianceTimeOfDay } from '../../packages/shared-domain/src/settings/applianceSettings';
import {
  APPLIANCE_SESSION_END_REASONS, EMPTY_APPLIANCE_DEVICE_STATE, type ApplianceDeviceState, type ApplianceSession,
  type ApplianceSessionPhase,
} from './applianceSession';

/** Runtime-owned: the appliance sessions, their remote-start offers, pauses and learnt program lengths. */
export const APPLIANCE_SESSIONS = 'appliance_sessions';

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isNullableNumber = (value: unknown): value is number | null => value === null || isFiniteNumber(value);
const isPositive = (value: unknown): value is number => isFiniteNumber(value) && value > 0;
const isString = (value: unknown): value is string => typeof value === 'string';
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const hasFields = (value: unknown, checks: Readonly<Record<string, (field: unknown) => boolean>>): boolean => (
  isUnknownRecord(value) && Object.entries(checks).every(([key, check]) => check(value[key]))
);

const isRunStart = (value: unknown): boolean => isUnknownRecord(value)
  && (value.kind === 'seen' || value.kind === 'joined' || (value.kind === 'sent' && isFiniteNumber(value.readyByMs)));
const isRun = (value: unknown): boolean => hasFields(value, {
  startedAtMs: isFiniteNumber, start: isRunStart, pausedMinutes: (minutes) => isFiniteNumber(minutes) && minutes >= 0,
});

const PHASE_FIELDS: Record<ApplianceSessionPhase['kind'], Readonly<Record<string, (field: unknown) => boolean>>> = {
  armed: { armedAtMs: isFiniteNumber, readyBy: isApplianceTimeOfDay, readyByMs: isFiniteNumber, mark: isString },
  start_sent: { run: isRun, mark: isString },
  running: { run: isRun },
  pause_sent: {
    run: isRun, atMs: isFiniteNumber, hourMs: isFiniteNumber, mark: isString, confirmed: isBoolean, settled: isBoolean,
  },
  resume_sent: { run: isRun, atMs: isFiniteNumber, mark: isString },
};

/** A stored phase; an armed run reads with no plan, which its next tick chooses again. */
function readPhase(value: unknown): ApplianceSessionPhase | undefined {
  if (!isUnknownRecord(value) || !isString(value.kind) || !Object.hasOwn(PHASE_FIELDS, value.kind)) return undefined;
  const kind = value.kind as ApplianceSessionPhase['kind'];
  const checks = PHASE_FIELDS[kind];
  if (!hasFields(value, checks)) return undefined;
  const phase = Object.fromEntries(['kind', ...Object.keys(checks)].map((key) => [key, value[key]]));
  return (kind === 'armed' ? { ...phase, plan: null } : phase) as ApplianceSessionPhase;
}

const isControl = (value: unknown): value is ApplianceSession['control'] => value === 'full' || value === 'observe';

function readSession(value: unknown): ApplianceSession | undefined {
  if (!isUnknownRecord(value) || !isPositive(value.programMinutes) || !isControl(value.control)) return undefined;
  const phase = readPhase(value.phase);
  return phase && { programMinutes: value.programMinutes, control: value.control, phase };
}

const isLastEnd = (value: unknown): value is ApplianceDeviceState['lastEnd'] => value === null
  || hasFields(value, {
    atMs: isFiniteNumber, reason: (reason) => (APPLIANCE_SESSION_END_REASONS as readonly unknown[]).includes(reason),
  });

/** A stored appliance record, or `unreadable` when any field is missing or malformed. */
function readDeviceState(value: unknown): ApplianceDeviceState | 'unreadable' {
  if (!hasFields(value, {
    episodeConsumed: isBoolean, lastEnd: isLastEnd, lastPauseHourMs: isNullableNumber, leftToOwner: isBoolean,
    longestProgramMinutes: (minutes) => minutes === null || isPositive(minutes),
  }) || !isUnknownRecord(value)) return 'unreadable';
  const session = value.session === null ? null : readSession(value.session);
  if (session === undefined) return 'unreadable';
  return {
    episodeConsumed: value.episodeConsumed as boolean, session,
    lastEnd: value.lastEnd as ApplianceDeviceState['lastEnd'],
    lastPauseHourMs: value.lastPauseHourMs as number | null, leftToOwner: value.leftToOwner as boolean,
    longestProgramMinutes: value.longestProgramMinutes as number | null,
  };
}

/** What is stored of a state: an armed run's plan is chosen again every tick. */
function storedState(state: ApplianceDeviceState): ApplianceDeviceState {
  const phase = state.session?.phase;
  if (phase?.kind !== 'armed' || phase.plan === null) return state;
  return { ...state, session: { ...state.session!, phase: { ...phase, plan: null } } };
}

/**
 * One appliance's persisted state: `unavailable` when the store could not be
 * read or holds an entry PELS cannot read. Nothing may arm or start then,
 * since an empty stand-in could start a run a second time.
 */
export type ApplianceStateRead = { kind: 'resolved'; state: ApplianceDeviceState } | { kind: 'unavailable' };

/**
 * The owner of `appliance_sessions`. It reads the key once, keeps it in
 * memory and writes every change through before a command goes out. A read
 * that fails is tried again on the next access; a never-written key is an
 * empty store.
 */
export class ApplianceSessionStore {
  private devices: Map<string, ApplianceDeviceState | 'unreadable'> | null = null;

  constructor(private readonly settings: SettingsPort) {}

  read(deviceId: string): ApplianceStateRead {
    const devices = this.load();
    const entry = devices?.get(deviceId);
    if (devices === null || entry === 'unreadable') return { kind: 'unavailable' };
    return { kind: 'resolved', state: entry ?? EMPTY_APPLIANCE_DEVICE_STATE };
  }

  /** Persist one appliance's state; throws when the store is unavailable, so nothing is sent on it. */
  write(deviceId: string, state: ApplianceDeviceState): void {
    const devices = this.load();
    if (devices === null) throw new Error('The appliance sessions are unreadable.');
    const previous = devices.get(deviceId);
    const next = new Map(devices).set(deviceId, state);
    // A change to what is never stored, such as a new plan, stays in memory.
    if (previous !== undefined && previous !== 'unreadable'
      && JSON.stringify(storedState(previous)) === JSON.stringify(storedState(state))) {
      this.devices = next;
      return;
    }
    const readable = Object.fromEntries([...next].flatMap(
      ([id, entry]) => (entry === 'unreadable' ? [] : [[id, storedState(entry)]]),
    ));
    // An unreadable entry stays as it was stored, never overwritten with a stand-in.
    const raw = this.settings.get(APPLIANCE_SESSIONS);
    const stored = isUnknownRecord(raw) && isUnknownRecord(raw.devices) ? raw.devices : {};
    const kept = Object.fromEntries([...next].filter(([, entry]) => entry === 'unreadable')
      .map(([id]) => [id, stored[id]]));
    this.settings.set(APPLIANCE_SESSIONS, { version: 1, devices: { ...kept, ...readable } });
    this.devices = next;
  }

  private load(): Map<string, ApplianceDeviceState | 'unreadable'> | null {
    if (this.devices !== null) return this.devices;
    try {
      const listed = this.settings.getKeys().includes(APPLIANCE_SESSIONS);
      const raw = this.settings.get(APPLIANCE_SESSIONS);
      if (!listed && (raw === null || raw === undefined)) {
        this.devices = new Map();
        return this.devices;
      }
      if (!isUnknownRecord(raw) || raw.version !== 1 || !isUnknownRecord(raw.devices)) return null;
      this.devices = new Map(Object.entries(raw.devices).map(([id, entry]) => (
        [id, readDeviceState(entry)]
      )));
      return this.devices;
    } catch {
      return null;
    }
  }
}
