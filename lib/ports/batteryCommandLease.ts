/** The durations a battery's own command enforces, independently of Homey. */
export type BatteryCommandLeaseRange = { quantumMs: number; maximumMs: number };
export type BatteryCommandLeases = { charge?: BatteryCommandLeaseRange; discharge?: BatteryCommandLeaseRange };

export function boundedBatteryLeaseMs(range: BatteryCommandLeaseRange, remainingMs: number): number {
  return Math.floor(Math.min(range.maximumMs, remainingMs) / range.quantumMs) * range.quantumMs;
}
