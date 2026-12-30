/*
 * Device live feed adapter using Homey's local Web API socket.io subscription.
 *
 * Root cause of the missing live updates (prior to this module):
 * PR "Remove homey-api dependency" (commit e6190db) replaced the homey-api library
 * with a fallback using homey.api.getApi('homey:manager:devices').on('realtime', ...).
 * That SDK path is the app<->settings-page messaging channel, NOT a manager event bus.
 * It never fires device updates. Live updates previously worked via the homey-api
 * library's socket.io client against the local HTTP API.
 *
 * Protocol (reverse-engineered from homey-api HomeyAPIV3.js):
 *   1. socket.io connect to <baseUrl>, websocket transport, autoConnect=false
 *   2. on connect: emit('handshakeClient', { token, homeyId }) → { namespace }
 *   3. open sub-socket at namespace (e.g. '/api'), wait for connect
 *   4. emit('subscribe', 'homey:manager:devices') → ack
 *   5. sub-socket emits events as: .on('homey:manager:devices', (eventName, data) => ...)
 *      where eventName is 'device.update', 'device.create', 'device.delete'
 *      and data is a full HomeyDeviceLike object including capabilitiesObj with live values
 *
 * Per-device capability events (homey:device:{id}):
 *   After subscribing to homey:manager:devices, we also subscribe to homey:device:{id}
 *   for each tracked device. Events arrive as (eventName='capability', data) where
 *   data = { capabilityId, value, transactionId?, transactionTime? }.
 *   These fire on every API write — immediately when the user changes a device via
 *   the Homey app, without waiting for device hardware confirmation. This is how
 *   homey-api's makeCapabilityInstance() worked internally. A write's event carries
 *   the transactionId its writer supplied; PELS supplies its own, so the transport
 *   recognises PELS's echoes (`transport/ownCapabilityWrites.ts`). Homey gives every
 *   other event a random id.
 *
 * Note: no targeted HTTP fetch is needed — the device.update payload carries the
 * whole device, capabilitiesObj with current values and lastUpdated timestamps.
 * Each capability is validated independently at `transport/deviceReadContract.ts`.
 * A rejected field keeps its last accepted value and source date, or is withheld
 * until first observed; valid siblings still reach the transport. Only an
 * unreadable capability-list/value-map envelope ignores the whole update.
 */
import { LiveFeedRecovery, RECONNECT_DELAY_MS, RECONNECT_DELAY_MAX_MS } from './liveFeedRecovery';
import type Homey from 'homey';
import { io, type Manager as SocketIOManager, type Socket as SocketIOSocket } from './socketIoClient';
import type { HomeyDeviceLike, Logger } from '../utils/types';
import { compactDeviceForTransport, parseHomeyDevicePayload } from './transport/homeyDevicePayload';
import { resolveHomeyInstance } from './transport/managerHomeyApi';
import { normalizeError } from '../utils/errorUtils';
import { traceRuntimeWork } from '../utils/runtimeTrace';
import { getDebugEmitter } from '../logging/logger';

const DEVICES_URI = 'homey:manager:devices';
const DEVICE_UPDATE_EVENT = 'device.update';
const DEVICE_CREATE_EVENT = 'device.create';
const DEVICE_DELETE_EVENT = 'device.delete';
const INVENTORY_DELAY_MS = { normal: 500, burst: 1500, maxWait: 3000 } as const;
const DEVICE_CAPABILITY_EVENT = 'capability';
const DEVICE_URI_PREFIX = 'homey:device:';
const HANDSHAKE_TIMEOUT_MS = 15_000;
const SUBSCRIBE_TIMEOUT_MS = 15_000;
const QUIET_FEED_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes
const QUIET_CHECK_INTERVAL_MS = 60 * 1000;

const emitDeviceDebug = getDebugEmitter('devices', 'devices');

export type LiveFeedHealth = {
  subscriptionState: 'disconnected' | 'connecting' | 'connected' | 'subscribed';
  lastLiveEventMs: number | null;
  liveEventCount: number;
  ignoredLiveEventCount: number;
  reconnectCount: number;
  lastReconnectMs: number | null;
  lastSuccessfulSubscriptionMs: number | null;
};

