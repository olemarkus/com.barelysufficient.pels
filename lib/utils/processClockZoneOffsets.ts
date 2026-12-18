/**
 * A time zone's UTC offset, read through the process clock instead of `Intl`.
 *
 * Why: the first `Intl.DateTimeFormat` built in a Node process makes V8 open
 * every locale it ships to list the available ones. That maps about 6 MB of
 * locale data and allocates about 2 MB more, resident for the life of the
 * process and counted against Homey's per-app memory ceiling. The app needs
 * none of it: every day, hour and quarter boundary it draws follows from one
 * fact, a zone's UTC offset at an instant.
 *
 * How: `Date` answers that for the process's own zone from the same time-zone
 * database, without locale data. For a zone and year, the first read points
 * the process clock at the zone, finds each offset change of that year by
 * sampling and bisection, and puts the clock back. That happens in one
 * synchronous stretch, so no other code runs while the clock is moved. Every
 * later read is a lookup in the few rows found.
 *
 * Refusals: a read answers `undefined`, and the caller falls back to `Intl`,
 * when the clock cannot be trusted for the zone:
 *
 * - The runtime does not move its clock when `TZ` changes (a worker thread
 *   keeps the process's zone) or does not let `TZ` be set. Checked once against
 *   two fixed-offset zones.
 * - The zone reads as UTC all year without being a name for UTC. A zone the
 *   runtime does not know reads exactly like that, and so do the few real
 *   zones on UTC all year; `Intl` rejects the former and answers the latter.
 * - An offset is not a whole number of minutes (local mean time, before zones
 *   were standardised).
 * - The name is not shaped like `Area/Location`. The operating system reads
 *   other strings as offset rules (`UTC+2` is two hours west of UTC there) or
 *   as its own zone, where `Intl` rejects them; the legacy one-word zone names
 *   (`CET`, `Japan`) go the same way and `Intl` answers them.
 */

const SAMPLE_STEP_MS = 12 * 60 * 60 * 1000;
const BISECTION_RESOLUTION_MS = 1000;
// Zones are bounded by the homes and price areas in use, years by how far back
// a history reader looks. Oldest tables leave first.
const MAX_YEAR_TABLES = 64;

const UTC_ZONE_NAMES: ReadonlySet<string> = new Set([
  'UTC', 'Etc/UTC', 'Etc/UCT', 'UCT', 'Etc/Universal', 'Universal', 'Etc/Zulu', 'Zulu',
  'GMT', 'Etc/GMT', 'Etc/GMT0', 'GMT0', 'Etc/GMT+0', 'GMT+0', 'Etc/GMT-0', 'GMT-0',
  'Etc/Greenwich', 'Greenwich',
]);

// Letters only before the first slash: a digit or sign there starts an offset rule.
const AREA_LOCATION_NAME = /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/;

const namesAZone = (timeZone: string): boolean => (
  UTC_ZONE_NAMES.has(timeZone) || AREA_LOCATION_NAME.test(timeZone)
);

type OffsetChange = { fromMs: number; offsetMinutes: number };
type YearTable = { kind: 'known'; changes: readonly OffsetChange[] } | { kind: 'refused' };

const yearTables = new Map<string, YearTable>();

// `0 - x`, not `-x`: a zone on UTC must read as 0, never as -0.
const offsetOfProcessClockAt = (atMs: number): number => 0 - new Date(atMs).getTimezoneOffset();

