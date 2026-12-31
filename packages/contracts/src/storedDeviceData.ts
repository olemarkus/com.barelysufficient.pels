/** Whether Homey still has a device PELS holds data for. */
export type StoredDevicePresence =
  /** Homey lists it, or no full list from Homey has said otherwise since PELS started. */
  | { state: 'listed' }
  /** Homey's last full list lacks it; `sinceMs` is when PELS first saw it gone, once the clock could be read. */
  | { state: 'missing'; sinceMs?: number };

/** A device PELS holds data for; `name` as Homey last listed it, when PELS saw it there. */
export type StoredDevice = { deviceId: string; name?: string; presence: StoredDevicePresence };

/** The owner's last request to clear devices' data, by the id its request carried. */
export type DeviceDataClearRead =
  | { state: 'idle' }
  | { state: 'running' | 'done' | 'failed'; requestId: string };

export type StoredDeviceDataRead = { devices: StoredDevice[]; clear: DeviceDataClearRead };

/** `/ui_devices?deviceData=stored`; null while the app is starting. */
export type SettingsUiStoredDeviceDataPayload = { storedDeviceData: StoredDeviceDataRead | null };
