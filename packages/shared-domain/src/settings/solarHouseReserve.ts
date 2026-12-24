import { isFiniteNumber } from '../numberGuards';

/**
 * The `solar_house_reserve_w` setting: the solar power the owner keeps for the
 * house in a home without a whole-home meter. PELS cannot measure what the
 * unmanaged part of the house uses there, so this figure stands in for it when
 * PELS estimates how much solar its devices may take.
 *
 * The settings UI writes it (Limits & safety, Home control); the runtime reads
 * it in `lib/power/meterlessSolar.ts`. Absence means {@link DEFAULT_SOLAR_HOUSE_RESERVE_W}
 * on both sides.
 *
 * Browser-safe: no Homey SDK types, no runtime imports.
 */
export const SOLAR_HOUSE_RESERVE_W = 'solar_house_reserve_w';
export const DEFAULT_SOLAR_HOUSE_RESERVE_W = 500;
export const MAX_SOLAR_HOUSE_RESERVE_W = 10_000;

/** Write policy: whole-house background use, never negative. */
export const isValidSolarHouseReserveW = (value: unknown): value is number => (
  isFiniteNumber(value) && value >= 0 && value <= MAX_SOLAR_HOUSE_RESERVE_W
);

/** Read policy: anything that is not a valid figure is the default. */
export const resolveSolarHouseReserveW = (raw: unknown): number => (
  isValidSolarHouseReserveW(raw) ? raw : DEFAULT_SOLAR_HOUSE_RESERVE_W
);
