/**
 * A full device list from Homey, as the device transport hands it on: only one
 * that proves which devices Homey has (`SnapshotRefreshService.acceptRawDevices`).
 */
export type HomeyDeviceList = {
  /** Every device Homey lists, and every view PELS reads from one, with its name. */
  readonly names: ReadonlyMap<string, string>;
  /** The home batteries among the devices it could read. */
  readonly batteryIds: ReadonlySet<string>;
  /** False when a listed device could not be read, so it may be a battery `batteryIds` lacks. */
  readonly everyDeviceRead: boolean;
  /** Whether Homey has this device, or the device this view is read from, readable or not. */
  has(deviceId: string): boolean;
};
