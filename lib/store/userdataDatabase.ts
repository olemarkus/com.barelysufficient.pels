/**
 * The app's one SQLite file under Homey's per-app `/userdata` directory.
 *
 * Ownership: this module is the only place that opens the file or touches
 * `node:sqlite`; every data family that lives there gets a repository beside
 * its domain (`lib/power/trackerStore.ts` first) that takes the open database
 * and owns its own tables. Nothing else imports `node:sqlite`.
 *
 * Why a file, and why not `homey.settings`: the SDK's `ManagerSettings.set`
 * re-serialises and ships the ENTIRE settings object to Homey core on every
 * write of any key. With the history series in there PELS's object was
 * ~2 MB and written ~112 times an hour, which is the allocation churn behind
 * the memory watchdog kills. `/userdata` is a directory bind-mounted into the
 * app's container: a write costs the bytes written, crosses no serializer and
 * no socket, and core never sees it. Owner ruling 2026-09-07: settings hold
 * configuration and mission-critical state; history, learned data and caches
 * live here.
 *
 * Two failure modes, two answers. A MISSING directory is loud: it exists for
 * a store install, for `homey app run --remote` and for a local docker run
 * alike (the CLI mounts one from `~/.athom-cli`), so a runtime without it is
 * not one this app claims to serve, and opening fails at boot rather than
 * quietly running without history. A file SQLite refuses to open is set aside
 * under a timestamped name and a fresh one is started for regenerable data.
 * The continuity record lets an authoritative repository recognize loss and
 * report unavailability across later boots.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { getLogger } from '../logging/logger';
import { normalizeError } from '../utils/errorUtils';
import { traceRuntimeWork } from '../utils/runtimeTrace';

const storeLogger = getLogger('store');

/** A prepared statement, re-exported so no repository has to name `node:sqlite` itself. */
export type PreparedStatement = StatementSync;

/** Where the Homey app-runner mounts the app's persistent directory. */
/** Where Homey bind-mounts the per-app userdata directory, for store installs and `homey app run --remote` alike. */
const USERDATA_DIR = '/userdata';
const USERDATA_DATABASE_FILE = 'pels.sqlite';
const QUARANTINE_SUFFIX = '.corrupt-';
const CONTINUITY_SUFFIX = '.continuity';
const CONTINUITY_KEY = 'userdata_database_identity';
const PENDING_IDENTITY = 'pending:';
/** A family writes its authority mark in meta only after database continuity is verified. */
export const AUTHORITY_KEY_PREFIX = 'authority:';
const PROTECT_BACKUPS_SUFFIX = '.preserve-backups';
// The first device inventory poll runs around minute five.
const BACKUP_BOOT_DELAY_MS = 7 * 60 * 1000;
const BACKUP_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const BACKUP_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const BACKUP_INTERVAL_MS = 24 * BACKUP_CHECK_INTERVAL_MS;
const BACKUP_MAX_BYTES = 16 * 1024 * 1024;
const BACKUP_FREE_RESERVE_BYTES = 64 * 1024 * 1024;
// glibc keeps the page cache a snapshot connection frees, so it counts against the
// app's RSS until restart. 128 KiB is enough for a sequential copy and its check.
const BACKUP_CACHE_PRAGMA = 'PRAGMA cache_size = -128';
/** SQLite's in-memory database, for tests and for the harnesses. */
export const IN_MEMORY_DATABASE = ':memory:';

/** Pending means continuity can be checked again on the open database. */
export type UserdataContinuity = 'verified' | 'pending' | 'unavailable';

export type UserdataDatabase = {
  readonly location: string;
  /** A family may accept authority only while this is `verified`. */
  continuity(): UserdataContinuity;
  /**
   * Finish a pending continuity on the open file by the same rules the next
   * open applies, and answer the result. Call it outside any transaction, before
   * a family takes authority; verified and unavailable are final for the run.
   */
  settleContinuity(): UserdataContinuity;
  prepare(sql: string): PreparedStatement;
  exec(sql: string): void;
  /** Run `work` inside one transaction; a throw rolls it back and rethrows. */
  transaction<T>(work: () => T): T;
  /** Commit acknowledged authority and command changes with a fully synchronized WAL. */
  durableTransaction<T>(work: () => T): T;
  /** Whether a transaction is open: a write that needs its own must wait until it closes. */
  inTransaction(): boolean;
  /**
   * How many transactions have rolled back since the database opened. A
   * repository that keeps what its rows hold notes this with its copy and
   * rereads its rows once it has moved, so a write the database rolled back
   * is never taken as done (`jsonRowTable.ts`).
   */
  rollbacks(): number;
  close(): void;
};

