import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import {
  MAX_MODE_PREPARATION_LEAD_MS, SCHEDULE_CATCH_UP_MS, type ModePreparationChainLink, type ModePreparationLeg,
} from '../../ports/modePreparation';
import { parseJsonRow } from '../../store/jsonRowTable';
import type { UserdataDatabase } from '../../store/userdataDatabase';
import {
  normalizeDeferredObjectivePreparationOrigin,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import { readGoalIdentity, type GoalIdentity } from './goalIdentity';

export type PreparationGoalStrategy = 'fixed_start' | 'smart';

export type AcceptedPreparationLeg = {
  deviceId: string;
  deviceName: string;
  fromC: number;
  leg: ModePreparationLeg;
  strategy: PreparationGoalStrategy;
  identity: GoalIdentity;
  participating: boolean;
};

export type PreparationChainWindow = {
  anchor: ModePreparationChainLink;
  endsAtMs: number;
  links: readonly ModePreparationChainLink[];
};

export type AcceptedPreparationGoalChain = PreparationChainWindow & {
  goals: readonly AcceptedPreparationLeg[];
};

export type PreparationGoalStore = {
  read(): AcceptedPreparationGoalChain | 'unavailable' | undefined;
  save(chain: AcceptedPreparationGoalChain): void;
  clear(): void;
};

export const preparationGoalId = (deviceId: string, link: ModePreparationChainLink): string => JSON.stringify([
  'mode_preparation', deviceId, link.scheduleId, link.occurrenceKey, link.atMs, link.mode,
]);

const readModePreparationChainLink = (raw: unknown): ModePreparationChainLink | undefined => {
  if (!isUnknownRecord(raw) || typeof raw.at !== 'string' || typeof raw.prepare !== 'boolean') return undefined;
  const origin = normalizeDeferredObjectivePreparationOrigin(raw);
  if (origin === null || raw.at !== origin.occurrenceKey.slice(11)) return undefined;
  return { ...origin, at: raw.at, prepare: raw.prepare };
};

const readModePreparationLeg = (raw: unknown): ModePreparationLeg | undefined => {
  if (!isUnknownRecord(raw) || !isFiniteNumber(raw.targetC) || !isFiniteNumber(raw.milestoneTargetC)) return undefined;
  const link = readModePreparationChainLink(raw.link);
  if (!link?.prepare) return undefined;
  const atRisk = raw.atRisk === true;
  return { link, targetC: raw.targetC, milestoneTargetC: raw.milestoneTargetC, ...(atRisk ? { atRisk } : {}) };
};

function readAcceptedLeg(raw: unknown): AcceptedPreparationLeg | undefined {
  if (!isUnknownRecord(raw)) return undefined;
  const { deviceId, deviceName, fromC, strategy, participating } = raw;
  if (typeof deviceId !== 'string' || !deviceId || typeof deviceName !== 'string' || !isFiniteNumber(fromC)
    || (strategy !== 'fixed_start' && strategy !== 'smart') || typeof participating !== 'boolean') return undefined;
  const leg = readModePreparationLeg(raw.leg);
  if (!leg) return undefined;
  const identity = readGoalIdentity(raw.identity, leg.link.atMs);
  if (!identity || identity.id !== preparationGoalId(deviceId, leg.link)) return undefined;
  return { deviceId, deviceName, fromC, strategy, leg, identity, participating };
}

function readAcceptedChain(raw: unknown): AcceptedPreparationGoalChain | 'unavailable' {
  if (!isUnknownRecord(raw) || !isFiniteNumber(raw.endsAtMs)
    || !Array.isArray(raw.links) || !Array.isArray(raw.goals)) return 'unavailable';
  const { endsAtMs } = raw;
  const anchor = readModePreparationChainLink(raw.anchor);
  const links = raw.links.map(readModePreparationChainLink);
  const goals = raw.goals.map(readAcceptedLeg);
  if (!anchor || endsAtMs < anchor.atMs
    || endsAtMs > anchor.atMs + MAX_MODE_PREPARATION_LEAD_MS + SCHEDULE_CATCH_UP_MS
    || !links.every((link) => link !== undefined) || !goals.every((goal) => goal !== undefined)
    || new Set(goals.map(({ identity }) => identity.id)).size !== goals.length) return 'unavailable';
  const linkIds = new Set(links.filter((link) => link.prepare).map((link) => preparationGoalId('', link)));
  if (!goals.every(({ leg }) => linkIds.has(preparationGoalId('', leg.link)))
    || !links.every(({ atMs }) => atMs <= endsAtMs - SCHEDULE_CATCH_UP_MS)) return 'unavailable';
  return { anchor, endsAtMs, links, goals };
}

/** The accepted derived chain is independent of the legacy user/preparation slot. */
export function createModePreparationGoalStore(db: UserdataDatabase): PreparationGoalStore {
  db.exec(`CREATE TABLE IF NOT EXISTS mode_preparation_goals (
    id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL
  );`);
  const read = db.prepare('SELECT state FROM mode_preparation_goals WHERE id = 1');
  const save = db.prepare('INSERT INTO mode_preparation_goals (id, state) VALUES (1, ?) '
    + 'ON CONFLICT (id) DO UPDATE SET state = excluded.state');
  const clear = db.prepare('DELETE FROM mode_preparation_goals WHERE id = 1');
  return {
    read: () => {
      const row = read.get();
      if (row === undefined) return undefined;
      return typeof row.state === 'string' ? readAcceptedChain(parseJsonRow(row.state)) : 'unavailable';
    },
    save: (chain) => { save.run(JSON.stringify(chain)); },
    clear: () => { clear.run(); },
  };
}
