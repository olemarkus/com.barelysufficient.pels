/**
 * The durable record of every home battery PELS has claimed: one settings key
 * per battery, `battery_control_claim.<deviceId>`, holding the claim capability
 * and the value it held before PELS first claimed it. Written BEFORE the first
 * claim write and removed only after the battery was handed back, so a crash in
 * between leaves the record for the next boot to recover.
 *
 * ## Why `homey.settings` and not `/userdata`
 *
 * The owner ruling puts configuration and mission-critical state in settings
 * and history, learned data and caches in `/userdata`
 * (`notes/settings-key-ownership.md` § "Which store a key lives in"). This is
 * neither configuration nor regenerable: once PELS has overwritten the claim
 * capability, the value it held before exists nowhere else, and a battery with
 * no `device` value (Marstek) cannot be handed back by guessing. It is the same
 * kind of state as the mode-target ownership state, a restore target the app
 * cannot recover, which the ruling keeps in settings by name. Two properties
 * settle it beyond the ruling's wording: the `/userdata` store commits in WAL
 * mode with `synchronous = NORMAL`, so a power cut may roll back the last
 * commit, which for this record is exactly the one that matters; and the record
 * is tiny and written twice per claim, so the cost the `/userdata` store exists
 * to avoid does not arise.
 *
 * ## Why one key per battery
 *
 * As `lib/observer/externalOffHold.ts` explains: a per-key write cannot clobber
 * another battery's record, deleting one is an idempotent `unset`, and the only
 * untrusted read left is the key list. Unlike a hold, a record carries a
 * payload (the value to restore), so a listed key whose value does not parse is
 * a failed read of that one battery's record, never an absent record, and never
 * a reason to stop handing back any other battery.
 *
 * ## A claim-less battery's record
 *
 * A battery driven through its app's actions has no claim capability and no
 * value to restore: its record names the app and exact controlled device,
 * and when PELS took control. Boot recovery uses that durable identity, never
 * a newly paired companion. An older record lacking that identity
 * (`legacy_app_actions`) names nothing to write through, so the read removes
 * it and answers as if the battery had no record: nothing is owed, and
 * nothing about the battery (offline, unread, unresolved) can keep it.
 */
import { getLogger } from '../logging/logger';
import { describeHandBack, toClaimRecord, type ClaimToRecord } from './batteryClaimStanding';
import type { HomeBatteryClaimCapabilityId } from '../../packages/contracts/src/types';
import type { AppActionControlTarget } from '../ports/storageCommand';
import type { SettingsPort } from '../ports/homeyRuntime';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import { PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX } from '../utils/settingsKeys';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { ReleaseReason } from './pendingHandBacks';

/**
 * What PELS owes a battery it claimed, and when PELS admitted the claim:
 *
 * - `claim_capability`: the claim capability and the value to restore. A claim
 *   value observed after the claim, other than Homey's, is someone else taking
 *   the battery over.
 * - `app_actions`: a claim-less battery driven through its app's actions. It
 *   is owed its integration's hand-back actions; nothing it reports can show a
 *   takeover.
 */
export type BatteryClaimRecord = (
  | {
    kind: 'claim_capability';
    capabilityId: HomeBatteryClaimCapabilityId;
    previousValue: string;
    claimedAtMs: number;
  }
  | { kind: 'app_actions'; target: AppActionControlTarget; claimedAtMs: number; ownModeSinceMs?: number }
  | { kind: 'legacy_app_actions'; claimedAtMs: number }
) & { releasePending?: true };

/** A record's stored form: the claim capability's unchanged since records were first stored. */
const toStoredRecord = (record: BatteryClaimRecord): Record<string, unknown> => {
  const release = record.releasePending ? { releasePending: true } : {};
  if (record.kind === 'app_actions') {
    return {
      handBack: 'app_actions', target: record.target, claimedAtMs: record.claimedAtMs, ...release,
      ...(record.ownModeSinceMs === undefined ? {} : { ownModeSinceMs: record.ownModeSinceMs }),
    };
  }
  if (record.kind === 'legacy_app_actions') {
    return { handBack: 'app_actions', claimedAtMs: record.claimedAtMs, ...release };
  }
  return {
    capabilityId: record.capabilityId, previousValue: record.previousValue, claimedAtMs: record.claimedAtMs, ...release,
  };
};

/**
 * Stored records. The owner retries unresolved entries on later snapshots. `unavailable` is a key list the SDK
 * did not answer: PELS cannot tell which batteries it owes a hand-back, so the
 * caller retries rather than concluding there are none. A listed record that
 * does not parse affects only its own battery: it is reported in
 * `unreadableDeviceIds`, never read as an absent record. A record without its
 * app-action target is removed by the read and never listed.
 */
