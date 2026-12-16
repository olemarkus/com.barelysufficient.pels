import Homey from 'homey';
import { getPerfSnapshot } from '../../lib/utils/perfCounters';
import { getLogger } from '../../lib/logging/logger';
import { DEVICES_API_PATH, ENERGY_LIVE_API_PATH, setRestClient } from '../../lib/device/transport/managerHomeyApi';
import { createTestDeviceTransport, initWithLiveFeed, onObservedStateRefresh } from '../helpers/deviceTransportHarness';
import { emitDeviceInventoryChange, emitDeviceUpdate, settleLiveFeed } from '../helpers/liveFeedSocketHarness';
import { homeyDevice } from '../helpers/homeyDevicePayload';
import { mockHomeyInstance } from '../mocks/homey';

const heater = (id: string) => homeyDevice({ id, name: id, class: 'heater' }, {
  onoff: true, measure_power: 1000,
}, new Date().toISOString());

describe('device inventory events', () => {
  it.each([
    { scheduled: true, duringRead: false },
    { scheduled: true, duringRead: true },
    { scheduled: false, duringRead: true },
  ])('shares inventory reads (scheduled=$scheduled, changed in flight=$duringRead)', async ({ scheduled, duringRead }) => {
    const notify = vi.fn();
    const transport = createTestDeviceTransport(new Homey.App(), {
      log: vi.fn(), error: vi.fn(), structuredLog: getLogger('inventory-test'),
    }, {}, undefined, { onDeviceInventoryRefreshed: notify });
    const first = heater('first');
    const second = heater('second');
    let reads = 0;
    const get = vi.fn(async (path: string) => {
      if (path !== DEVICES_API_PATH) return mockHomeyInstance.api.get(path);
      reads += 1;
      if (reads === 1 && duringRead) {
        transport.requestInventoryRefresh();
        transport.requestInventoryRefresh();
        return { first };
      }
      return { first, second };
    });
    try {
      await initWithLiveFeed(transport);
      setRestClient({ get, put: vi.fn() });
      const initial = scheduled
        ? transport.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] }) : undefined;
      transport.requestInventoryRefresh();
      transport.requestInventoryRefresh();
      await initial;
      const expectedReads = duringRead ? 2 : 1;
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(expectedReads));
      expect(reads).toBe(expectedReads);
      expect(transport.getSnapshotByDeviceId('second')).toBeDefined();
    } finally {
      transport.destroy();
    }
  });

  it('counts an all-id failure recovered by a full read as fallback inventory', async () => {
    const transport = createTestDeviceTransport(new Homey.App(), {
      log: vi.fn(), error: vi.fn(), structuredLog: getLogger('inventory-test'),
    });
    try {
      await initWithLiveFeed(transport);
      const get = vi.fn(async (path: string) => {
        if (path === DEVICES_API_PATH) return { first: heater('first') };
        if (path === `${DEVICES_API_PATH}/first`) throw new Error('offline');
        return mockHomeyInstance.api.get(path);
      });
      setRestClient({ get, put: vi.fn() });
      const options = { includeLivePower: false, meterDeviceIds: [] };
      await transport.refreshSnapshot(options);
      const before = getPerfSnapshot().counts;
      await transport.refreshSnapshot({ ...options, targetedRefresh: true });
      const after = getPerfSnapshot().counts;
      for (const key of ['device_refresh_read.full_total', 'device_refresh_read.full_fallback_total']) {
        expect(after[key]).toBe((before[key] ?? 0) + 1);
      }
      expect(after['device_refresh_read.targeted_total']).toBe(before['device_refresh_read.targeted_total']);
    } finally {
      transport.destroy();
    }
  });

  it('discovers newly paired unmanaged devices and removes deleted devices from the picker', async () => {
    vi.useFakeTimers();
    const notify = vi.fn();
    const transport = createTestDeviceTransport(new Homey.App(), {
      log: vi.fn(), error: vi.fn(), structuredLog: getLogger('inventory-test'),
    }, { settings: { isManaged: () => false } }, undefined, { onDeviceInventoryRefreshed: notify });
    try {
      await initWithLiveFeed(transport);
      let inventory: Record<string, ReturnType<typeof heater>> = { first: heater('first') };
      const get = vi.fn(async (path: string) => path === DEVICES_API_PATH
        ? inventory : mockHomeyInstance.api.get(path));
      setRestClient({ get, put: vi.fn() });
      await transport.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      expect(transport.getUiPickerDevices().map((device) => device.id)).toEqual(['first']);
      inventory = { ...inventory, second: heater('second') };
      emitDeviceInventoryChange('device.create', 'second');
      await vi.advanceTimersByTimeAsync(500);
      expect(transport.getUiPickerDevices().map((device) => device.id)).toEqual(['first', 'second']);
      expect(notify).toHaveBeenCalledTimes(1);
      inventory = { first: heater('first') };
      emitDeviceInventoryChange('device.delete', 'second');
      await vi.advanceTimersByTimeAsync(500);
      expect(transport.getUiPickerDevices().map((device) => device.id)).toEqual(['first']);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(get.mock.calls.filter(([path]) => path === DEVICES_API_PATH)).toHaveLength(3);
    } finally {
      transport.destroy();
      vi.useRealTimers();
    }
  });
  it('keeps a thermostat admitted by a live update while a targeted read is pending', async () => {
    const transport = createTestDeviceTransport(new Homey.App(), {
      log: vi.fn(), error: vi.fn(), structuredLog: getLogger('inventory-test'),
    });
    const first = heater('first');
    const thermostat = homeyDevice({ id: 'thermostat', name: 'Thermostat', class: 'thermostat' }, {
      measure_temperature: 20.7, target_temperature: { value: 23, setable: true },
    }, new Date().toISOString());
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    let finishRead!: (device: typeof first) => void;
    const pending = new Promise<typeof first>((resolve) => { finishRead = resolve; });
    const targeted = { includeLivePower: false, targetedRefresh: true, meterDeviceIds: [] };
    const thermostatPath = `${DEVICES_API_PATH}/thermostat`;
    const observedRefresh = vi.fn();
    onObservedStateRefresh(transport, observedRefresh);
    const get = vi.fn(async (path: string) => {
      if (path === DEVICES_API_PATH) {
        return { first, thermostat: { ...thermostat, capabilitiesObj: {} } };
      }
      if (path === `${DEVICES_API_PATH}/first`) {
        signalStarted();
        return pending;
      }
      if (path === thermostatPath) return thermostat;
      return mockHomeyInstance.api.get(path);
    });
    try {
      await initWithLiveFeed(transport);
      setRestClient({ get, put: vi.fn() });
      await transport.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      expect(transport.getSnapshotByDeviceId('thermostat')).toBeUndefined();

      const refresh = transport.refreshSnapshot(targeted);
      await started;
      emitDeviceUpdate(thermostat);
      await settleLiveFeed();
      const admitted = transport.getSnapshotByDeviceId('thermostat');
      expect(admitted?.temperature).toMatchObject({ currentTemperature: 20.7 });

      finishRead(first);
      await refresh;
      expect(get).not.toHaveBeenCalledWith(thermostatPath);
      expect(observedRefresh).toHaveBeenLastCalledWith({
        entries: expect.arrayContaining([
          expect.objectContaining({
            observed: expect.objectContaining({ id: 'thermostat', temperature: admitted?.temperature }),
          }),
        ]),
      });
      expect(transport.getSnapshotByDeviceId('thermostat')?.temperature).toEqual(admitted?.temperature);

      await transport.refreshSnapshot(targeted);
      expect(get).toHaveBeenCalledWith(thermostatPath);
      expect(transport.getSnapshotByDeviceId('thermostat')?.temperature).toEqual(admitted?.temperature);
    } finally {
      finishRead(first);
      transport.destroy();
    }
  });

  it('waits for an older targeted read before refreshing a deleted device out of inventory', async () => {
    vi.useFakeTimers();
    const transport = createTestDeviceTransport(new Homey.App(), {
      log: vi.fn(), error: vi.fn(), structuredLog: getLogger('inventory-test'),
    });
    try {
      await initWithLiveFeed(transport);
      const first = heater('first');
      const removed = heater('removed');
      let inventory: Record<string, ReturnType<typeof heater>> = { first, removed };
      let finishOldRead!: (device: ReturnType<typeof heater>) => void;
      const oldRead = new Promise<ReturnType<typeof heater>>((resolve) => { finishOldRead = resolve; });
      const get = vi.fn(async (path: string) => {
        if (path === DEVICES_API_PATH) return inventory;
        if (path === `${DEVICES_API_PATH}/first`) return first;
        if (path === `${DEVICES_API_PATH}/removed`) return oldRead;
        return mockHomeyInstance.api.get(path);
      });
      setRestClient({ get, put: vi.fn() });
      await transport.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      const targeted = transport.refreshSnapshot({ includeLivePower: false, targetedRefresh: true, meterDeviceIds: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(get).toHaveBeenCalledWith(`${DEVICES_API_PATH}/removed`);
      inventory = { first };
      emitDeviceInventoryChange('device.delete', 'removed');
      await vi.advanceTimersByTimeAsync(500);
      expect(get.mock.calls.filter(([path]) => path === DEVICES_API_PATH)).toHaveLength(1);
      finishOldRead(removed);
      await targeted;
      await vi.advanceTimersByTimeAsync(0);
      expect(get.mock.calls.filter(([path]) => path === DEVICES_API_PATH)).toHaveLength(2);
      expect(transport.getSnapshot().map((device) => device.id)).toEqual(['first']);
    } finally {
      transport.destroy();
      vi.useRealTimers();
    }
  });

  it.each(['empty', 'failed'] as const)('retries a deferred %s inventory read on the next scheduled refresh', async (failure) => {
    vi.useFakeTimers();
    const notify = vi.fn();
    const transport = createTestDeviceTransport(new Homey.App(), {
      log: vi.fn(), error: vi.fn(), structuredLog: getLogger('inventory-test'),
    }, {}, undefined, { onDeviceInventoryRefreshed: notify });
    try {
      await initWithLiveFeed(transport);
      let degraded = false;
      let inventory: Record<string, ReturnType<typeof heater>> = { first: heater('first') };
      const get = vi.fn(async (path: string) => {
        if (path === DEVICES_API_PATH) {
          if (degraded && failure === 'failed') throw new Error('offline');
          return degraded ? {} : inventory;
        }
        return mockHomeyInstance.api.get(path);
      });
      setRestClient({ get, put: vi.fn() });
      await transport.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
      degraded = true;
      emitDeviceInventoryChange('device.create', 'second');
      await vi.advanceTimersByTimeAsync(31_000);
      expect(notify).not.toHaveBeenCalled();
      degraded = false;
      inventory = { ...inventory, second: heater('second') };
      await transport.refreshSnapshot({ includeLivePower: false, targetedRefresh: true, meterDeviceIds: [] });
      expect(transport.getSnapshot().map((device) => device.id)).toEqual(['first', 'second']);
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      transport.destroy();
      vi.useRealTimers();
    }
  });

  it('does not commit or notify when stopped while an inventory read is pending', async () => {
    vi.useFakeTimers();
    const notify = vi.fn();
    const transport = createTestDeviceTransport(new Homey.App(), {
      log: vi.fn(), error: vi.fn(), structuredLog: getLogger('inventory-test'),
    }, {}, undefined, { onDeviceInventoryRefreshed: notify });
    try {
      await initWithLiveFeed(transport);
      let finish!: (value: object) => void;
      const read = new Promise<object>((resolve) => { finish = resolve; });
      setRestClient({ get: async () => read, put: vi.fn() });
      emitDeviceInventoryChange('device.create', 'first');
      await vi.advanceTimersByTimeAsync(500);
      transport.destroy();
      finish({ first: heater('first') });
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.getSnapshot()).toEqual([]);
      expect(transport.getUiPickerDevices()).toEqual([]);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      transport.destroy();
      vi.useRealTimers();
    }
  });

  it('preserves live-report power and its timestamp when the inventory read skips live power', async () => {
    vi.useFakeTimers();
    const transport = createTestDeviceTransport(new Homey.App(), {
      log: vi.fn(), error: vi.fn(), structuredLog: getLogger('inventory-test'),
    });
    try {
      await initWithLiveFeed(transport);
      const first = homeyDevice({ id: 'first', name: 'First', class: 'socket' }, { onoff: true }, new Date().toISOString());
      setRestClient({
        get: async (path) => {
          if (path === DEVICES_API_PATH) return { first };
          if (path === ENERGY_LIVE_API_PATH) return { items: [{ type: 'device', id: 'first', values: { W: 125 } }] };
          return mockHomeyInstance.api.get(path);
        },
        put: vi.fn(),
      });
      await transport.refreshSnapshot({ meterDeviceIds: [] });
      const accepted = transport.getSnapshotByDeviceId('first')?.measuredPowerReading;
      expect(accepted).toMatchObject({ powerKw: 0.125 });
      emitDeviceInventoryChange('device.delete', 'other');
      await vi.advanceTimersByTimeAsync(500);
      expect(transport.getSnapshotByDeviceId('first')).toMatchObject({
        measuredPowerReading: accepted, measuredPowerKw: 0.125, measuredPowerSource: 'homey_energy',
      });
    } finally {
      transport.destroy();
      vi.useRealTimers();
    }
  });

});
