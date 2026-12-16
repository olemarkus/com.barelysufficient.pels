import Homey from 'homey';
import { mockHomeyInstance } from '../mocks/homey';
import { io } from '../../lib/device/socketIoClient';
import { createDeviceLiveFeed, type DeviceLiveFeed } from '../../lib/device/liveFeed';
import { getLogger } from '../../lib/logging/logger';
import { createLiveFeedSocketHarness } from '../helpers/liveFeedSocketHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { partialDouble } from '../helpers/partialDouble';

vi.mock('../../lib/device/socketIoClient', () => ({ io: vi.fn() }));

const settle = async (): Promise<void> => {
  // Drain the finite handshake/subscribe promise chain; never advance timeout clocks.
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

describe('device live feed subscriptions', () => {
  let sockets: ReturnType<typeof createLiveFeedSocketHarness>;
  let feed: DeviceLiveFeed;
  const onInventoryInvalidated = vi.fn();
  const onCapabilityUpdate = vi.fn();
  const onDeviceUpdate = vi.fn();
  const onDeviceInventoryChanged = vi.fn<() => Promise<void>>();

  beforeEach(async () => {
    vi.useFakeTimers();
    onDeviceInventoryChanged.mockReset().mockResolvedValue(undefined);
    sockets = createLiveFeedSocketHarness();
    vi.mocked(io).mockReturnValue(sockets.root);
    feed = createDeviceLiveFeed({
      homey: new Homey.App(),
      logger: { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('live-feed-test') },
      callbacks: { onDeviceUpdate, onCapabilityUpdate, onDeviceInventoryChanged, onInventoryInvalidated },
    });
    await feed.start();
  });

  afterEach(async () => {
    await feed.stop();
    onDeviceUpdate.mockClear();
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('keeps a quiet namespace healthy and invalidates discovery when only that namespace disconnects', async () => {
    onInventoryInvalidated.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(feed.isHealthy()).toBe(true);
    expect(onInventoryInvalidated).not.toHaveBeenCalled();
    const connect = vi.spyOn(sockets.root, 'connect');
    sockets.namespace.serverDisconnect();
    expect(sockets.root.connected).toBe(true);
    expect(feed.getHealth()).toMatchObject({ subscriptionState: 'disconnected', reconnectCount: 1 });
    expect(onInventoryInvalidated).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect).not.toHaveBeenCalled();
    expect(feed.getHealth()).toMatchObject({ subscriptionState: 'subscribed', reconnectCount: 1 });
  });

  it('renews the handshake and restores tracked devices after the server drops the root', async () => {
    feed.updateTrackedDevices(['heater']);
    sockets.namespace.acknowledge('heater');
    await settle();
    const connect = vi.spyOn(sockets.root, 'connect');
    const emit = vi.spyOn(sockets.root, 'emit');
    vi.spyOn(mockHomeyInstance.api, 'getOwnerApiToken').mockResolvedValueOnce('renewed');
    sockets.namespace.serverDisconnect();
    sockets.serverDisconnect();
    await vi.advanceTimersByTimeAsync(4999);
    expect(connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledWith('handshakeClient', expect.objectContaining({ token: 'renewed' }), expect.anything());
    expect(feed.isHealthy()).toBe(true);
    sockets.namespace.acknowledge('heater');
    await settle();
    sockets.namespace.capability('heater');
    expect(onCapabilityUpdate).toHaveBeenCalledOnce();
    expect(sockets.namespace.subscriptions).toHaveLength(2);
  });

  it('backs off after failed session refreshes and caps the delay', async () => {
    const token = vi.spyOn(mockHomeyInstance.api, 'getOwnerApiToken');
    sockets.serverDisconnect();
    for (const delay of [5000, 10000, 20000, 40000, 60000]) {
      token.mockRejectedValueOnce(new Error('session unavailable'));
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(token).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(token).toHaveBeenCalledOnce();
      token.mockClear();
    }
    await vi.advanceTimersByTimeAsync(60000);
    expect(feed.isHealthy()).toBe(true);
  });

  it('retries an inactive root after a refused connection', async () => {
    sockets.serverDisconnect();
    const connect = vi.spyOn(sockets.root, 'connect').mockImplementationOnce(() => {
      sockets.rootEvents.emit('connect_error', new Error('refused'));
      return sockets.root;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(feed.isHealthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(feed.isHealthy()).toBe(true);
  });

  it('leaves a transport reconnect to the manager after a namespace disconnect', async () => {
    const connect = vi.spyOn(sockets.root, 'connect');
    sockets.namespace.serverDisconnect();
    sockets.root.connected = false;
    sockets.rootEvents.emit('disconnect', 'transport close');
    await vi.advanceTimersByTimeAsync(10000);
    expect(connect).not.toHaveBeenCalled();
    sockets.reconnect();
    await settle();
    expect(feed.isHealthy()).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(connect).toHaveBeenCalledOnce();
  });

  it('ignores a stale handshake timeout after a successful reconnect', async () => {
    sockets.serverDisconnect();
    const emit = vi.spyOn(sockets.root, 'emit').mockReturnValueOnce(sockets.root);
    await vi.advanceTimersByTimeAsync(5000);
    expect(feed.isHealthy()).toBe(false);
    sockets.root.connected = false;
    sockets.rootEvents.emit('disconnect', 'transport close');
    sockets.reconnect();
    await vi.advanceTimersByTimeAsync(60000);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(feed.isHealthy()).toBe(true);
  });

  it('retries a handshake timeout with backoff', async () => {
    sockets.serverDisconnect();
    vi.spyOn(sockets.root, 'emit').mockReturnValueOnce(sockets.root);
    await vi.advanceTimersByTimeAsync(29999);
    expect(feed.isHealthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(feed.isHealthy()).toBe(true);
  });

  it('does not open a namespace when stopped during token refresh', async () => {
    let resolveToken!: (token: string) => void;
    const token = new Promise<string>((resolve) => { resolveToken = resolve; });
    vi.spyOn(mockHomeyInstance.api, 'getOwnerApiToken').mockReturnValueOnce(token);
    const emit = vi.spyOn(sockets.root, 'emit');
    sockets.serverDisconnect();
    await vi.advanceTimersByTimeAsync(5000);
    await feed.stop();
    resolveToken('late');
    await settle();
    expect(emit).not.toHaveBeenCalled();
    expect(feed.isHealthy()).toBe(false);
  });

  it('cancels the pending reconnect on stop', async () => {
    const connect = vi.spyOn(sockets.root, 'connect');
    sockets.serverDisconnect();
    await feed.stop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(connect).not.toHaveBeenCalled();
  });

  it('closes the namespace when the connection drops, then subscribes again on reconnect', async () => {
    sockets.root.connected = false;
    sockets.rootEvents.emit('disconnect', 'transport close');
    expect(sockets.namespace.socket.connected).toBe(false);
    expect(feed.getHealth().reconnectCount).toBe(1);
    expect(feed.isHealthy()).toBe(false);
    sockets.reconnect();
    await settle();
    expect(feed.isHealthy()).toBe(true);
  });

  it('logs a quiet feed once per quiet spell, and again after a live frame ends it', async () => {
    const info = vi.fn();
    const structuredLog = partialDouble<ReturnType<typeof getLogger>>({ info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
    await feed.stop();
    feed = createDeviceLiveFeed({
      homey: new Homey.App(),
      logger: { log: vi.fn(), error: vi.fn(), structuredLog },
      callbacks: { onDeviceUpdate, onCapabilityUpdate, onDeviceInventoryChanged, onInventoryInvalidated },
    });
    await feed.start();
    await settle();
    const quietLines = () => info.mock.calls
      .filter(([fields]) => (fields as { event?: string }).event === 'device_live_feed_quiet').length;

    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(quietLines()).toBe(1);
    sockets.namespace.deliver('homey:manager:devices', 'device.update', { id: 'heater' });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(quietLines()).toBe(2);
  });

  it('passes a device added after boot through the update path', async () => {
    // Periodic refreshes re-read only known ids, so a car app installed later is
    // seen first by its creation frame.
    await settle();
    const car = { ...HOMEY_DEVICE_FIELDS, id: 'car-2', name: 'Polestar', class: 'car', capabilities: [], capabilitiesObj: {} };

    sockets.namespace.deliver('homey:manager:devices', 'device.create', car);
    sockets.namespace.deliver('homey:manager:devices', 'device.delete', car);

    expect(onDeviceUpdate).toHaveBeenCalledTimes(1);
    expect(onDeviceUpdate).toHaveBeenCalledWith(expect.objectContaining({ id: 'car-2' }));
  });

  it('coalesces create/delete bursts into one inventory read, without refreshing for updates', async () => {
    await settle();
    sockets.namespace.deliver('homey:manager:devices', 'device.update', { id: 'heater' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(onDeviceInventoryChanged).not.toHaveBeenCalled();
    sockets.namespace.deliver('homey:manager:devices', 'device.create', { id: 'heater' });
    await vi.advanceTimersByTimeAsync(300);
    // Deletion needs no capability payload: REST supplies the new inventory.
    sockets.namespace.deliver('homey:manager:devices', 'device.delete', { id: 'old-heater' });
    await vi.advanceTimersByTimeAsync(499);
    expect(onDeviceInventoryChanged).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onDeviceInventoryChanged).toHaveBeenCalledTimes(1);
  });

  it('bounds a continuous burst and gives a new batch time to settle', async () => {
    await settle();
    const change = () => sockets.namespace.deliver('homey:manager:devices', 'device.delete', { id: 'heater' });
    for (let i = 0; i < 10; i += 1) {
      change();
      expect(onDeviceInventoryChanged).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(onDeviceInventoryChanged).toHaveBeenCalledTimes(1);
    change();
    change();
    change();
    await vi.advanceTimersByTimeAsync(900);
    change();
    await vi.advanceTimersByTimeAsync(1499);
    expect(onDeviceInventoryChanged).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(onDeviceInventoryChanged).toHaveBeenCalledTimes(2);
  });

  it('reads again for an event during an in-flight read, without overlapping reads', async () => {
    let finishRead!: () => void;
    onDeviceInventoryChanged.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRead = resolve; }));
    await settle();
    sockets.namespace.deliver('homey:manager:devices', 'device.create', { id: 'heater' });
    await vi.advanceTimersByTimeAsync(500);
    sockets.namespace.deliver('homey:manager:devices', 'device.delete', { id: 'heater' });
    await vi.advanceTimersByTimeAsync(500);
    expect(onDeviceInventoryChanged).toHaveBeenCalledTimes(1);
    finishRead();
    await settle();
    await vi.advanceTimersByTimeAsync(500);
    expect(onDeviceInventoryChanged).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending inventory read on stop', async () => {
    await settle();
    sockets.namespace.deliver('homey:manager:devices', 'device.delete', { id: 'heater' });
    await feed.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onDeviceInventoryChanged).not.toHaveBeenCalled();
  });

  it('accepts later inventory events after a failed read', async () => {
    onDeviceInventoryChanged.mockRejectedValueOnce(new Error('offline'));
    await settle();
    sockets.namespace.deliver('homey:manager:devices', 'device.delete', { id: 'heater' });
    await vi.advanceTimersByTimeAsync(500);
    sockets.namespace.deliver('homey:manager:devices', 'device.create', { id: 'heater' });
    await vi.advanceTimersByTimeAsync(500);
    expect(onDeviceInventoryChanged).toHaveBeenCalledTimes(2);
  });

  it('subscribes once when tracked-device updates overlap before acknowledgement', async () => {
    feed.updateTrackedDevices(['heater']);
    feed.updateTrackedDevices(['heater']);
    sockets.namespace.acknowledge('heater');
    await settle();
    sockets.namespace.capability('heater');
    expect(onCapabilityUpdate).toHaveBeenCalledTimes(1);
    expect(sockets.namespace.subscriptions).toEqual(['homey:device:heater']);
  });

  it('does not attach a listener for a device removed while its subscription is pending', async () => {
    feed.updateTrackedDevices(['heater']);
    feed.updateTrackedDevices([]);
    sockets.namespace.acknowledge('heater');
    await settle();
    sockets.namespace.capability('heater');
    expect(onCapabilityUpdate).not.toHaveBeenCalled();
    expect(sockets.namespace.unsubscriptions).toContain('homey:device:heater');
  });

  it('does not continue an outdated pass into devices that are no longer tracked', async () => {
    feed.updateTrackedDevices(['heater', 'charger']);
    feed.updateTrackedDevices(['heater']);
    sockets.namespace.acknowledge('heater');
    await settle();
    expect(sockets.namespace.subscriptions).toEqual(['homey:device:heater']);
  });

  it('ignores an old acknowledgement when reconnect reuses the namespace socket', async () => {
    feed.updateTrackedDevices(['heater']);
    const acknowledgeOld = sockets.namespace.takeAcknowledgement('heater');
    sockets.reconnect();
    await settle();
    acknowledgeOld();
    sockets.namespace.acknowledge('heater');
    await settle();
    sockets.namespace.capability('heater');
    expect(onCapabilityUpdate).toHaveBeenCalledTimes(1);
  });

  it('retries a refused subscription on the next update without duplicating listeners', async () => {
    feed.updateTrackedDevices(['heater']);
    sockets.namespace.acknowledge('heater', new Error('temporarily unavailable'));
    await settle();
    feed.updateTrackedDevices(['heater']);
    sockets.namespace.acknowledge('heater');
    await settle();
    sockets.namespace.capability('heater');
    expect(onCapabilityUpdate).toHaveBeenCalledTimes(1);
    expect(sockets.namespace.subscriptions).toHaveLength(2);
  });

  it('keeps the replacement subscription when a removed device returns before the old acknowledgement', async () => {
    feed.updateTrackedDevices(['heater']);
    const acknowledgeOld = sockets.namespace.takeAcknowledgement('heater');
    feed.updateTrackedDevices([]);
    feed.updateTrackedDevices(['heater']);
    acknowledgeOld();
    await settle();
    sockets.namespace.acknowledge('heater');
    await settle();
    sockets.namespace.capability('heater');
    expect(onCapabilityUpdate).toHaveBeenCalledTimes(1);
    expect(sockets.namespace.subscriptions).toHaveLength(2);
  });

  it('retries after an acknowledgement timeout and ignores the late response', async () => {
    feed.updateTrackedDevices(['heater']);
    const acknowledgeLate = sockets.namespace.takeAcknowledgement('heater');
    await vi.advanceTimersByTimeAsync(15001);
    feed.updateTrackedDevices(['heater']);
    acknowledgeLate();
    sockets.namespace.acknowledge('heater');
    await settle();
    sockets.namespace.capability('heater');
    expect(onCapabilityUpdate).toHaveBeenCalledTimes(1);
    expect(sockets.namespace.subscriptions).toHaveLength(2);
  });

  it('ignores a subscription acknowledgement after stop', async () => {
    feed.updateTrackedDevices(['heater']);
    await feed.stop();
    sockets.namespace.acknowledge('heater');
    await settle();
    // A stopped socket hears nothing, so a frame proves nothing here. Socket.IO
    // reuses this namespace socket on the next start, so a listener a late ack
    // attached now would fire then.
    expect(sockets.namespace.events.listenerCount('homey:device:heater')).toBe(0);
  });
});
