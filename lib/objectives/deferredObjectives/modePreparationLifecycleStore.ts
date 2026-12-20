import { normalizeStoredObjectiveEntry } from './objectiveStore';
import type {
  DeferredObjectivePreparationOrigin, DeferredObjectiveSettingsEntry,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import {
  normalizeDeferredObjectivePreparationOrigin,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import {
  MAX_MODE_PREPARATION_LEAD_MS, SCHEDULE_CATCH_UP_MS, type ModePreparationChainLink, type ModePreparationLeg,
} from '../../ports/modePreparation';
import { parseJsonRow } from '../../store/jsonRowTable';
import type { UserdataDatabase } from '../../store/userdataDatabase';

export type ModePreparationParticipant = {
  deviceId: string;
  deviceName: string;
  leg: ModePreparationLeg;
  displacedUser?: DeferredObjectiveSettingsEntry;
};

export type ModePreparationChainState = {
  anchor: ModePreparationChainLink;
  endsAtMs: number;
  links: readonly ModePreparationChainLink[];
  participants: readonly ModePreparationParticipant[];
};

export type ModePreparationRecoveredTask = {
  deviceId: string;
  deviceName: string;
  origin: DeferredObjectivePreparationOrigin;
  displacedUser: DeferredObjectiveSettingsEntry;
};

type ModePreparationStoredChain =
  | { kind: 'empty' }
  | { kind: 'accepted'; chain: ModePreparationChainState }
  | { kind: 'damaged'; recoverableParticipants: readonly ModePreparationRecoveredTask[] };

/**
 * The preparation chain and user takeovers the earlier preparation runtime
 * stored. The user goal import recovers displaced goals and retires a damaged
 * chain. The preparation goal producer adopts a healthy chain and its
 * takeovers once.
 */
export type ModePreparationLifecycleStore = {
  read(): ModePreparationStoredChain;
  /** Retire the row after the caller has recovered its displaced goals in the same transaction. */
  clear(): void;
  readTakeovers(anchor: ModePreparationChainLink): ReadonlySet<string>;
};

export const readModePreparationChainLink = (raw: unknown): ModePreparationChainLink | undefined => {
  if (!isUnknownRecord(raw) || typeof raw.at !== 'string' || typeof raw.prepare !== 'boolean') return undefined;
  const origin = normalizeDeferredObjectivePreparationOrigin(raw);
  if (origin === null || raw.at !== origin.occurrenceKey.slice(11)) return undefined;
  return { ...origin, at: raw.at, prepare: raw.prepare };
};

export const readModePreparationLeg = (raw: unknown): ModePreparationLeg | undefined => {
  if (!isUnknownRecord(raw) || !isFiniteNumber(raw.targetC) || !isFiniteNumber(raw.milestoneTargetC)) return undefined;
  const link = readModePreparationChainLink(raw.link);
  if (!link?.prepare) return undefined;
  const atRisk = raw.atRisk === true;
  return { link, targetC: raw.targetC, milestoneTargetC: raw.milestoneTargetC, ...(atRisk ? { atRisk } : {}) };
};

const parseDisplacedUser = (raw: unknown): DeferredObjectiveSettingsEntry | undefined => {
  const user = normalizeStoredObjectiveEntry(raw);
  return user && !user.enabled && user.preparation === undefined ? user : undefined;
};

const parseParticipant = (raw: unknown): ModePreparationParticipant | undefined => {
  if (!isUnknownRecord(raw) || typeof raw.deviceId !== 'string' || !raw.deviceId) return undefined;
  if (typeof raw.deviceName !== 'string') return undefined;
  const leg = readModePreparationLeg(raw.leg);
  if (!leg) return undefined;
  const displacedUser = parseDisplacedUser(raw.displacedUser);
  if (raw.displacedUser !== undefined && !displacedUser) return undefined;
  return { deviceId: raw.deviceId, deviceName: raw.deviceName, leg, ...(displacedUser ? { displacedUser } : {}) };
};

const parseChain = (raw: unknown): ModePreparationChainState | undefined => {
  if (!isUnknownRecord(raw) || !isFiniteNumber(raw.endsAtMs) || !Array.isArray(raw.links)
    || !Array.isArray(raw.participants)) return undefined;
  const anchor = readModePreparationChainLink(raw.anchor);
  if (!anchor || raw.endsAtMs < anchor.atMs
    || raw.endsAtMs > anchor.atMs + MAX_MODE_PREPARATION_LEAD_MS + SCHEDULE_CATCH_UP_MS) return undefined;
  const links = raw.links.map(readModePreparationChainLink);
  const participants = raw.participants.map(parseParticipant);
  if (!links.every((link) => link !== undefined) || !participants.every((participant) => participant !== undefined)) {
    return undefined;
  }
  if (new Set(participants.map(({ deviceId }) => deviceId)).size !== participants.length) return undefined;
  return { anchor, links, participants, endsAtMs: raw.endsAtMs };
};

const recoveredTask = (raw: unknown): ModePreparationRecoveredTask | undefined => {
  if (!isUnknownRecord(raw) || typeof raw.deviceId !== 'string' || !raw.deviceId || !isUnknownRecord(raw.leg)) {
    return undefined;
  }
  const origin = readModePreparationChainLink(raw.leg.link);
  const displacedUser = parseDisplacedUser(raw.displacedUser);
  if (!origin?.prepare || !displacedUser) return undefined;
  const deviceName = typeof raw.deviceName === 'string' ? raw.deviceName : raw.deviceId;
  return { deviceId: raw.deviceId, deviceName, origin, displacedUser };
};

const recoverParticipants = (raw: unknown): ModePreparationRecoveredTask[] => {
  if (!isUnknownRecord(raw) || !Array.isArray(raw.participants)) return [];
  const byDevice = new Map<string, ModePreparationRecoveredTask | null>();
  for (const participant of raw.participants) {
    const recovered = recoveredTask(participant);
    if (recovered) byDevice.set(recovered.deviceId, byDevice.has(recovered.deviceId) ? null : recovered);
  }
  return [...byDevice.values()].filter((entry) => entry !== null);
};

const anchorKey = (anchor: ModePreparationChainLink): string => JSON.stringify([
  anchor.scheduleId, anchor.occurrenceKey, anchor.atMs, anchor.mode,
]);

export const createModePreparationLifecycleStore = (db: UserdataDatabase): ModePreparationLifecycleStore => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mode_preparation_chain (
      id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mode_preparation_takeovers (
      anchor TEXT NOT NULL, device_id TEXT NOT NULL, expires_at_ms INTEGER NOT NULL,
      PRIMARY KEY (anchor, device_id)
    ) WITHOUT ROWID;
  `);
  const read = db.prepare('SELECT state FROM mode_preparation_chain WHERE id = 1');
  const clear = db.prepare('DELETE FROM mode_preparation_chain WHERE id = 1');
  const takeovers = db.prepare('SELECT device_id FROM mode_preparation_takeovers WHERE anchor = ?');
  return {
    read: () => {
      const row = read.get();
      if (row === undefined) return { kind: 'empty' };
      const raw = typeof row.state === 'string' ? parseJsonRow(row.state) : undefined;
      const chain = parseChain(raw);
      return chain
        ? { kind: 'accepted', chain }
        : { kind: 'damaged', recoverableParticipants: recoverParticipants(raw) };
    },
    clear: () => { clear.run(); },
    readTakeovers: (anchor) => new Set(takeovers.all(anchorKey(anchor)).flatMap(({ device_id: id }) => (
      typeof id === 'string' ? [id] : []
    ))),
  };
};