export type DeviceLiveFeed = {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  isHealthy: () => boolean;
  getHealth: () => LiveFeedHealth;
  /** Update the set of device IDs to subscribe to for per-capability events. Fire-and-forget. */
  updateTrackedDevices: (deviceIds: readonly string[]) => void;
};

type HandshakeResult = { namespace: string };

/** One per-device `capability` event; `transactionId` is absent only when Homey sent none. */
export type CapabilityUpdateCallback = (
  deviceId: string,
  capabilityId: string,
  value: unknown,
  transactionId: string | undefined,
) => void;

type FeedCallbacks = {
  onDeviceUpdate: (device: HomeyDeviceLike) => void;
  onDeviceInventoryChanged: () => Promise<void>;
  onInventoryInvalidated?: () => void;
  onCapabilityUpdate?: CapabilityUpdateCallback;
};

type ConnectionDetails = {
  baseUrl: string;
  token: string;
  homeyId: string;
};

class DeviceLiveFeedImpl implements DeviceLiveFeed {
  private readonly logger: Logger;
  private readonly callbacks: FeedCallbacks;
  private readonly homeyInstance: ReturnType<typeof resolveHomeyInstance>;

  private rootSocket: SocketIOSocket | null = null;
  private recovery?: LiveFeedRecovery;
  private namespaceAttempt?: symbol;
  private namespacedSocket: SocketIOSocket | null = null;
  private stopped = false;
  private inventoryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private inventoryEvents = 0;
  private inventoryDeadline?: ReturnType<typeof setTimeout>;
  private inventoryRefreshRunning = false;
  private quietCheckTimer: ReturnType<typeof setInterval> | null = null;
  private quietEmittedAt: number | null = null;
  private trackedDeviceIds: ReadonlySet<string> = new Set();
  private subscribedDeviceIds: Set<string> = new Set();
  // An attempt is reserved before awaiting its acknowledgement. Its token also
  // fences late replies when Socket.IO reuses the same socket after reconnect.
  private readonly pendingDeviceSubscriptions = new Map<string, symbol>();

  private health: LiveFeedHealth = {
    subscriptionState: 'disconnected',
    lastLiveEventMs: null,
    liveEventCount: 0,
    ignoredLiveEventCount: 0,
    reconnectCount: 0,
    lastReconnectMs: null,
    lastSuccessfulSubscriptionMs: null,
  };

