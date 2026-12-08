/** Price's read of the selected Swedish grid tariff's variable energy charge.
 * The wiring supplies it from the tariff owner. Amounts are SEK per kWh.
 * A rate requires one supported tariff version and unchanging charges over
 * the entire spot period. The fixed rate comes from the tariff. The multiplier
 * applies to the respective net and gross spot price. Undefined means no coverage. */
export type SwedishGridChargeRead =
  | { kind: 'unavailable'; reason: 'not_selected' }
  | { kind: 'unavailable'; reason: 'loading' | 'removed'; identity: string }
  | {
    kind: 'calendar';
    identity: string;
    fingerprint: string;
    rateAt(startMs: number, endMs: number): {
      fixedPriceExVat: number;
      fixedPriceIncVat: number;
      spotMultiplier: number;
    } | undefined;
  };

export type ReadSwedishGridCharges = () => SwedishGridChargeRead;
