import type {
  ActiveCapacityTariffSelection, CapacityTariffSelection, CapacityTariffStatus,
} from '../../packages/contracts/src/capacityTariff';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import { hasPeakDay } from '../tariff/peakHoursDayPrices';
import { selectablePeakHoursTariffNames } from '../tariff/gridTariffCalendar';
import type { GridTariffIdentity, SelectedGridTariffRead } from '../tariff/gridTariffOwner';
import { PeakHoursTariffSchedule } from './peakHoursTariffCalendar';

const matches = (read: SelectedGridTariffRead, selection: ActiveCapacityTariffSelection): boolean => (
  read.kind !== 'not_selected' && read.identity.companyOrgNo === selection.companyOrgNo
  && read.identity.tariffName === selection.tariffName
);

/** Limits owns the lower kW choice; the catalogue owner supplies the selected
 * identity and already validated calendar shared with energy prices. */
export class PeakHoursTariffPolicy {
  private eligibility?: { identity: GridTariffIdentity; previouslyEligible: boolean };
  private scheduleCache?: { key: string; schedule: PeakHoursTariffSchedule };
  private statusCache?: {
    schedule: PeakHoursTariffSchedule; hour: number; listed: boolean | null; status: CapacityTariffStatus;
  };

  constructor(private readonly readSelected: () => SelectedGridTariffRead) {}

  resolveSelection(policy: CapacityTariffSelection): ActiveCapacityTariffSelection | undefined {
    const read = this.readSelected();
    if (read.kind === 'not_selected') {
      this.eligibility = undefined;
      return undefined;
    }
    const eligible = this.canUsePeakPolicy(read);
    if (policy.kind !== 'peakHours' || !eligible) return undefined;
    return { ...policy, ...read.identity };
  }

  private canUsePeakPolicy(read: Exclude<SelectedGridTariffRead, { kind: 'not_selected' }>): boolean {
    const identity = read.identity;
    const previous = this.eligibility;
    const sameIdentity = previous !== undefined && previous.identity.companyOrgNo === identity.companyOrgNo
      && previous.identity.tariffName === identity.tariffName;
    const knownPeakHours = read.kind === 'calendar' && read.versions.some((version) => (
      version.power.state === 'supported' && hasPeakDay(version.power.segments, version.fromMs)
    ));
    const previouslyEligible = knownPeakHours || (sameIdentity && previous?.previouslyEligible === true);
    this.eligibility = { identity, previouslyEligible };
    if (previouslyEligible || read.kind !== 'calendar') return true;
    // With an expressly peakless future tariff, an old lower-target preference
    // must not newly take effect. An unavailable/expired calendar remains an
    // uncertain read, so a saved enabled policy still carries its safe fallback.
    const future = read.versions.filter((version) => version.toMs > Date.now());
    return future.length === 0 || future.some((version) => version.power.state === 'unsupported');
  }

  private scheduleFor(
    selection: ActiveCapacityTariffSelection, ordinaryKw: number, read: SelectedGridTariffRead,
  ): PeakHoursTariffSchedule {
    const calendar = read.kind === 'calendar' && matches(read, selection) ? read : undefined;
    const key = JSON.stringify([selection, ordinaryKw, calendar?.marks.power]);
    if (this.scheduleCache?.key === key) return this.scheduleCache.schedule;
    const schedule = new PeakHoursTariffSchedule(calendar?.versions ?? [], selection, ordinaryKw);
    this.scheduleCache = { key, schedule };
    return schedule;
  }

  schedule(scalars: CapacityScalarSettings): PeakHoursTariffSchedule | undefined {
    const selection = scalars.capacityTariff;
    if (!selection) return undefined;
    const read = this.readSelected();
    return read.kind === 'not_selected' ? undefined : this.scheduleFor(selection, scalars.limitKw, read);
  }

  private availableStatus(
    scalars: CapacityScalarSettings, read: SelectedGridTariffRead, atMs: number,
  ): CapacityTariffStatus {
    if (read.kind !== 'calendar'
      || !selectablePeakHoursTariffNames(read.versions, atMs).includes(read.identity.tariffName)) {
      return { kind: 'none' };
    }
    const selection = { kind: 'peakHours', ...read.identity, peakLimitKw: scalars.limitKw } as const;
    const schedule = this.scheduleFor(selection, scalars.limitKw, read);
    return {
      kind: 'available', coverage: schedule.coverage(atMs),
      peakHoursDescription: schedule.peakHoursDescription(atMs), tariffNameListed: true,
    };
  }

  status(scalars: CapacityScalarSettings, atMs: number): CapacityTariffStatus {
    const read = this.readSelected();
    const selection = scalars.capacityTariff;
    if (!selection) return this.availableStatus(scalars, read, atMs);
    if (read.kind === 'not_selected') return { kind: 'none' };
    const schedule = this.scheduleFor(selection, scalars.limitKw, read);
    const listed = this.listed(read, selection, atMs);
    const hour = Math.floor(atMs / 3_600_000);
    const cached = this.statusCache;
    if (cached?.schedule === schedule && cached.hour === hour && cached.listed === listed) return cached.status;
    const status: CapacityTariffStatus = {
      kind: 'peakHours', selection,
      currentLimitKw: schedule.at(atMs), nextTransition: schedule.nextTransition(atMs),
      coverage: schedule.coverage(atMs), peakHoursDescription: schedule.peakHoursDescription(atMs),
      tariffNameListed: listed,
    };
    this.statusCache = { schedule, hour, listed, status };
    return status;
  }

  private listed(read: SelectedGridTariffRead, selection: ActiveCapacityTariffSelection, atMs: number): boolean | null {
    if (!matches(read, selection)) return null;
    if (read.kind === 'removed') return false;
    return read.kind === 'calendar'
      ? selectablePeakHoursTariffNames(read.versions, atMs).includes(selection.tariffName) : null;
  }
}
