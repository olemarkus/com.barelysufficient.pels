/**
 * One store of per-device data, as its owner offers it to the registry that
 * clears a device (`lib/deviceData/deviceDataRegistry.ts`). The owner
 * implements it, so what "stored for this device" means stays with whoever
 * reads and writes the store.
 */
export type DeviceDataHolder = {
  /** The settings key or table, for logs. */
  readonly name: string;
  /** The Homey device ids with something stored; `null` while the store cannot be read. */
  deviceIds(): Iterable<string> | null;
  /**
   * Remove everything stored for `ids`, from the owner's memory and from the
   * store. `false` when any of it may still be stored. A store that holds
   * nothing for them answers `true` and writes nothing.
   */
  clear(ids: ReadonlySet<string>): boolean | Promise<boolean>;
};
