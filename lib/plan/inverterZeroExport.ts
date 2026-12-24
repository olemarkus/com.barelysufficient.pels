import type { ExportCost } from '../ports/exportCost';
import type { InverterDecision } from '../planContract/inverterDecision';
import type { InverterZeroExportInput } from '../ports/inverterControl';

/** Net import below this is real export, not meter noise (the watt lane's band). */
export const REAL_EXPORT_NET_IMPORT_W = -100;
/** How long after a restart a held inverter waits for the prices to load before it counts as unpriced. */
const STARTUP_PRICE_WAIT_MS = 10 * 60_000;

/**
 * Inverters whose own app holds export at zero. PELS switches the mode on once
 * in a stretch of costly export hours, when the home really exports, and off
 * when the stretch ends. The meter never switches it off again: some of these
 * inverters keep the setting in memory that takes a limited number of writes.
 */
export class ZeroExportPlanner {
  /** Handed back for a silent meter or a missing price, so not switched on again before the next costly stretch. */
  private readonly spent = new Set<string>();
  private priceWaitEndsAtMs: number | null = null;
  private priced = false;

  decide(
    inputs: readonly InverterZeroExportInput[], netImportW: number, cost: ExportCost, nowMs: number,
  ): InverterDecision[] {
    if (cost !== 'unavailable') this.priced = true;
    if (cost === 'not_costly') this.spent.clear();
    const waiting = this.awaitsFirstPrice(nowMs);
    return inputs.flatMap((input): InverterDecision[] => {
      const { deviceId } = input;
      const allowed = input.enabled && !this.spent.has(deviceId);
      if (input.state !== 'held') {
        return allowed && cost === 'costly' && input.state === 'free' && netImportW < REAL_EXPORT_NET_IMPORT_W
          ? [{ kind: 'zero_export', deviceId }] : [];
      }
      if (allowed && (cost === 'costly' || waiting)) return [{ kind: 'zero_export', deviceId }];
      // Turned off by the owner, it may start again as soon as it is turned back on.
      if (input.enabled && cost === 'unavailable') this.spent.add(deviceId);
      return [{ kind: 'release', deviceId }];
    });
  }

  /** A restart loads the prices after the claim: releasing meanwhile would cost two setting writes each time. */
  private awaitsFirstPrice(nowMs: number): boolean {
    this.priceWaitEndsAtMs ??= nowMs + STARTUP_PRICE_WAIT_MS;
    return !this.priced && nowMs < this.priceWaitEndsAtMs;
  }

  /** No meter reading, or no control: hand every held inverter back. */
  releaseAll(inputs: readonly InverterZeroExportInput[]): InverterDecision[] {
    return inputs.flatMap(({ deviceId, state }): InverterDecision[] => {
      if (state !== 'held') return [];
      this.spent.add(deviceId);
      return [{ kind: 'release', deviceId }];
    });
  }
}