export type BatteryClaimRecordsRead =
  | {
    status: 'resolved';
    records: ReadonlyMap<string, BatteryClaimRecord>;
    unreadableDeviceIds: readonly string[];
  }
  | { status: 'unavailable' };

/** Every claim capability a record may name: a new one must be listed here, or its records never read back. */
const CLAIM_CAPABILITY_IDS: Readonly<Record<HomeBatteryClaimCapabilityId, true>> = {
  target_power_mode: true,
  control_strategy: true,
  battery_group_charge_mode: true,
};

const isClaimCapabilityId = (value: unknown): value is HomeBatteryClaimCapabilityId => (
  typeof value === 'string' && Object.hasOwn(CLAIM_CAPABILITY_IDS, value)
);

const parseActionTarget = (value: unknown): AppActionControlTarget | null => {
  if (!isUnknownRecord(value)) return null;
  const { appUri, deviceId } = value;
  if (typeof appUri !== 'string' || !/^homey:app:[^\s:]+$/u.test(appUri)
    || typeof deviceId !== 'string' || deviceId.length === 0 || /\s/u.test(deviceId)) return null;
  return { appUri, deviceId };
};

const parseAppActionRecord = (
  value: Record<string, unknown>, claimedAtMs: number, release: Pick<BatteryClaimRecord, 'releasePending'>,
): BatteryClaimRecord | null => {
  if (value.capabilityId !== undefined || value.previousValue !== undefined) return null;
  if (!('target' in value)) return { kind: 'legacy_app_actions', claimedAtMs, ...release };
  const target = parseActionTarget(value.target);
  const { ownModeSinceMs } = value;
  if (target === null) return null;
  if (ownModeSinceMs === undefined) return { kind: 'app_actions', target, claimedAtMs, ...release };
  if (typeof ownModeSinceMs !== 'number' || !Number.isFinite(ownModeSinceMs)) return null;
  return { kind: 'app_actions', target, claimedAtMs, ...release, ownModeSinceMs };
};

const parseClaimRecord = (value: unknown): BatteryClaimRecord | null => {
  if (!isUnknownRecord(value)) return null;
  const { capabilityId, previousValue, claimedAtMs, handBack, releasePending } = value;
  if (typeof claimedAtMs !== 'number' || !Number.isFinite(claimedAtMs)) return null;
  if (releasePending !== undefined && releasePending !== true) return null;
  const release: Pick<BatteryClaimRecord, 'releasePending'> = releasePending ? { releasePending } : {};
  if (handBack === 'app_actions') {
    return parseAppActionRecord(value, claimedAtMs, release);
  }
  if (!isClaimCapabilityId(capabilityId) || typeof previousValue !== 'string' || previousValue.length === 0) {
    return null;
  }
  return { kind: 'claim_capability', capabilityId, previousValue, claimedAtMs, ...release };
};

const claimKey = (deviceId: string): string => `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}${deviceId}`;

/** The batteries a settings key list holds a claim record for, readable or not. */
export const listClaimedDeviceIds = (keys: readonly string[]): string[] => keys
  .filter((key) => key.startsWith(PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX))
  .map((key) => key.slice(PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX.length))
  .filter((deviceId) => deviceId.length > 0);

const logger = getLogger('battery');

export type LoadedBatteryClaims = {
  status: 'loaded';
  records: Map<string, BatteryClaimRecord>;
  unreadable: ReadonlySet<string>;
};

type CachedBatteryClaims = LoadedBatteryClaims | { status: 'unavailable' };

export class BatteryClaimStore {
  private cache: CachedBatteryClaims = { status: 'unavailable' };

  constructor(
    private readonly settings: SettingsPort,
    private readonly onRestoredClaim: (deviceId: string) => void = () => undefined,
  ) {}

  readClaimHeld(deviceId: string): boolean | null {
    const claims = this.load();
    if (claims.status !== 'loaded' || claims.unreadable.has(deviceId)) return null;
    return claims.records.has(deviceId);
  }

  /** Keep the last resolved list; an unavailable key list remains owed a read. */
  load(): CachedBatteryClaims {
    if (this.cache.status === 'loaded') return this.cache;
    const read = this.readAll();
    if (read.status !== 'resolved') return this.cache;
    this.cache = {
      status: 'loaded',
      records: new Map(read.records),
      unreadable: new Set(read.unreadableDeviceIds),
    };
    for (const deviceId of read.records.keys()) this.onRestoredClaim(deviceId);
    for (const deviceId of read.unreadableDeviceIds) {
      logger.warn({ event: 'battery_control_claim_record_unreadable', deviceId });
    }
    return this.cache;
  }

