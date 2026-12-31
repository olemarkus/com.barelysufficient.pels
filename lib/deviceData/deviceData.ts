/**
 * Everything PELS holds for a device, cleared as one operation: when the owner
 * asks for it, and by itself once Homey has been without the device for 30
 * days (`devicePresence.ts`). Both run `DeviceDataRegistry.clear`.
 *
 * Homey's device lists are judged where they are accepted, but nothing is
 * cleared there: a clear writes settings and cancels Smart tasks, so it runs on
 * its own turn, and only once the app has started.
 */
import type { DeviceDataClearRead, StoredDeviceDataRead } from '../../packages/contracts/src/storedDeviceData';
import {
  DEVICE_DATA_CLEAR_REQUEST, readDeviceDataClearRequest, type DeviceDataClearRequest,
} from '../../packages/shared-domain/src/settings/deviceDataClear';
import { getLogger } from '../logging/logger';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { HomeyDeviceList } from '../ports/homeyDeviceList';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { UserdataDatabase } from '../store/userdataDatabase';
import { normalizeError } from '../utils/errorUtils';
import type { TimerRegistry } from '../utils/timerRegistry';
import { DeviceDataRegistry } from './deviceDataRegistry';
import { DevicePresence } from './devicePresence';
import { createDevicePresenceStore, type DevicePresenceStore } from './devicePresenceStore';

type SettingsEvents = {
  on(event: 'set', listener: (key: string) => void): unknown;
  removeListener(event: 'set', listener: (key: string) => void): unknown;
};

const CLEAR_TIMER = 'missingDeviceDataClear';
const COUNT_TIMER = 'missingDeviceCount';
const COUNT_INTERVAL_MS = 60 * 60 * 1000;

export class DeviceData {
  private readonly registry: DeviceDataRegistry;
  private readonly presence: DevicePresence;
  private presenceStore?: DevicePresenceStore;
  private outcome: DeviceDataClearRead = { state: 'idle' };
  private started = false;
  private lastFailure = '';

  constructor(
    private readonly settings: Pick<SettingsPort, 'get' | 'unset'>,
    private readonly timers: TimerRegistry,
    getDatabase: () => UserdataDatabase,
    holders: readonly DeviceDataHolder[],
    private readonly readFullDeviceList: () => Promise<void>,
  ) {
    this.registry = new DeviceDataRegistry(holders, () => !this.started);
    this.presence = new DevicePresence(
      this.registry, () => (this.presenceStore ??= createDevicePresenceStore(getDatabase())),
    );
  }

  /** Whether Homey's last full device list lacks this device. */
  readonly isMissing = (deviceId: string): boolean => this.presence.isMissing(deviceId);

  /** A full device list from Homey was accepted. */
  readonly observeDeviceList = (list: HomeyDeviceList): void => {
    this.presence.observe(list);
    this.scheduleMissingDeviceClear();
  };

  /**
   * The app has started: due devices are cleared and requests taken from now
   * on. A request is taken only as it is written, so one left from an earlier
   * run is never carried out.
   */
  attach(events: SettingsEvents): void {
    this.started = true;
    events.on('set', this.onSettingChanged);
    this.timers.registerInterval(COUNT_TIMER, setInterval(this.countMissingTime, COUNT_INTERVAL_MS));
    this.scheduleMissingDeviceClear();
  }

  detach(events: SettingsEvents): void {
    this.started = false;
    this.timers.clear(CLEAR_TIMER);
    this.timers.clear(COUNT_TIMER);
    this.presence.saveCount();
    events.removeListener('set', this.onSettingChanged);
  }

  read(): StoredDeviceDataRead {
    return { devices: this.presence.readStoredDevices(Date.now()), clear: this.outcome };
  }

  private readonly onSettingChanged = (key: string): void => {
    if (key !== DEVICE_DATA_CLEAR_REQUEST || !this.started) return;
    const request = this.takeRequest();
    if (request === null) return;
    this.outcome = { state: 'running', requestId: request.id };
    void this.clear(new Set(request.deviceIds), 'manual').then((cleared) => {
      this.outcome = { state: cleared ? 'done' : 'failed', requestId: request.id };
    });
  };

  private takeRequest(): DeviceDataClearRequest | null {
    try {
      const request = readDeviceDataClearRequest(this.settings.get(DEVICE_DATA_CLEAR_REQUEST));
      if (request !== null) this.settings.unset(DEVICE_DATA_CLEAR_REQUEST);
      return request;
    } catch (error) {
      getLogger('device-data').error({ event: 'device_data_clear_request_failed', err: normalizeError(error) });
      return null;
    }
  }

  /**
   * A quiet home may get no full list for weeks, so a device that is due is
   * checked against a new one, which clears it.
   */
  private readonly countMissingTime = (): void => {
    this.presence.saveCount();
    if (this.presence.dueForClearing().size === 0) return;
    void this.readFullDeviceList().catch((error: unknown) => {
      getLogger('device-data').warn({ event: 'missing_device_check_failed', err: normalizeError(error) });
    });
  };

  private scheduleMissingDeviceClear(): void {
    if (!this.started || this.timers.has(CLEAR_TIMER) || this.presence.dueForClearing().size === 0) return;
    this.timers.registerTimeout(CLEAR_TIMER, setTimeout(() => {
      this.timers.clear(CLEAR_TIMER);
      const due = this.presence.dueForClearing();
      if (due.size > 0) void this.clear(due, 'automatic');
    }, 0));
  }

  /** The one clear. A store that failed keeps the device listed, and a missing device's 30 days standing. */
  private async clear(ids: ReadonlySet<string>, trigger: 'automatic' | 'manual'): Promise<boolean> {
    const failures = await this.registry.clear(ids);
    const deviceIds = [...ids].sort();
    if (failures.length === 0) {
      this.presence.forget(ids);
      this.lastFailure = '';
      getLogger('device-data').info({ event: 'device_data_cleared', trigger, deviceIds });
      return true;
    }
    // A missing device is tried again at every full list: the same failure is said once.
    const failure = JSON.stringify([trigger, deviceIds, failures.map(({ store }) => store)]);
    if (this.started && (trigger === 'manual' || failure !== this.lastFailure)) {
      getLogger('device-data').warn({ event: 'device_data_clear_incomplete', trigger, deviceIds, failures });
    }
    this.lastFailure = failure;
    return false;
  }
}