/**
 * SQLite primary result codes that mean "this file is not a database I can
 * use": CORRUPT (11), IOERR (10), FULL (13), NOTADB (26). `node:sqlite` raises
 * a generic `ERR_SQLITE_ERROR` and carries the SQLite code in `errcode`, with
 * any extended code in the high bits — so the low byte is what is classified.
 */
const DAMAGED_FILE_RESULT_CODES = new Set([10, 11, 13, 26]);

const isDamagedFileError = (error: unknown): boolean => {
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  return typeof errcode === 'number' && DAMAGED_FILE_RESULT_CODES.has(errcode & 0xff);
};

const openWithPragmas = (location: string, existingOnly = false): DatabaseSync => {
  const uri = existingOnly ? pathToFileURL(location) : undefined;
  uri?.searchParams.set('mode', 'rw');
  const db = new DatabaseSync(uri?.href ?? location);
  try {
    if (existingOnly && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'meta'").get()) {
      throw new Error('Cannot open an uninitialized userdata database while continuity inspection is pending');
    }
    // WAL so a power cut mid-commit leaves the last committed state, and a
    // `NORMAL` sync so the eMMC is not fsynced on every row. That pairing is
    // only safe IN WAL mode — in rollback mode `NORMAL` is the combination
    // SQLite documents as corruptible by a power cut — and the pragma answers
    // with the mode it could give rather than throwing, so it is verified.
    const mode = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: unknown } | undefined;
    const journalMode = typeof mode?.journal_mode === 'string' ? mode.journal_mode.toLowerCase() : 'unknown';
    if (journalMode === 'wal' || location === IN_MEMORY_DATABASE) {
      db.exec('PRAGMA synchronous = NORMAL');
    } else {
      storeLogger.error({ event: 'userdata_database_wal_unavailable', location, journalMode });
      db.exec('PRAGMA synchronous = FULL');
    }
    // A 256 KiB page cache. Every page it holds counts against the app's memory
    // ceiling for the life of the process, while a page it misses is a read from
    // the operating system's file cache. Reads and writes go by whole values of
    // one key, so a larger cache buys nothing the file cache does not.
    db.exec('PRAGMA cache_size = -256');
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

const backupSlots = (location: string): [string, string] => [`${location}.backup-a`, `${location}.backup-b`];

/** Move a damaged file (and its WAL/SHM sidecars) out of the way, keeping it for a post-mortem. */
const quarantineDamagedFile = (location: string): string => {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Record protection in the quarantined filename itself so it survives restart
  // and clock changes without a second write that could fail during recovery.
  const protect = backupSlots(location).some((file) => fs.existsSync(file)) ? PROTECT_BACKUPS_SUFFIX : '';
  const suffix = `${QUARANTINE_SUFFIX}${timestamp}${protect}`;
  for (const sidecar of ['', '-wal', '-shm']) {
    const from = `${location}${sidecar}`;
    if (fs.existsSync(from)) fs.renameSync(from, `${location}${suffix}${sidecar}`);
  }
  return `${location}${suffix}`;
};

type ContinuityRecord =
  | { kind: 'new'; defer: boolean }
  | { kind: 'open' | 'pending'; identity: string }
  | { kind: 'unavailable' };
type OpenContinuityRecord = ContinuityRecord | { kind: 'inspection_pending' };

function writeContinuity(location: string, value: string): void {
  const marker = `${location}${CONTINUITY_SUFFIX}`;
  const temporary = `${marker}.tmp`;
  fs.writeFileSync(temporary, value, { mode: 0o600 });
  syncPath(temporary);
  fs.renameSync(temporary, marker);
  syncPath(path.dirname(location));
}

function isDatabaseIdentity(value: string): boolean {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

function hasAuthority(db: DatabaseSync): boolean {
  return db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1').get(`${AUTHORITY_KEY_PREFIX}*`) !== undefined;
}

function readIdentity(db: DatabaseSync) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(CONTINUITY_KEY);
}

/** An older snapshot can prove prior ownership, but it never supplies a replacement roster. */
function backupHasIdentity(filename: string): boolean {
  let backup: DatabaseSync | undefined;
  try {
    backup = new DatabaseSync(filename, { readOnly: true });
    return readIdentity(backup) !== undefined || hasAuthority(backup);
  } catch {
    return false;
  } finally {
    backup?.close();
  }
}

function recordReplacement(location: string): { kind: 'unavailable' } {
  // Persist the loss before SQLite can create a healthy file at the old path.
  writeContinuity(location, 'replaced');
  return { kind: 'unavailable' };
}

function inspectContinuity(location: string): ContinuityRecord {
  const names = new Set(fs.readdirSync(path.dirname(location)));
  const basename = path.basename(location);
  const markerName = `${basename}${CONTINUITY_SUFFIX}`;
  if (names.has(markerName)) {
    const value = fs.readFileSync(`${location}${CONTINUITY_SUFFIX}`, 'utf8');
    if (isDatabaseIdentity(value)) {
      return names.has(basename) ? { kind: 'open', identity: value } : recordReplacement(location);
    }
    const identity = value.slice(PENDING_IDENTITY.length);
    return value.startsWith(PENDING_IDENTITY) && isDatabaseIdentity(identity)
      ? { kind: 'pending', identity } : { kind: 'unavailable' };
  }

  const backups = backupSlots(location).filter((slot) => names.has(path.basename(slot)));
  if (backups.some(backupHasIdentity)) return recordReplacement(location);
  const hasQuarantine = [...names].some((name) => name.startsWith(`${basename}${QUARANTINE_SUFFIX}`));
  const lostPrimary = !names.has(basename) && (backups.length > 0
    || names.has(`${basename}-wal`) || names.has(`${basename}-shm`) || names.has(`${basename}-journal`));
  return { kind: 'new', defer: hasQuarantine || lostPrimary };
}

function inspectContinuityForOpen(location: string): OpenContinuityRecord {
  try {
    return inspectContinuity(location);
  } catch (error) {
    // Keep an existing database usable while authority is fenced. Creating a
    // replacement requires the continuity inspection to have succeeded.
    if (!fs.statSync(location, { throwIfNoEntry: false })?.isFile()) throw error;
    storeLogger.error({ event: 'userdata_database_continuity_unavailable', err: normalizeError(error) });
    return { kind: 'inspection_pending' };
  }
}

function withDurableWrites<T>(db: DatabaseSync, work: () => T): T {
  const prior = db.prepare('PRAGMA synchronous').get()?.synchronous;
  if (typeof prior !== 'number' || !Number.isInteger(prior) || prior < 0 || prior > 3) {
    throw new Error('Could not verify SQLite synchronization');
  }
  if (prior >= 2) return work();
  db.exec('PRAGMA synchronous = FULL');
  try {
    return work();
  } finally {
    db.exec(`PRAGMA synchronous = ${prior}`);
  }
}

function publishIdentity(location: string, value: string): boolean {
  try {
    writeContinuity(location, value);
    return true;
  } catch (error) {
    storeLogger.error({ event: 'userdata_database_continuity_unavailable', err: normalizeError(error) });
    return false;
  }
}

function finishIdentity(location: string, identity: string): UserdataContinuity {
  if (publishIdentity(location, identity)) return 'verified';
  // A directory sync can fail after the rename. Only the original pending file proves no acceptance.
  const current = fs.readFileSync(`${location}${CONTINUITY_SUFFIX}`, 'utf8');
  return current === `${PENDING_IDENTITY}${identity}` ? 'pending' : 'unavailable';
}

function verifyContinuity(
  db: DatabaseSync, location: string, record: ContinuityRecord,
): UserdataContinuity {
  if (record.kind === 'unavailable') return 'unavailable';
  try {
    const row = readIdentity(db);
    if (record.kind === 'open') {
      if (row?.value === record.identity) return 'verified';
      return recordReplacement(location).kind;
    }
    if (hasAuthority(db) || (row && (record.kind === 'new' || row.value !== record.identity))) {
      return recordReplacement(location).kind;
    }

    // Only the pending sidecar can resume either side of the durable identity insert.
    // A verified UUID must never be attached to a replacement database.
    const identity = record.kind === 'new' ? randomUUID() : record.identity;
    const pending = `${PENDING_IDENTITY}${identity}`;
    if (record.kind === 'new' && (!publishIdentity(location, pending) || record.defer)) return 'pending';
    if (row === undefined) {
      const insert = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      withDurableWrites(db, () => insert.run(CONTINUITY_KEY, identity));
    }
    return finishIdentity(location, identity);
  } catch (error) {
    storeLogger.error({ event: 'userdata_database_continuity_unavailable', err: normalizeError(error) });
    return 'unavailable';
  }
}

/**
 * Open (creating if absent) the database at `location`. A file that exists but
 * cannot be opened as a database is quarantined and replaced; a location that
 * cannot be created at all throws.
 */
export const openUserdataDatabase = (location: string): UserdataDatabase => {
  let provenance: OpenContinuityRecord = location === IN_MEMORY_DATABASE
    ? { kind: 'new', defer: false } : inspectContinuityForOpen(location);
  let db: DatabaseSync;
  try {
    db = openWithPragmas(location, provenance.kind === 'inspection_pending');
  } catch (error) {
    if (provenance.kind === 'inspection_pending') throw error;
    if (location === IN_MEMORY_DATABASE || !fs.existsSync(location) || !isDamagedFileError(error)) throw error;
    if (provenance.kind === 'open') provenance = recordReplacement(location);
    else if (provenance.kind === 'new') provenance = { kind: 'new', defer: true };
    const quarantinedTo = quarantineDamagedFile(location);
    storeLogger.error({
      event: 'userdata_database_quarantined',
      location,
      quarantinedTo,
      err: error instanceof Error ? { message: error.message, name: error.name } : { message: String(error) },
    });
    db = openWithPragmas(location);
  }
  let continuity: UserdataContinuity = 'verified';
  if (location !== IN_MEMORY_DATABASE) {
    continuity = provenance.kind === 'inspection_pending' ? 'pending' : verifyContinuity(db, location, provenance);
  }
  let closed = false;
  let rollbacks = 0;
  let transactionOpen = false;
  const open = (): DatabaseSync => {
    if (closed) throw new Error(`userdata database at ${location} is closed`);
    return db;
  };
  const transaction = <T>(work: () => T): T => {
    const live = open();
    live.exec('BEGIN');
    transactionOpen = true;
    try {
      const result = work();
      live.exec('COMMIT');
      return result;
    } catch (error) {
      rollbacks += 1;
      live.exec('ROLLBACK');
      throw error;
    } finally {
      transactionOpen = false;
    }
  };
  // A pending record resumes exactly as on the next open: the sidecar is read
  // again and the same identity and authority checks run on this connection.
  const settleContinuity = (): UserdataContinuity => {
    if (continuity !== 'pending' || closed || transactionOpen) return continuity;
    try {
      continuity = verifyContinuity(db, location, inspectContinuity(location));
    } catch (error) {
      storeLogger.error({ event: 'userdata_database_continuity_unavailable', err: normalizeError(error) });
    }
    return continuity;
  };
  return {
    location,
    continuity: () => continuity,
    settleContinuity,
    prepare: (sql) => open().prepare(sql),
    exec: (sql) => open().exec(sql),
    transaction,
    durableTransaction: (work) => withDurableWrites(open(), () => transaction(work)),
    inTransaction: () => transactionOpen,
    rollbacks: () => rollbacks,
    close: () => {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
};

const cleanupBackupTemp = (temp: string): void => {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    fs.rmSync(`${temp}${suffix}`, { force: true });
  }
};

const verifyBackup = (temp: string): void => {
  const snapshot = new DatabaseSync(temp);
  try {
    snapshot.exec(BACKUP_CACHE_PRAGMA);
    // The published snapshot must be a standalone file, even on a WAL source.
    if (snapshot.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete'
      || snapshot.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') {
      throw new Error('SQLite snapshot verification failed');
    }
  } finally {
    snapshot.close();
  }
};

type BackupSkip =
  | { reason: 'wal_unavailable' | 'quarantined_database' }
  | { reason: 'size_limit' | 'insufficient_space'; bytes: number; freeBytes: number };

const availableBackupBytes = (dir: string): number => {
  const { bavail, bsize } = fs.statfsSync(dir);
  return bavail * bsize;
};

type BackupWrite = { skip: BackupSkip } | { databaseBytes: number };

/**
 * Copy the live pages into `temp` with `VACUUM INTO`, which leaves out the
 * database's free pages. It runs on the main thread in one read of the source,
 * so no write can land between sizing the copy and making it. Node's `backup()`
 * would yield between steps, but its full-size page caches left about 4 MB
 * resident after every daily snapshot.
 */
const writeBackup = (location: string, dir: string, temp: string): BackupWrite => {
  const source = new DatabaseSync(location, { readOnly: true });
  try {
    source.exec(BACKUP_CACHE_PRAGMA);
    if (source.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
      return { skip: { reason: 'wal_unavailable' } };
    }

    const { databaseBytes, bytes } = source.prepare(`
      SELECT page_count * page_size AS databaseBytes, (page_count - freelist_count) * page_size AS bytes
      FROM pragma_page_count(), pragma_freelist_count(), pragma_page_size()
    `).get() as { databaseBytes: number; bytes: number };
    const freeBytes = availableBackupBytes(dir);
    if (bytes > BACKUP_MAX_BYTES) return { skip: { reason: 'size_limit', bytes, freeBytes } };
    if (freeBytes < bytes + BACKUP_FREE_RESERVE_BYTES) {
      return { skip: { reason: 'insufficient_space', bytes, freeBytes } };
    }
    source.prepare('VACUUM INTO ?').run(temp);
    return { databaseBytes };
  } finally {
    source.close();
  }
};

const hasProtectedQuarantine = (location: string, dir: string): boolean => {
  const prefix = `${path.basename(location)}${QUARANTINE_SUFFIX}`;
  return fs.readdirSync(dir).some((name) => name.startsWith(prefix) && name.endsWith(PROTECT_BACKUPS_SUFFIX));
};

const syncPath = (location: string): void => {
  const fd = fs.openSync(location, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};

/** Preserve up to two daily snapshots. The app owns the only writer of the backup slots. */
export const backupUserdataIfDue = (location: string): BackupSkip | undefined => {
  const dir = path.dirname(location);
  const temp = `${location}.backup-tmp`;
  cleanupBackupTemp(temp);
  const [first, second] = backupSlots(location);
  const firstMtime = fs.statSync(first, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity;
  const secondMtime = fs.statSync(second, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity;
  const newestMtime = Math.max(firstMtime, secondMtime);
  const ageMs = Date.now() - newestMtime;
  const clockMovedBack = ageMs < -BACKUP_FUTURE_TOLERANCE_MS;
  if (!clockMovedBack && ageMs < BACKUP_INTERVAL_MS) return undefined;
  if (Number.isFinite(newestMtime) && hasProtectedQuarantine(location, dir)) {
    return { reason: 'quarantined_database' };
  }

  try {
    const startedAtMs = performance.now();
    const written = writeBackup(location, dir, temp);
    if ('skip' in written) return written.skip;
    verifyBackup(temp);
    const { size } = fs.statSync(temp);
    syncPath(temp);
    // Other writers can consume space while SQLite copies the snapshot.
    const freeBytes = availableBackupBytes(dir);
    if (freeBytes < BACKUP_FREE_RESERVE_BYTES) {
      return { reason: 'insufficient_space', bytes: size, freeBytes };
    }
    // Replace a future-dated slot first so it cannot force a write every hour.
    const replaceFirst = clockMovedBack ? firstMtime >= secondMtime : firstMtime <= secondMtime;
    fs.renameSync(temp, replaceFirst ? first : second);
    syncPath(dir);
    storeLogger.info({
      event: 'userdata_backup_created',
      bytes: size,
      databaseBytes: written.databaseBytes,
      durationMs: Math.round(performance.now() - startedAtMs),
    });
    return undefined;
  } finally {
    cleanupBackupTemp(temp);
  }
};

const scheduleBackups = (location: string): (() => void) => {
  let stopped = false;
  let lastSkip: BackupSkip['reason'] | undefined;
  let timer: NodeJS.Timeout;
  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      try {
        const skip = traceRuntimeWork('userdata_backup', () => backupUserdataIfDue(location));
        if (skip && skip.reason !== lastSkip) {
          storeLogger.warn({ event: 'userdata_backup_skipped', ...skip });
        }
        lastSkip = skip?.reason;
      } catch (error) {
        lastSkip = undefined;
        storeLogger.warn({ event: 'userdata_backup_failed', err: normalizeError(error) });
      } finally {
        schedule(BACKUP_CHECK_INTERVAL_MS);
      }
    }, delayMs);
    timer.unref();
  };
  schedule(BACKUP_BOOT_DELAY_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
};

/** The app's one database file, at the production path. */
export const openAppUserdataDatabase = (): UserdataDatabase => {
  const db = openUserdataDatabase(path.join(USERDATA_DIR, USERDATA_DATABASE_FILE));
  const stopBackups = scheduleBackups(db.location);
  return {
    ...db,
    close: () => {
      stopBackups();
      db.close();
    },
  };
};
