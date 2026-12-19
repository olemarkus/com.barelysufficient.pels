import type { ActiveCapacityTariffSelection } from '../../packages/contracts/src/capacityTariff';
import { peakHoursTargetKw } from '../../packages/shared-domain/src/settings/capacityTariff';
import type { TariffCapacitySchedule } from './heldCapacityLimit';
import { createHash } from 'node:crypto';
import type { GridTariffVersion, PeakHoursTariffVersion } from '../tariff/gridTariffCalendar';
import { contains, isPeakHour, peakDayBoundarySources, type DateWindow } from '../tariff/peakHoursDayPrices';
import { describePeakDays } from './peakHoursTariffDescription';

const HOUR_MS = 3_600_000;
/** Calendar classification is independent of the effective target and its fallback. */
export type PeakHoursRead = { readonly active: boolean | null; readonly nextChangeMs: number | null };
type SupportedVersion = Extract<PeakHoursTariffVersion, { state: 'supported' }>;

function supportedAt(versions: readonly PeakHoursTariffVersion[], atMs: number): SupportedVersion | undefined {
  const candidates = versions.filter((version) => contains(version, atMs));
  const [candidate] = candidates;
  return candidates.length === 1 && candidate?.state === 'supported' ? candidate : undefined;
}

const nextHour = (atMs: number): number => (Math.floor(atMs / HOUR_MS) + 1) * HOUR_MS;
const point = (atMs: number): DateWindow => ({ fromMs: atMs, toMs: atMs });

/** Candidate boundaries may be scanned only within segments with peak hours; long
 * off-season spans and absent/unsupported years need no per-hour work. */
function boundarySources(versions: readonly PeakHoursTariffVersion[]): DateWindow[] {
  // eslint-disable-next-line functional/immutable-data -- Sort freshly constructed transition candidates.
  return versions.flatMap((version) => [
    point(version.fromMs), point(version.toMs),
    ...(version.state === 'supported' ? peakDayBoundarySources(version.segments) : []),
  ]).sort((a, b) => a.fromMs - b.fromMs);
}

/** Immutable effective hard targets under one selected provider calendar. */
export class PeakHoursTariffSchedule implements TariffCapacitySchedule {
  readonly fingerprint: string;
  private readonly versions: readonly PeakHoursTariffVersion[];
  private readonly ordinaryLimitKw: number;
  private readonly peakLimitKw: number;
  private readonly sources: readonly DateWindow[];
  private readonly lastEndMs: number;

  constructor(
    versions: readonly GridTariffVersion[], selection: ActiveCapacityTariffSelection, ordinaryLimitKw: number,
  ) {
    this.versions = versions.filter((version) => version.companyOrgNo === selection.companyOrgNo
      && version.tariffName === selection.tariffName).map(({ companyOrgNo, tariffName, fromMs, toMs, power }) => ({
      companyOrgNo, tariffName, fromMs, toMs, ...power,
    }));
    this.sources = boundarySources(this.versions);
    this.lastEndMs = Math.max(Number.NEGATIVE_INFINITY, ...this.versions
      .filter((version) => version.state === 'supported').map((version) => version.toMs));
    this.ordinaryLimitKw = ordinaryLimitKw;
    this.peakLimitKw = peakHoursTargetKw(ordinaryLimitKw, selection);
    this.fingerprint = createHash('sha256').update(JSON.stringify([
      selection.companyOrgNo, selection.tariffName, this.ordinaryLimitKw, this.peakLimitKw, this.versions,
    ])).digest('hex');
  }

  private peakAt(atMs: number): boolean | null {
    const version = supportedAt(this.versions, atMs);
    return version ? isPeakHour(version.segments, atMs) : null;
  }

  at = (atMs: number): number => (
    this.peakAt(atMs) === false ? this.ordinaryLimitKw : this.peakLimitKw
  );

  /** Includes entering and leaving calendar coverage, even if neither changes the target. */
  readPeakHours(atMs: number): PeakHoursRead {
    const active = this.peakAt(atMs);
    for (const boundary of this.boundaries(atMs, this.lastEndMs + 1)) {
      if (this.peakAt(boundary) !== active) return { active, nextChangeMs: boundary };
    }
    return { active, nextChangeMs: null };
  }

  private *boundaries(startMs: number, endMs: number): Generator<number> {
    let lastVisitedMs = startMs;
    for (const source of this.sources) {
      const first = Math.max(nextHour(lastVisitedMs), source.fromMs);
      const last = Math.min(endMs - 1, source.toMs);
      for (let boundary = first; boundary <= last; boundary += HOUR_MS) {
        yield boundary;
        lastVisitedMs = boundary;
      }
    }
  }

  transitions = (startMs: number, endMs: number): number[] => {
    if (this.ordinaryLimitKw === this.peakLimitKw) return [];
    const changes: number[] = [];
    for (const atMs of this.boundaries(startMs, endMs)) {
      if (this.at(atMs) !== this.at(atMs - 1)) changes.push(atMs);
    }
    return changes;
  };

  coverage(atMs: number): { kind: 'covered'; endsAtMs: number } | { kind: 'uncovered' } {
    if (!supportedAt(this.versions, atMs)) return { kind: 'uncovered' };
    const versionBoundaries = [...new Set(this.versions.flatMap((version) => [version.fromMs, version.toMs]))]
      .filter((boundary) => boundary > atMs).sort((a, b) => a - b);
    for (const boundary of versionBoundaries) {
      if (!supportedAt(this.versions, boundary)) return { kind: 'covered', endsAtMs: boundary };
    }
    return { kind: 'covered', endsAtMs: this.lastEndMs };
  }

  nextTransition(atMs: number): { atMs: number; limitKw: number } | null {
    if (!this.versions.length || this.ordinaryLimitKw === this.peakLimitKw) return null;
    const current = this.at(atMs);
    for (const boundary of this.boundaries(atMs, this.lastEndMs + 1)) {
      const limitKw = this.at(boundary);
      if (limitKw !== current) return { atMs: boundary, limitKw };
    }
    return null;
  }

  peakHoursDescription(atMs: number): string | null {
    const version = supportedAt(this.versions, atMs);
    return version ? describePeakDays(version.segments) : null;
  }
}
