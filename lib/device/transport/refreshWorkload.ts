import { incPerfCounter, incPerfCounters } from '../../utils/perfCounters';

/**
 * Perf counters that size the device refresh workload: who starts a refresh,
 * and how many devices each kind of read returns. Read them from the
 * `perf_counters` line next to the app's memory figures.
 */
export type InventoryCaller = 'live_feed' | 'view_removed' | 'ownership' | 'claim' | 'flow_recovery';
export type ReadReason = 'inventory' | 'targeted' | 'cold' | 'requested';

export type RefreshCaller =
  | 'snapshot_cycle'
  | 'device_poll'
  | 'post_actuation'
  /** A post-actuation read not run: every write's echo confirmed it. */
  | 'post_actuation_settled_by_echo'
  | 'stuck_confirmation'
  | 'inventory'
  | 'temperature_recovery';

export const countRefreshCaller = (caller: RefreshCaller): void => {
  incPerfCounter(`device_refresh.${caller}_total`);
};

export function countInventoryRequest(caller: InventoryCaller): void {
  countRefreshCaller('inventory');
  incPerfCounter(`device_refresh.inventory_${caller}_total`);
}

export function countRefreshRead(reason: ReadReason, targeted: boolean, deviceCount: number): void {
  const kind = targeted ? 'targeted' : 'full';
  incPerfCounters([`device_refresh_read.${kind}_total`, [`device_refresh_read.${kind}_devices_total`, deviceCount]]);
  if (!targeted) {
    const source = reason === 'targeted' ? 'fallback' : reason;
    incPerfCounter(`device_refresh_read.full_${source}_total`);
  }
}

export function countFailedRefresh(reason: ReadReason): void {
  incPerfCounter(`device_refresh_read.failed_${reason}_total`);
}
