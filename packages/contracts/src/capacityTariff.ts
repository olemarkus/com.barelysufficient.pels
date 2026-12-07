/** Static contracted products offered by Göteborg Energi. */
export type GoteborgProductCode = 'GN6KW' | 'GN10KW' | 'GN14KW' | 'GN43KW';

export type CapacityTariffSelection =
  | { kind: 'none' }
  | { kind: 'goteborg'; productCode: GoteborgProductCode; chargeableLimitKw: number };

/** Main home's tariff configuration and calendar, resolved by the power owner. */
export type CapacityTariffStatus =
  | { kind: 'none' }
  | {
    kind: 'goteborg';
    selection: Extract<CapacityTariffSelection, { kind: 'goteborg' }>;
    currentLimitKw: number;
    nextTransition: { atMs: number; limitKw: number } | null;
    /** Continuous validated calendar coverage from now until this exclusive end. */
    coverage: { kind: 'covered'; endsAtMs: number } | { kind: 'uncovered' };
  };
