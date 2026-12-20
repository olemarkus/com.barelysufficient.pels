/**
 * What a charger's car can still take before it stops, toward the charger's
 * own charge target. Owned by `lib/objectives/` (`resolveEvChargeTowardTarget`,
 * the answer an EV Smart task plans from). Sized when read, so a charger the
 * reader never asks is never sized.
 */
export type EvChargeToStop = { read(): EvChargeRead };

export type EvChargeRead =
  /** The energy from the car's level now to its stop, kWh, at the expected rate. */
  | { kind: 'toward_stop'; energyKWh: number }
  /** No usable level, or neither a charger target below 100 % nor a limit the car reports. */
  | { kind: 'no_stop' };
