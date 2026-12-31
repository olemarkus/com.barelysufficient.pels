import { getLogger } from '../logging/logger';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import { normalizeError } from '../utils/errorUtils';

export type HeldDevices = {
  ids: ReadonlySet<string>;
  /** False while a store could not be read, so a device it alone holds is not among `ids`. */
  complete: boolean;
};

/** A store that may still hold something for a cleared device, and the error it gave, if any. */
export type StoreClearFailure = { store: string; err?: Error };

/**
 * Every store of per-device data, in the order a device is cleared. The one
 * list of what PELS holds for a device: which devices it holds data for, and
 * the one operation that clears them.
 */
export class DeviceDataRegistry {
  private readonly readFailures = new Set<string>();
  private clearing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly holders: readonly DeviceDataHolder[],
    private readonly isStopped: () => boolean,
  ) {}

  read(): HeldDevices {
    const held = this.holders.map((holder) => this.readHolder(holder));
    return { ids: new Set(held.flatMap((ids) => [...ids ?? []])), complete: !held.includes(null) };
  }

  /**
   * Remove everything PELS holds for `ids`, one clear at a time.
   *
   * @returns The stores that may still hold something. The others are cleared.
   */
  clear(ids: ReadonlySet<string>): Promise<readonly StoreClearFailure[]> {
    const run = this.clearing.then(() => this.clearEach(ids));
    this.clearing = run;
    return run;
  }

  private async clearEach(ids: ReadonlySet<string>): Promise<readonly StoreClearFailure[]> {
    const failures: StoreClearFailure[] = [];
    for (const holder of this.holders) {
      failures.push(...await this.clearHolder(holder, ids));
    }
    return failures;
  }

  private async clearHolder(holder: DeviceDataHolder, ids: ReadonlySet<string>): Promise<StoreClearFailure[]> {
    if (this.isStopped()) return [{ store: holder.name }];
    try {
      return await holder.clear(ids) ? [] : [{ store: holder.name }];
    } catch (error) {
      return [{ store: holder.name, err: normalizeError(error) }];
    }
  }

  /** A store that throws is one that cannot be read; said once until it answers again. */
  private readHolder(holder: DeviceDataHolder): Iterable<string> | null {
    try {
      const ids = holder.deviceIds();
      if (ids !== null) this.readFailures.delete(holder.name);
      return ids;
    } catch (error) {
      if (!this.readFailures.has(holder.name)) {
        this.readFailures.add(holder.name);
        getLogger('device-data').error({
          event: 'device_data_store_read_failed', store: holder.name, err: normalizeError(error),
        });
      }
      return null;
    }
  }
}
