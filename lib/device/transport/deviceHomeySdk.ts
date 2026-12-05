import type Homey from 'homey';
import type { HomeyDeviceLike, Logger } from '../../utils/types';
import { getDebugEmitter } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';
import {
  createDeviceLiveFeed, type CapabilityUpdateCallback, type DeviceLiveFeed, type LiveFeedHealth,
} from '../liveFeed';
import { initHomeyHttpClient, resolveHomeyInstance } from './managerHomeyApi';
import {
  fetchDevicesByIds as fetchDevicesByIdsFromSdk,
  fetchDevicesWithFallback,
  readDeviceInventory,
  type DeviceFetchResult,
} from './managerFetch';
import { MeterInventory } from './meterInventory';
import { createExternalTemperatureSensors, type ExternalTemperatureSensors } from './externalTemperatureSensors';
import { addPerfDuration } from '../../utils/perfCounters';

const emitSdkDebug = getDebugEmitter('devices', 'devices');

export type DeviceCollector<T> = (devices: AsyncIterable<HomeyDeviceLike>) => Promise<T>;

async function* mapDevices(
  devices: AsyncIterable<HomeyDeviceLike>, map: (device: HomeyDeviceLike) => HomeyDeviceLike,
): AsyncIterable<HomeyDeviceLike> {
  for await (const device of devices) yield map(device);
}

/** Owns the Homey REST client and device realtime socket lifecycle. */
export class DeviceHomeySdk {
  readonly meterInventory = new MeterInventory(() => this.liveFeed?.isHealthy() === true);
  /** The thermostats PELS runs on external sensors, read and written at this edge. */
  readonly externalTemperature: ExternalTemperatureSensors;
  private ready = false;
  private liveFeed: DeviceLiveFeed | null = null;

  constructor(
    private readonly homey: Homey.App,
    private readonly logger: Logger,
    onDeviceUpdate: (device: HomeyDeviceLike) => void,
    onCapabilityUpdate: CapabilityUpdateCallback,
    private readonly onDeviceInventoryChanged: () => Promise<void>,
    options: Parameters<typeof createExternalTemperatureSensors>[0],
  ) {
    this.externalTemperature = createExternalTemperatureSensors(options, logger.structuredLog);
    this.externalTemperature.connect(onDeviceUpdate, onCapabilityUpdate);
  }

  get runtime(): Homey.App['homey'] { return resolveHomeyInstance(this.homey); }

  async initialize(): Promise<void> {
    if (this.ready) return;
    this.meterInventory.start();

    const homeyInstance = resolveHomeyInstance(this.homey);
    if (
      !homeyInstance?.api
      || typeof homeyInstance.api.getOwnerApiToken !== 'function'
      || typeof homeyInstance.api.getLocalUrl !== 'function'
      || !homeyInstance.cloud
      || typeof homeyInstance.cloud.getHomeyId !== 'function'
      || !homeyInstance.platform
      || !homeyInstance.platformVersion
    ) {
      this.logger.structuredLog.info({
        component: 'devices',
        event: 'device_api_init_skipped',
        reasonCode: 'sdk_api_missing',
        realtimeListenerAttached: false,
      });
      emitSdkDebug({ event: 'sdk_api_unavailable_skipping_init' });
      return;
    }

    try {
      await initHomeyHttpClient(this.homey);
    } catch (error) {
      this.logger.structuredLog.error({
        event: 'device_api_http_client_init_failed',
        reasonCode: 'http_client_init_failed',
        realtimeListenerAttached: false,
        err: normalizeError(error),
      });
      return;
    }

    this.ready = true;
    this.liveFeed = createDeviceLiveFeed({
      homey: this.homey,
      logger: this.logger,
      callbacks: {
        onDeviceUpdate: (device) => {
          this.meterInventory.observeDevice(device.id, device.capabilities);
          this.externalTemperature.handleDeviceUpdate(device);
        },
        onInventoryInvalidated: () => this.meterInventory.invalidate(),
        onDeviceInventoryChanged: this.onDeviceInventoryChanged,
        onCapabilityUpdate: (deviceId, capabilityId, value, transactionId) => (
          this.externalTemperature.handleCapabilityUpdate(deviceId, capabilityId, value, transactionId)
        ),
      },
    });
    await this.liveFeed.start();
    this.logger.structuredLog.info({
      component: 'devices',
      event: 'device_api_initialized',
    });
  }

  async fetchDevices(): Promise<DeviceFetchResult> {
    const start = Date.now();
    try {
      return await this.readFull();
    } finally {
      const durationMs = Date.now() - start;
      addPerfDuration('device_fetch_ms', durationMs);
      addPerfDuration('device_fetch_full_ms', durationMs);
    }
  }

  private async readFull(): Promise<DeviceFetchResult> {
    return this.withThermostats(await this.meterInventory.withSnapshot(
      (publish) => fetchDevicesWithFallback({ logger: this.logger, publish }),
    ));
  }

  /** A device read as the rest of PELS reads it: a load on an external sensor is its thermostat. */
  private withThermostats(result: DeviceFetchResult): DeviceFetchResult {
    return { ...result, devices: this.externalTemperature.readDevices(result.devices) };
  }

  async readDeviceInventory<T>(collect: DeviceCollector<T>): Promise<T> {
    const start = Date.now();
    try {
      const present = (device: HomeyDeviceLike) => this.externalTemperature.present(device);
      return await readDeviceInventory(this.logger, (devices) => collect(mapDevices(devices, present)));
    } finally {
      const durationMs = Date.now() - start;
      addPerfDuration('device_fetch_ms', durationMs);
      addPerfDuration('device_fetch_full_ms', durationMs);
    }
  }

  async fetchDevicesByIds(deviceIds: string[], allowFullFallback = true): Promise<DeviceFetchResult> {
    const start = Date.now();
    try {
      const read = await fetchDevicesByIdsFromSdk(
        deviceIds, this.logger, allowFullFallback ? () => this.readFull() : null,
      );
      return read.fetchSource === 'targeted_by_id' ? this.withThermostats(read) : read;
    } finally {
      const durationMs = Date.now() - start;
      addPerfDuration('device_fetch_ms', durationMs);
      addPerfDuration('device_fetch_targeted_ms', durationMs);
    }
  }

  updateTrackedDevices(deviceIds: string[]): void {
    this.liveFeed?.updateTrackedDevices(this.externalTemperature.withSensors(deviceIds));
  }

  getHealth(): LiveFeedHealth | null {
    return this.liveFeed?.getHealth() ?? null;
  }

  stop(): void {
    this.meterInventory.stop();
    void this.liveFeed?.stop();
    this.liveFeed = null;
    this.ready = false;
  }
}
