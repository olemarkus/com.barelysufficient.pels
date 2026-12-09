/** Cumulative direct energy in the current span of confirmed heating demand. */
export type HeatingDemandObservation = {
  readonly cumulativeEnergyKWh: number;
  readonly targetC: number;
  readonly coveredSinceMs: number;
};
