import type { HomeOperatingModeState } from '../../../contracts/src/homeOperatingMode.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import { resolveHomeAreaDisplayName } from '../../../shared-domain/src/homeNames.ts';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';

export type HomeScopeArea = { homeId: string; name: string };

export const isOperatingModeGeneration = (value: unknown): value is number => (
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
);

const readMode = (value: unknown): HomeOperatingModeState | null => {
  if (!isUnknownRecord(value) || (value.mode !== 'price_only' && value.mode !== 'metered')
    || !isOperatingModeGeneration(value.generation)) return null;
  return { mode: value.mode, generation: value.generation };
};

type RosterRead =
  | {
    status: 'resolved';
    areas: HomeScopeArea[];
    membershipByDeviceId: Record<string, string>;
  }
  | { status: 'unavailable' };

const asAreaName = (value: unknown): string | null => (
  typeof value === 'string' && value.length > 0 ? value : null
);

// Domain validity for an area id, mirroring the runtime's `isValidSubHomeId`
// (`lib/home/homeConfig.ts`): never the Main sentinel, no `':'` (the separator
// suffixed per-home settings keys ride on), never an Object.prototype-colliding
// key. Duplicated because the settings UI must not import runtime backend code
// (root AGENTS.md, accepted duplication at an architecture boundary) — keep the
// two rejection sets aligned.
const DANGEROUS_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const isValidRosterAreaId = (value: string): boolean => (
  value !== MAIN_HOME_ID && !value.includes(':') && !DANGEROUS_RECORD_KEYS.has(value)
);

const resolveRosterMembership = (
  raw: unknown,
  resolvedAreas: readonly HomeScopeArea[],
): Record<string, string> | null => {
  if (!isUnknownRecord(raw)) return null;
  const validHomeIds = new Set([MAIN_HOME_ID, ...resolvedAreas.map((area) => area.homeId)]);
  const membership: Record<string, string> = {};
  for (const [deviceId, entry] of Object.entries(raw)) {
    if (!isUnknownRecord(entry) || typeof entry.homeId !== 'string' || !validHomeIds.has(entry.homeId)) {
      return null;
    }
    membership[deviceId] = entry.homeId;
  }
  return membership;
};

const resolveRosterPayload = (payload: Record<string, unknown>): RosterRead => {
  // `configDegraded` is the runtime saying it cannot vouch for what it served:
  // the `homes` array may be a stale or empty cache while real meter areas are
  // still persisted. Trusting it would clear the roster, reconcile the user's
  // area selection to Main and delete the stored key — a later healthy read
  // could then never restore the scope. Same treatment as a failed read.
  // Only a literal `false` is a vouch: an absent or non-boolean flag is the
  // runtime saying nothing at all, and absence of a denial is not an
  // affirmation of health.
  if (typeof payload.configDegraded !== 'boolean' || payload.configDegraded) {
    return { status: 'unavailable' };
  }
  if (!Array.isArray(payload.homes)) return { status: 'unavailable' };
  const resolved: HomeScopeArea[] = [];
  for (const home of payload.homes) {
    if (!isUnknownRecord(home)) return { status: 'unavailable' };
    const homeId = asAreaName(home.homeId);
    // The NAME is display data, not identity: the runtime legitimately serves
    // areas with empty or whitespace-only names, and the canonical rule
    // renders those as "Meter area" — rejecting one here would hide the whole
    // scope bar for a valid area, and admitting raw whitespace would render a
    // blank picker label. Only a non-string name marks the payload malformed.
    if (homeId === null || typeof home.name !== 'string') return { status: 'unavailable' };
    const name = resolveHomeAreaDisplayName(home.name);
    // A reserved, colon-carrying, dangerous, or duplicate id is one the runtime
    // could never have served (its normalizer enforces `isValidSubHomeId` and
    // de-duplicates), so the whole roster is untrustworthy: an admitted phantom
    // would be a pickable scope whose suffixed settings keys no home owns.
    if (!isValidRosterAreaId(homeId) || resolved.some((area) => area.homeId === homeId)) {
      return { status: 'unavailable' };
    }
    resolved.push({ homeId, name });
  }
  const membership = resolveRosterMembership(payload.membershipByDeviceId, resolved);
  if (membership === null) return { status: 'unavailable' };
  return {
    status: 'resolved',
    areas: resolved,
    membershipByDeviceId: membership,
  };
};

export type HomesEnvelope = {
  mode: HomeOperatingModeState | null;
  roster: RosterRead;
};

/** Even when membership cannot be read, Main's independently stored mode may be available. */
export const readHomesEnvelope = (value: unknown): HomesEnvelope | null => (
  isUnknownRecord(value) ? { mode: readMode(value.operatingMode), roster: resolveRosterPayload(value) } : null
);
