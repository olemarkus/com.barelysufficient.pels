/** Per-battery discharge debit, independent of permission to control it. */
export type StorageDischargeObservation = {
  dischargeW: number;
  /** Releasable when the battery is available; reserved when unavailable. */
  heldDischarge: 'releasable' | 'reserved';
};
