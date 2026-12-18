import type { PriceDataStore } from './priceDataStore';
import { type CombinedPricesV2, isCombinedPricesV2 } from './priceTypes';
import { pruneCombinedPricesV2 } from './priceServiceCombined';

/**
 * Domain-owned read boundary for the persisted combined-prices store.
 *
 * Consumers (daily budget, flow tags, plan service, deferred recorders) depend
 * on this type, never on the store behind it, so a consumer cannot read or
 * migrate the persisted payload directly. {@link createCombinedPricesReader}
 * below owns the read and the malformed-payload recovery.
 *
 * `readStore` returns the pruned V2 store (or `null` before the first refresh
 * / for an unrecoverable payload). The pure derivations of that store live in
 * `priceStore.ts` and take a `CombinedPricesReader`, so no consumer needs the
 * SDK to obtain the flattened-hour or legacy `CombinedPriceData` views.
 */
export type CombinedPricesReader = {
  readStore(now: Date, timeZone: string): CombinedPricesV2 | null;
};

/**
 * The {@link CombinedPricesReader} over the price data store, which keeps the
 * combined prices in the userdata price cache.
 *
 * `requestRefetch` is triggered when the stored payload has an
 * unrecognised shape, so the coordinator can rebuild from raw scheme data (see
 * `PriceCoordinator.updateCombinedPrices`). Re-entrant calls within the same read are guarded by the
 * per-instance `refetchInFlight` flag; this relies on a single shared reader
 * (built once by the price wiring on the coordinator's own store, and held as
 * the app's `combinedPricesReader`), so the guard
 * covers all reads.
 */
export const createCombinedPricesReader = (
  store: PriceDataStore,
  requestRefetch: () => void,
): CombinedPricesReader => {
  // Re-entrancy guard so a recovery `requestRefetch` call cannot recurse if the
  // refetcher itself synchronously triggers another read.
  let refetchInFlight = false;
  const guardedRequestRefetch = (): void => {
    if (refetchInFlight) return;
    refetchInFlight = true;
    try { requestRefetch(); } finally { refetchInFlight = false; }
  };

  const readStore = (now: Date, timeZone: string): CombinedPricesV2 | null => {
    const raw = store.readCombinedRaw();
    if (isCombinedPricesV2(raw)) return pruneCombinedPricesV2(raw, now, timeZone);
    // Anything else (malformed, or a pre-V2 payload whose hours are all long
    // outside the window): drop and ask the
    // coordinator to rebuild. `null` is the normal pre-refresh state and not
    // actionable here — the periodic refresher populates the store on its own.
    if (raw !== null) {
      store.clearCombined();
      guardedRequestRefetch();
    }
    return null;
  };

  return { readStore };
};