  constructor(homey: Homey.App, logger: Logger, callbacks: FeedCallbacks) {
    this.logger = logger;
    this.callbacks = callbacks;
    this.homeyInstance = resolveHomeyInstance(homey);
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.startQuietFeedMonitor();
    try {
      await this.connect();
    } catch (error) {
      this.health.subscriptionState = 'disconnected';
      this.logger.structuredLog.error({
        component: 'devices',
        source: 'web_api_subscription',
        event: 'device_live_feed_connect_failed',
        err: normalizeError(error),
        subscriptionState: this.health.subscriptionState,
      });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.namespaceAttempt = undefined;
    this.recovery?.stop();
    this.clearInventoryTimers();
    this.inventoryEvents = 0;
    if (this.quietCheckTimer) {
      clearInterval(this.quietCheckTimer);
      this.quietCheckTimer = null;
    }
    try {
      this.closeNamespacedSocket();
    } catch { /* ignore */ }
    try {
      this.rootSocket?.removeAllListeners();
      this.rootSocket?.disconnect();
    } catch { /* ignore */ }
    this.rootSocket = null;
    this.health.subscriptionState = 'disconnected';
    this.logger.structuredLog.info({
      component: 'devices',
      source: 'web_api_subscription',
      event: 'device_live_feed_stopped',
      liveEventCount: this.health.liveEventCount,
      ignoredLiveEventCount: this.health.ignoredLiveEventCount,
      reconnectCount: this.health.reconnectCount,
    });
  }

  isHealthy(): boolean {
    return this.health.subscriptionState === 'subscribed';
  }

  getHealth(): LiveFeedHealth {
    return { ...this.health };
  }

  updateTrackedDevices(deviceIds: readonly string[]): void {
    const nextSet = new Set(deviceIds);
    this.trackedDeviceIds = nextSet;
    if (!this.namespacedSocket?.connected) return;
    void this.syncDeviceSubscriptions(nextSet);
  }

  private async resolveConnectionDetails(): Promise<ConnectionDetails | null> {
    const api = (this.homeyInstance as {
      api?: {
        getOwnerApiToken?: () => Promise<string>;
        getLocalUrl?: () => Promise<string>;
      };
    }).api;
    const cloud = (this.homeyInstance as {
      cloud?: { getHomeyId?: () => Promise<string> };
    }).cloud;
    if (!api?.getOwnerApiToken || !api?.getLocalUrl || !cloud?.getHomeyId) return null;
    const [token, baseUrl, homeyId] = await Promise.all([
      api.getOwnerApiToken(),
      api.getLocalUrl(),
      cloud.getHomeyId(),
    ]);
    if (!token || !baseUrl || !homeyId) return null;
    return { baseUrl, token, homeyId };
  }

  private async connect(): Promise<void> {
    this.health.subscriptionState = 'connecting';
    const details = await this.resolveConnectionDetails();
    if (this.stopped) return;
    if (!details) {
      this.health.subscriptionState = 'disconnected';
      this.logger.structuredLog.info({
        component: 'devices',
        source: 'web_api_subscription',
        event: 'device_live_feed_stopped',
        reason: 'prerequisites_missing',
      });
      return;
    }
    const { baseUrl } = details;
    this.logger.structuredLog.info({
      component: 'devices',
      source: 'web_api_subscription',
      event: 'device_live_feed_started',
      baseUrl,
      subscriptionState: this.health.subscriptionState,
    });

    this.rootSocket = io(baseUrl, {
      autoConnect: false,
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: RECONNECT_DELAY_MS,
      reconnectionDelayMax: RECONNECT_DELAY_MAX_MS,
    });

    this.rootSocket.on('disconnect', (reason: string) => {
      this.namespaceAttempt = undefined;
      // Otherwise Socket.IO reopens the namespace itself on reconnect, and the
      // server closes the connection when the handshake then opens it again.
      this.closeNamespacedSocket();
      this.callbacks.onInventoryInvalidated?.();
      this.health.subscriptionState = 'disconnected';
      this.recordReconnect(reason);
    });

    this.recovery = new LiveFeedRecovery(this.rootSocket, () => {
      this.logger.structuredLog.info({
        component: 'devices', source: 'web_api_subscription',
        event: 'device_live_feed_reconnected',
        reconnectAttempt: this.health.reconnectCount,
        subscriptionState: this.health.subscriptionState,
      });
      void this.subscribe();
    });

    this.rootSocket.on('connect_error', (err: Error) => {
      this.logger.structuredLog.error({
        component: 'devices', source: 'web_api_subscription',
        event: 'device_live_feed_connect_error',
        err: normalizeError(err), subscriptionState: this.health.subscriptionState,
      });
    });

    await this.recovery.connect(HANDSHAKE_TIMEOUT_MS);
    if (this.stopped || !this.rootSocket.connected) return;
    this.logger.structuredLog.info({
      component: 'devices', source: 'web_api_subscription',
      event: 'device_live_feed_root_connected', baseUrl,
    });
    this.health.subscriptionState = 'connected';
    await this.subscribe(details);
  }

  // The reconnect count also marks the observation boundary for in-flight inventory reads.
  private recordReconnect(reason: string): void {
    if (this.stopped) return;
    this.health.reconnectCount += 1;
    this.health.lastReconnectMs = Date.now();
    this.logger.structuredLog.info({
      component: 'devices', source: 'web_api_subscription',
      event: 'device_live_feed_reconnect_scheduled', reason,
      reconnectAttempt: this.health.reconnectCount, subscriptionState: this.health.subscriptionState,
    });
  }

  private async subscribe(initial?: ConnectionDetails): Promise<void> {
    const attempt = Symbol();
    this.namespaceAttempt = attempt;
    try {
      const details = initial ?? await this.resolveConnectionDetails();
      if (this.namespaceAttempt !== attempt) return;
      if (!details) throw new Error('Missing live feed connection details');
      await this.handshakeAndSubscribe(details, attempt);
    } catch (error) {
      if (this.namespaceAttempt !== attempt) return;
      this.namespaceAttempt = undefined;
      this.closeNamespacedSocket();
      this.health.subscriptionState = 'disconnected';
      this.recovery?.schedule();
      this.logger.structuredLog.error({
        component: 'devices', source: 'web_api_subscription',
        event: initial ? 'device_live_feed_connect_failed' : 'device_live_feed_reconnect_failed',
        err: normalizeError(error), reconnectAttempt: this.health.reconnectCount,
      });
    }
  }

  private async handshakeAndSubscribe({ token, homeyId }: ConnectionDetails, attempt: symbol): Promise<void> {
    const handshake = await this.emitHandshake({ token, homeyId });
    if (this.namespaceAttempt !== attempt) return;
    // Tear down the old socket BEFORE opening a new one — Manager caches sockets by namespace,
    // so disconnecting after would kill the newly created socket.
    this.closeNamespacedSocket();
    const sub = this.openNamespacedSocket(handshake.namespace);
    this.namespacedSocket = sub;
    sub.once('disconnect', (reason) => {
      if (this.namespaceAttempt !== attempt) return;
      this.namespaceAttempt = undefined;
      this.health.subscriptionState = 'disconnected';
      this.callbacks.onInventoryInvalidated?.();
      if (reason !== 'io server disconnect') return;
      this.recordReconnect(reason);
      this.recovery?.schedule();
    });
    await this.waitForNamespaceConnect(sub, handshake.namespace);
    if (this.stopped || this.namespaceAttempt !== attempt) return;
    await this.emitSubscribeUri(sub, DEVICES_URI);
    if (this.stopped || this.namespaceAttempt !== attempt) return;
    this.callbacks.onInventoryInvalidated?.();
    this.recovery?.subscribed();
    this.health.subscriptionState = 'subscribed';
    this.health.lastSuccessfulSubscriptionMs = Date.now();
    this.attachDeviceUpdateListener(sub);
    this.logger.structuredLog.info({
      component: 'devices', source: 'web_api_subscription',
      event: 'device_live_feed_started',
      namespace: handshake.namespace, uri: DEVICES_URI,
      subscriptionState: this.health.subscriptionState,
    });
    void this.syncDeviceSubscriptions(this.trackedDeviceIds);
  }

  private async emitHandshake(args: { token: string; homeyId: string }): Promise<HandshakeResult> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`handshakeClient timeout after ${HANDSHAKE_TIMEOUT_MS}ms`));
      }, HANDSHAKE_TIMEOUT_MS);
      this.rootSocket!.emit('handshakeClient', args, (err: unknown, result: HandshakeResult | undefined) => {
        clearTimeout(timer);
        if (err) {
          reject(err instanceof Error ? err : new Error(String((err as { message?: string }).message ?? err)));
          return;
        }
        if (!result || typeof result.namespace !== 'string') {
          reject(new Error('handshakeClient returned no namespace'));
          return;
        }
        resolve(result);
      });
    });
  }

  private closeNamespacedSocket(): void {
    if (!this.namespacedSocket) return;
    this.pendingDeviceSubscriptions.clear();
    this.subscribedDeviceIds.clear();
    this.namespacedSocket.removeAllListeners();
    this.namespacedSocket.disconnect();
    this.namespacedSocket = null;
  }

  private openNamespacedSocket(namespace: string): SocketIOSocket {
    const manager = (this.rootSocket as unknown as { io: SocketIOManager }).io;
    const sub = manager.socket(namespace);
    sub.open();
    return sub;
  }

  private async waitForNamespaceConnect(sub: SocketIOSocket, namespace: string): Promise<void> {
    if (sub.connected) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`namespace ${namespace} connect timeout after ${HANDSHAKE_TIMEOUT_MS}ms`));
      }, HANDSHAKE_TIMEOUT_MS);
      sub.once('connect', () => { clearTimeout(timer); resolve(); });
      sub.once('connect_error', (err: Error) => { clearTimeout(timer); reject(err); });
    });
  }

  private async emitSubscribeUri(sub: SocketIOSocket, uri: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`subscribe(${uri}) timeout after ${SUBSCRIBE_TIMEOUT_MS}ms`));
      }, SUBSCRIBE_TIMEOUT_MS);
      sub.emit('subscribe', uri, (err: unknown) => {
        clearTimeout(timer);
        if (err) {
          reject(err instanceof Error ? err : new Error(String((err as { message?: string }).message ?? err)));
          return;
        }
        resolve();
      });
    });
  }

  private attachDeviceUpdateListener(sub: SocketIOSocket): void {
    sub.on(DEVICES_URI, (eventName: string, data: unknown) => {
      // Liveness counts every frame, whatever it carries.
      this.health.lastLiveEventMs = Date.now();
      this.quietEmittedAt = null;
      if (eventName === DEVICE_CREATE_EVENT || eventName === DEVICE_DELETE_EVENT) {
        // The event invalidates inventory; the REST read validates its contents.
        this.callbacks.onInventoryInvalidated?.();
        this.scheduleInventoryRefresh();
        if (eventName === DEVICE_DELETE_EVENT) {
          this.health.liveEventCount += 1;
          return;
        }
      }
      // Cheapest discriminator first.
      if (eventName !== DEVICE_UPDATE_EVENT && eventName !== DEVICE_CREATE_EVENT) {
        this.health.ignoredLiveEventCount += 1;
        // `devices`-topic DEBUG, not info. The feed emits a `capability.create`/`capability.delete`
        // pair per refresh by design — 548 of each in a 12 h window — so this is
        // the routine case.
        // The two ignore reasons underneath stay at info: those are payloads that
        // claimed to be a device update and were not, which is a contract
        // violation at the seam rather than ordinary feed traffic.
        emitDeviceDebug({
          source: 'web_api_subscription',
          event: 'device_live_feed_event_ignored',
          eventName, ignoreReason: 'not_device_update',
          ignoredLiveEventCount: this.health.ignoredLiveEventCount,
        });
        return;
      }
      // No per-frame line: the feed carries every device on the Homey, and with the
      // `devices` topic on that is thousands of lines an hour. The managed device's
      // update is logged where it is processed (`device_update_processed`).
      if (!data || typeof data !== 'object') {
        this.health.ignoredLiveEventCount += 1;
        this.logger.structuredLog.info({
          component: 'devices', source: 'web_api_subscription',
          event: 'device_live_feed_event_ignored',
          eventName, ignoreReason: 'invalid_payload',
          ignoredLiveEventCount: this.health.ignoredLiveEventCount,
        });
        return;
      }
      const device = parseHomeyDevicePayload(data);
      if (device === null) {
        this.callbacks.onInventoryInvalidated?.();
        this.health.ignoredLiveEventCount += 1;
        this.logger.structuredLog.info({
          component: 'devices', source: 'web_api_subscription',
          event: 'device_live_feed_event_ignored',
          eventName, ignoreReason: 'missing_device_identity',
          ignoredLiveEventCount: this.health.ignoredLiveEventCount,
        });
        return;
      }
      this.health.liveEventCount += 1;
      this.callbacks.onDeviceUpdate(compactDeviceForTransport(device));
    });
  }

  private clearInventoryTimers(): void {
    if (this.inventoryRefreshTimer) clearTimeout(this.inventoryRefreshTimer);
    if (this.inventoryDeadline) clearTimeout(this.inventoryDeadline);
    this.inventoryRefreshTimer = null;
    this.inventoryDeadline = undefined;
  }

  private scheduleInventoryRefresh(): void {
    // A timer already elapsed behind an in-flight read. Its completion will drain the batch.
    if (this.stopped || (this.inventoryEvents > 0 && !this.inventoryRefreshTimer)) return;
    this.inventoryEvents += 1;
    // Keep individual changes and pairs responsive. Give larger batches more
    // time to settle, but never postpone a read indefinitely under a busy feed.
    const delay = this.inventoryEvents > 2 ? INVENTORY_DELAY_MS.burst : INVENTORY_DELAY_MS.normal;
    if (this.inventoryRefreshTimer) clearTimeout(this.inventoryRefreshTimer);
    this.inventoryRefreshTimer = setTimeout(() => { void this.refreshInventory(); }, delay);
    this.inventoryDeadline ??= setTimeout(() => { void this.refreshInventory(); }, INVENTORY_DELAY_MS.maxWait);
  }

  private async refreshInventory(): Promise<void> {
    this.clearInventoryTimers();
    if (this.stopped || this.inventoryRefreshRunning) return;
    this.inventoryEvents = 0;
    this.inventoryRefreshRunning = true;
    try {
      await traceRuntimeWork('device_inventory_refresh', () => this.callbacks.onDeviceInventoryChanged());
    } catch (error) {
      this.logger.structuredLog.error({
        component: 'devices', source: 'web_api_subscription',
        event: 'device_inventory_refresh_failed', err: normalizeError(error),
      });
    } finally {
      this.inventoryRefreshRunning = false;
      // An event received during the read needs another read, not a dropped notification.
      if (this.inventoryEvents > 0 && !this.inventoryRefreshTimer) void this.refreshInventory();
    }
  }

  private async syncDeviceSubscriptions(targetIds: ReadonlySet<string>): Promise<void> {
    for (const id of this.subscribedDeviceIds) {
      if (!targetIds.has(id)) this.unsubscribeFromDevice(id);
    }
    for (const id of this.pendingDeviceSubscriptions.keys()) {
      if (!targetIds.has(id)) this.unsubscribeFromDevice(id);
    }
    for (const id of targetIds) {
      await this.subscribeToDevice(id);
    }
  }

  private async subscribeToDevice(deviceId: string): Promise<void> {
    const socket = this.namespacedSocket;
    if (!socket?.connected || this.stopped || !this.trackedDeviceIds.has(deviceId)) return;
    if (this.subscribedDeviceIds.has(deviceId) || this.pendingDeviceSubscriptions.has(deviceId)) return;
    const attempt = Symbol(deviceId);
    this.pendingDeviceSubscriptions.set(deviceId, attempt);
    const uri = `${DEVICE_URI_PREFIX}${deviceId}`;
    try {
      await this.emitSubscribeUri(socket, uri);
      if (this.pendingDeviceSubscriptions.get(deviceId) !== attempt || !socket.connected) return;
      this.subscribedDeviceIds.add(deviceId);
      socket.on(uri, (eventName: string, data: unknown) => {
        if (eventName !== DEVICE_CAPABILITY_EVENT) return;
        if (!data || typeof data !== 'object') return;
        const payload = data as Record<string, unknown>;
        if (typeof payload.capabilityId !== 'string') return;
        const transactionId = typeof payload.transactionId === 'string' ? payload.transactionId : undefined;
        this.callbacks.onCapabilityUpdate?.(deviceId, payload.capabilityId, payload.value, transactionId);
      });
    } catch (error) {
      if (this.pendingDeviceSubscriptions.get(deviceId) !== attempt) return;
      this.logger.structuredLog.error({
        component: 'devices', source: 'web_api_subscription',
        event: 'device_live_feed_device_subscribe_failed',
        deviceId, err: normalizeError(error),
      });
    } finally {
      if (this.pendingDeviceSubscriptions.get(deviceId) === attempt) this.pendingDeviceSubscriptions.delete(deviceId);
    }
  }

  private unsubscribeFromDevice(deviceId: string): void {
    this.pendingDeviceSubscriptions.delete(deviceId);
    const uri = `${DEVICE_URI_PREFIX}${deviceId}`;
    this.namespacedSocket?.emit('unsubscribe', uri);
    this.namespacedSocket?.off(uri);
    this.subscribedDeviceIds.delete(deviceId);
  }

  private startQuietFeedMonitor(): void {
    this.quietCheckTimer = setInterval(() => {
      if (this.stopped) return;
      const now = Date.now();
      const lastEvent = this.health.lastLiveEventMs;
      const secondsSinceLastEvent = lastEvent ? Math.round((now - lastEvent) / 1000) : null;
      const isQuiet = lastEvent === null
        ? (this.health.lastSuccessfulSubscriptionMs !== null
          && now - this.health.lastSuccessfulSubscriptionMs > QUIET_FEED_THRESHOLD_MS)
        : now - lastEvent > QUIET_FEED_THRESHOLD_MS;
      // Once per quiet spell: the next live frame clears it.
      if (isQuiet && this.quietEmittedAt === null) {
        this.quietEmittedAt = now;
        this.logger.structuredLog.info({
          component: 'devices', source: 'web_api_subscription',
          event: 'device_live_feed_quiet',
          lastEventAt: lastEvent ? new Date(lastEvent).toISOString() : null,
          secondsSinceLastEvent, subscriptionState: this.health.subscriptionState,
          liveEventCount: this.health.liveEventCount,
        });
      }
    }, QUIET_CHECK_INTERVAL_MS);
  }
}

export function createDeviceLiveFeed(homey: Homey.App, logger: Logger, callbacks: FeedCallbacks): DeviceLiveFeed {
  return new DeviceLiveFeedImpl(homey, logger, callbacks);
}