/** Runs `read` with the process clock in `timeZone`, then restores the zone it had. */
const withProcessClockIn = <T>(timeZone: string, read: () => T): T => {
  /* eslint-disable functional/immutable-data -- Moving the process clock is this module's one mechanism. */
  const previous = process.env.TZ;
  process.env.TZ = timeZone;
  try {
    return read();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
  /* eslint-enable functional/immutable-data */
};

let clockFollowsZone: boolean | undefined;

const processClockFollowsZone = (): boolean => {
  if (clockFollowsZone === undefined) {
    try {
      // POSIX signs are inverted: `Etc/GMT-14` is fourteen hours ahead of UTC.
      clockFollowsZone = withProcessClockIn('Etc/GMT-14', () => offsetOfProcessClockAt(0)) === 14 * 60
        && withProcessClockIn('Etc/GMT+12', () => offsetOfProcessClockAt(0)) === -12 * 60;
    } catch {
      // A host that does not let the app set `TZ` at all.
      clockFollowsZone = false;
    }
  }
  return clockFollowsZone;
};

/** The first instant in `(lowMs, highMs]` whose offset differs from `offsetMinutes`, to the second. */
const findOffsetChange = (lowMs: number, highMs: number, offsetMinutes: number): number => {
  let low = lowMs;
  let high = highMs;
  while (high - low > BISECTION_RESOLUTION_MS) {
    const steps = Math.floor((high - low) / (2 * BISECTION_RESOLUTION_MS));
    const middle = low + Math.max(1, steps) * BISECTION_RESOLUTION_MS;
    if (offsetOfProcessClockAt(middle) === offsetMinutes) low = middle;
    else high = middle;
  }
  return high;
};

const readYearChanges = (year: number): OffsetChange[] => {
  const yearStartMs = Date.UTC(year, 0, 1);
  const yearEndMs = Date.UTC(year + 1, 0, 1);
  let offsetMinutes = offsetOfProcessClockAt(yearStartMs);
  const changes: OffsetChange[] = [{ fromMs: yearStartMs, offsetMinutes }];
  let cursorMs = yearStartMs;
  while (cursorMs < yearEndMs) {
    const sampleMs = Math.min(cursorMs + SAMPLE_STEP_MS, yearEndMs);
    if (offsetOfProcessClockAt(sampleMs) === offsetMinutes) {
      cursorMs = sampleMs;
    } else {
      // Resume from the change, so a second change inside the same step is found too.
      cursorMs = findOffsetChange(cursorMs, sampleMs, offsetMinutes);
      offsetMinutes = offsetOfProcessClockAt(cursorMs);
      // eslint-disable-next-line functional/immutable-data -- Local accumulator of one year's rows.
      changes.push({ fromMs: cursorMs, offsetMinutes });
    }
  }
  return changes;
};

const buildYearTable = (timeZone: string, year: number): YearTable => {
  if (!namesAZone(timeZone) || !processClockFollowsZone()) return { kind: 'refused' };
  const changes = withProcessClockIn(timeZone, () => readYearChanges(year));
  if (!changes.every((change) => Number.isInteger(change.offsetMinutes))) return { kind: 'refused' };
  if (changes.every((change) => change.offsetMinutes === 0) && !UTC_ZONE_NAMES.has(timeZone)) {
    return { kind: 'refused' };
  }
  return { kind: 'known', changes };
};

const yearTableFor = (timeZone: string, year: number): YearTable => {
  const key = `${timeZone}|${year}`;
  const cached = yearTables.get(key);
  if (cached) return cached;
  const built = buildYearTable(timeZone, year);
  if (yearTables.size >= MAX_YEAR_TABLES) {
    const oldest = yearTables.keys().next();
    if (!oldest.done) yearTables.delete(oldest.value);
  }
  yearTables.set(key, built);
  return built;
};

/**
 * `timeZone`'s UTC offset in minutes at `atMs`, east of UTC positive, or
 * `undefined` when the process clock cannot answer for that zone or instant.
 */
export function processClockZoneOffsetMinutes(atMs: number, timeZone: string): number | undefined {
  if (!Number.isFinite(atMs)) return undefined;
  const table = yearTableFor(timeZone, new Date(atMs).getUTCFullYear());
  if (table.kind === 'refused') return undefined;
  let offsetMinutes: number | undefined;
  for (const change of table.changes) {
    if (change.fromMs > atMs) break;
    offsetMinutes = change.offsetMinutes;
  }
  return offsetMinutes;
}
