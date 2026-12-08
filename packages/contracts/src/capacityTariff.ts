/** A complete time-dependent peak demand target selection. */
export type ActiveCapacityTariffSelection = {
  kind: 'peakHours';
  companyOrgNo: string;
  tariffName: string;
  peakLimitKw: number;
};

export type CapacityTariffSelection = { kind: 'none' } | { kind: 'peakHours'; peakLimitKw: number };

/** Main home's tariff configuration and calendar, resolved by the power owner. */
export type CapacityTariffStatus =
  | { kind: 'none' }
  | {
    kind: 'available';
    peakHoursDescription: string | null;
    coverage: { kind: 'covered'; endsAtMs: number } | { kind: 'uncovered' };
    tariffNameListed: boolean | null;
  }
  | {
    kind: 'peakHours';
    selection: ActiveCapacityTariffSelection;
    currentLimitKw: number;
    nextTransition: { atMs: number; limitKw: number } | null;
    /** Continuous validated calendar coverage from now until this exclusive end. */
    coverage: { kind: 'covered'; endsAtMs: number } | { kind: 'uncovered' };
    peakHoursDescription: string | null;
    /** Null until company data has been successfully read. */
    tariffNameListed: boolean | null;
  };

/** Explicit, lazy Limits-page discovery through the existing power read. */
export type CapacityTariffCatalogueRead =
  | { kind: 'unavailable'; reason: 'market' | 'directory' | 'company' }
  | { kind: 'directory'; companies: readonly { companyOrgNo: string; companyName: string }[] }
  | { kind: 'company'; companyOrgNo: string; tariffs: readonly { tariffName: string; hasPeakHours: boolean }[] };
