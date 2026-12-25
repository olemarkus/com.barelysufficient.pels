/**
 * The boundary rule for a reported state of charge: a finite percentage in
 * [0, 100], rounded to one decimal, or `undefined` for a reading PELS cannot use.
 * Every state-of-charge reader applies it, so consumers of an accepted
 * percentage do not range-check it again.
 */
export function normalizeStateOfChargePercent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 100) return undefined;
  return Math.round(value * 10) / 10;
}
