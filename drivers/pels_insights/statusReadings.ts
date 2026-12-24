import type { PelsStatus } from '../../lib/plan/pelsStatus';

type StatusReading = {
  key: keyof PelsStatus;
  id: string;
  type: 'string' | 'number' | 'boolean';
};

/** The capabilities that mirror Main's live status (`PelsStatus`). */
const STATUS_READINGS: readonly StatusReading[] = [
  { key: 'peakDemandTargetKw', id: 'pels_peak_demand_target', type: 'number' },
  { key: 'solarSurplusKw', id: 'pels_solar_surplus', type: 'number' },
  { key: 'headroomKw', id: 'pels_headroom', type: 'number' },
  { key: 'powerLimitKw', id: 'pels_hourly_limit_kw', type: 'number' },
  { key: 'hourlyUsageKwh', id: 'pels_hourly_usage', type: 'number' },
  { key: 'dailyBudgetRemainingKwh', id: 'pels_daily_budget_remaining_kwh', type: 'number' },
  { key: 'dailyBudgetExceeded', id: 'pels_daily_budget_exceeded', type: 'boolean' },
  { key: 'limitReason', id: 'pels_limit_reason', type: 'string' },
  { key: 'capacityShortfall', id: 'pels_shortfall', type: 'boolean' },
  { key: 'controlledKw', id: 'pels_controlled_power', type: 'number' },
  { key: 'uncontrolledKw', id: 'pels_uncontrolled_power', type: 'number' },
  { key: 'devicesOn', id: 'pels_devices_on', type: 'number' },
  { key: 'devicesOff', id: 'pels_devices_off', type: 'number' },
];

// The status omits these exactly while they do not apply.
const OPTIONAL_KEYS: ReadonlySet<keyof PelsStatus> = new Set([
  'peakDemandTargetKw', 'solarSurplusKw', 'dailyBudgetRemainingKwh', 'dailyBudgetExceeded',
]);

// These exist only on a measured plan (`resolveMeasuredStatusFields` in
// `lib/plan/pelsStatus.ts`), so a silent meter omits them. Keeping the last
// value would show a dashboard or a Flow available power the house lacks.
const MEASURED_KEYS: ReadonlySet<keyof PelsStatus> = new Set(['headroomKw', 'controlledKw', 'uncontrolledKw']);

// These exist only against an enabled power limit. Keeping the last value would
// chart a limit the owner turned off, and room under it.
const LIMIT_KEYS: ReadonlySet<keyof PelsStatus> = new Set(['headroomKw', 'powerLimitKw']);

const isReported = (value: unknown, type: StatusReading['type']): value is string | number | boolean => (
  typeof value === type && value !== '' && (type !== 'number' || Number.isFinite(value))
);

/** Whether an omitted figure means "none now" rather than "not in this status". */
const isClearedByOmission = (status: PelsStatus, key: keyof PelsStatus): boolean => (
  status.operatingMode === 'price_only'
  || OPTIONAL_KEYS.has(key)
  || (status.powerKnown === false && MEASURED_KEYS.has(key))
  || (status.powerLimitKw === null && LIMIT_KEYS.has(key))
);

/** A reason or an alarm about a limit says nothing once that limit is off. */
const isWithoutItsLimit = (status: PelsStatus, key: keyof PelsStatus): boolean => (
  (key === 'capacityShortfall' && status.shortfallBudgetThresholdKw === null)
  || (key === 'limitReason' && status.powerLimitKw === null)
);

type ReadingValue = string | number | boolean | null;

/**
 * What a status says about each mirrored capability: its value, or null to
 * clear it. A capability the status says nothing about is left out and keeps
 * its last value.
 */
export function statusReadings(status: PelsStatus): Map<string, ReadingValue> {
  const readings = new Map<string, ReadingValue>();
  for (const { key, id, type } of STATUS_READINGS) {
    const value = status[key];
    if (isWithoutItsLimit(status, key)) readings.set(id, null);
    else if (isReported(value, type)) readings.set(id, value);
    else if (isClearedByOmission(status, key)) readings.set(id, null);
  }
  return readings;
}
