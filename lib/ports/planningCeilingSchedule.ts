import type { PowerLimitCeiling } from '../../packages/contracts/src/capacitySettings';

/** Planning room supplied by the power owner. Boundaries lie strictly inside
 * the queried interval, and a tariff fingerprint stays stable as time advances. */
export type PlanningCeilingSchedule = {
  at(atMs: number): number | null;
  transitions(startMs: number, endMs: number): number[];
  fingerprint?: string;
};

/** Configured capacity over an entire interval, as an average rate; none when
 * both power limits are disabled. The power owner integrates every transition. */
export type PlanningPowerCeilingRead = (startMs: number, endMs: number) => PowerLimitCeiling | null;
