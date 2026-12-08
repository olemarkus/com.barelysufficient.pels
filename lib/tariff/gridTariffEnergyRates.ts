import { activePeriodAt, contains, tariffClockDate } from './peakHoursDayPrices';
import type { EnergyCharge, GridTariffVersion } from './gridTariffCalendar';

const QUARTER_MS = 15 * 60_000;
export type GridTariffEnergyRate = { fixedPriceExVat: number; fixedPriceIncVat: number; spotMultiplier: number };

type ActiveEnergy = { version: GridTariffVersion; charges: EnergyCharge[] };

function activeCharges(versions: readonly GridTariffVersion[], atMs: number): ActiveEnergy | undefined {
  const candidates = versions.filter((version) => contains(version, atMs));
  if (candidates.length !== 1) return undefined;
  const version = candidates[0];
  if (!version || version.energy.state !== 'supported') return undefined;
  const local = tariffClockDate(atMs);
  return {
    version, charges: version.energy.charges.filter((charge) => contains(charge, atMs)
      && charge.periods.some((period) => activePeriodAt(period, local))),
  };
}

/** A price period must be covered by an unambiguous version and the same
 * active component set throughout. Provider validity and time-of-use bounds
 * are quarter aligned in Stockholm, including its repeated/skipped hour. */
export function readEnergyRate(
  versions: readonly GridTariffVersion[], startMs: number, endMs: number,
): GridTariffEnergyRate | undefined {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return undefined;
  const initial = activeCharges(versions, startMs);
  if (!initial) return undefined;
  const { charges, version } = initial;
  for (let at = (Math.floor(startMs / QUARTER_MS) + 1) * QUARTER_MS; at < endMs; at += QUARTER_MS) {
    const next = activeCharges(versions, at);
    if (!next || next.version !== version || next.charges.length !== charges.length
      || next.charges.some((charge, index) => charge !== charges[index])) return undefined;
  }
  let fixedPriceExVat = 0;
  let fixedPriceIncVat = 0;
  let spotMultiplier = 0;
  for (const charge of charges) {
    if (charge.kind === 'spot') {
      spotMultiplier += charge.multiplier;
    } else {
      fixedPriceExVat += charge.priceExVat;
      fixedPriceIncVat += charge.priceIncVat;
    }
  }
  return [fixedPriceExVat, fixedPriceIncVat, spotMultiplier].every(Number.isFinite)
    ? { fixedPriceExVat, fixedPriceIncVat, spotMultiplier } : undefined;
}