  retryUnreadable(claims: LoadedBatteryClaims): LoadedBatteryClaims {
    if (claims.unreadable.size === 0) return claims;
    const read = this.readAll();
    if (read.status !== 'resolved') return claims;
    const unreadable = new Set([...claims.unreadable].filter((id) => read.unreadableDeviceIds.includes(id)));
    for (const deviceId of claims.unreadable) {
      const record = read.records.get(deviceId);
      if (record === undefined) continue;
      claims.records.set(deviceId, record);
      this.onRestoredClaim(deviceId);
    }
    this.cache = { ...claims, unreadable };
    return this.cache;
  }

  /** Mark a hand-back owed before writing it. The original record still names the target on a settings failure. */
  noteReleasePending(deviceId: string, reason: ReleaseReason): void {
    const claims = this.load();
    if (claims.status !== 'loaded') return;
    const record = claims.records.get(deviceId);
    if (record && !this.setReleasePending(claims, deviceId, record, true)) {
      logger.warn({ event: 'battery_control_release_record_failed', deviceId, reason });
    }
  }

  /** Persist a hand-back before touching the battery, or clear it when a new admission supersedes it. */
  setReleasePending(
    claims: LoadedBatteryClaims, deviceId: string, record: BatteryClaimRecord, pending: boolean,
  ): boolean {
    if (Boolean(record.releasePending) === pending) return true;
    const updated: BatteryClaimRecord = { ...record, releasePending: pending ? true : undefined };
    if (!this.write(deviceId, updated)) return false;
    claims.records.set(deviceId, updated);
    return true;
  }

  /** Remember the claimed mode for adoption after restart. */
  noteOwnMode(deviceId: string, ownModeSinceMs: number | undefined): void {
    const claims = this.load();
    if (claims.status !== 'loaded') return;
    const record = claims.records.get(deviceId);
    if (record?.kind !== 'app_actions' || (record.ownModeSinceMs === undefined) === (ownModeSinceMs === undefined)) {
      return;
    }
    const updated = { ...record, ownModeSinceMs };
    claims.records.set(deviceId, updated);
    if (!this.write(deviceId, updated)) logger.warn({ event: 'battery_control_claim_record_failed', deviceId });
  }

  readAll(): BatteryClaimRecordsRead {
    const keyList = readSettingsKeyList(this.settings);
    if (keyList.status !== 'resolved') return { status: 'unavailable' };
    const records = new Map<string, BatteryClaimRecord>();
    const unreadableDeviceIds: string[] = [];
    for (const deviceId of listClaimedDeviceIds(keyList.keys)) {
      let record: BatteryClaimRecord | null;
      try {
        record = parseClaimRecord(this.settings.get(claimKey(deviceId)));
      } catch {
        record = null;
      }
      if (record === null) unreadableDeviceIds.push(deviceId);
      else if (record.kind === 'legacy_app_actions') this.dropLegacyRecord(deviceId);
      else records.set(deviceId, record);
    }
    return { status: 'resolved', records, unreadableDeviceIds };
  }

  /**
   * A record without its app-action target owes nothing: it is absent from
   * the read either way. A failed unset leaves the key for the next read.
   */
  private dropLegacyRecord(deviceId: string): void {
    const recordRemoved = this.remove(deviceId);
    logger.info({ event: 'battery_control_legacy_claim_dropped', deviceId, recordRemoved });
  }

  /** Persist the first claim before its writer receives authority; no record is admitted on failure. */
  claim(deviceId: string, value: ClaimToRecord): Exclude<BatteryClaimRecord, { kind: 'legacy_app_actions' }> | false {
    const record = toClaimRecord(value, Date.now());
    if (!this.write(deviceId, record)) {
      logger.warn({ event: 'battery_control_claim_record_failed', deviceId });
      return false;
    }
    logger.info({
      event: 'battery_control_claimed', deviceId,
      claimCapabilityId: record.kind === 'claim_capability' ? record.capabilityId : 'app_actions',
      previousClaimValue: describeHandBack(record),
    });
    return record;
  }

  /** Store a record. `false` when the write threw: the caller must not claim. */
  write(deviceId: string, record: BatteryClaimRecord): boolean {
    try {
      this.settings.set(claimKey(deviceId), toStoredRecord(record));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Drop a record after the battery was handed back. `false` when the unset
   * threw; the next boot then repeats the hand-back, which leaves a battery no
   * longer under Homey's claim untouched.
   */
  remove(deviceId: string): boolean {
    try {
      this.settings.unset(claimKey(deviceId));
      return true;
    } catch {
      return false;
    }
  }
}
