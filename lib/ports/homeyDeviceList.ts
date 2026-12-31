/**
 * A full device list from Homey, as the device transport hands it on: only one
 * that proves which devices Homey has (`SnapshotRefreshService.acceptRawDevices`).
 */
export type HomeyDeviceList = {
  /** Every device Homey lists, and every view PELS reads from one, with its name. */
  readonly names: ReadonlyMap<string, string>;
  /** Whether Homey has this device, or the device this view is read from, readable or not. */
  has(deviceId: string): boolean;
};
