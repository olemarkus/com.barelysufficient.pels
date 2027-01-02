import { FakeInsightsDeviceBase } from '../helpers/pelsInsightsDeviceHarness';
import { createMockImagesManager } from './homeyImages';
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';
import { HomeyHttpStatusError } from '../../lib/utils/homeyHttpStatusError';
import { HOMES_CONFIG } from '../../lib/utils/settingsKeys';
import { publishCapability, publishDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { afterEachSpecFile } from '../utils/fileTeardown';

type MockCapabilityMutationBehavior = {
  updateActual?: boolean;
  updateApi?: boolean;
  emitCapabilityEvent?: boolean;
  emitDeviceUpdate?: boolean;
};

type MockApiWriteBehavior = MockCapabilityMutationBehavior & {
  accept?: boolean;
};

type MockCapabilityBehaviorConfig = {
  onApiWrite?: MockApiWriteBehavior;
  onExternalChange?: MockCapabilityMutationBehavior;
};

type MockCapabilityMetadata = {
  units?: string;
  min?: number;
  max?: number;
  step?: number;
  /** A signed setpoint's exclude band (Homey coerces a write strictly inside it to 0). */
  excludeMin?: number;
  excludeMax?: number;
  setable?: boolean;
  /** An enum capability's declared values, as the device API lists them. */
  values?: ReadonlyArray<{ id: string }>;
};

/** Homey echoes every write it accepts to the live feed, also one that changes nothing. */
const DEFAULT_API_WRITE_BEHAVIOR: Required<MockApiWriteBehavior> = {
  accept: true,
  updateActual: true,
  updateApi: true,
  emitCapabilityEvent: true,
  emitDeviceUpdate: false,
};

/** Homey pushes a changed value as a capability frame, never as a whole-device update. */
const DEFAULT_EXTERNAL_CHANGE_BEHAVIOR: Required<MockCapabilityMutationBehavior> = {
  updateActual: true,
  updateApi: true,
  emitCapabilityEvent: true,
  emitDeviceUpdate: false,
};

export class MockSettings extends EventEmitter {
  // As JSON text: Homey keeps its own copy, so neither a caller's later edit of
  // what it stored nor an edit of what it read back reaches the store.
  private store = new Map<string, string>();

  // Mirror the real SDK's `ManagerSettings.get()`: an unset key (never written,
  // or `unset`) answers `null`, NOT `undefined`. A bare `Map.get` here disagrees
  // with the device at exactly the branch boundary readers classify absence on,
  // which is how a reader gated only on `=== undefined` shipped green (the
  // v2.20.0 temperature-control policy regression). Do not "simplify" this back.
  get(key: string) {
    const stored = this.store.get(key);
    return stored === undefined ? null : JSON.parse(stored);
  }

  /** A value equal to the stored one writes nothing and emits no `set`; `undefined` unsets the key. */
  set(key: string, value: unknown) {
    if (value === undefined) {
      this.unset(key);
      return;
    }
    const next = JSON.stringify(value);
    if (this.store.get(key) === next) return;
    this.store.set(key, next);
    this.emit('set', key);
  }

  /** Emits `unset` only for a key that was set. */
  unset(key: string) {
    if (this.store.delete(key)) this.emit('unset', key);
  }

  // Mirror the real SDK's `ManagerSettings.getKeys()`. The live key list is
  // derived from the backing store, so `set`/`unset` keep it consistent.
  getKeys(): string[] {
    return Array.from(this.store.keys());
  }

  clear() {
    this.store.clear();
  }
}

const UNAVAILABLE_MESSAGE = 'This device is currently unavailable.';

const toIsoStamp = (stampMs: number | undefined): string | undefined => (
  stampMs === undefined ? undefined : new Date(stampMs).toISOString()
);

/** The JSON body Homey's Web API answers a failed request with. */
const homeyErrorBody = (message: string): string => JSON.stringify({ error: message, error_description: message });

const deviceNotFound = (deviceId: string): HomeyHttpStatusError => (
  new HomeyHttpStatusError(404, homeyErrorBody(`Not Found: Device with ID ${deviceId}`))
);

const READ_ONLY_CAPABILITY = /^(measure|meter|alarm)_|^(evcharger|ev)_charging_state$/;

/** Homey states `setable` on every capability; a reading is not setable unless the device says otherwise. */
const isSetableByDefault = (capabilityId: string): boolean => !READ_ONLY_CAPABILITY.test(capabilityId);

export class MockDevice {
  private capabilityValues = new Map<string, unknown>();
  private actualCapabilityValues = new Map<string, unknown>();
  private lastRequestedCapabilityValues = new Map<string, unknown>();
  private capabilityUpdatedAt = new Map<string, number>();
  private actualCapabilityUpdatedAt = new Map<string, number>();
  private settings: Record<string, unknown> = {};
  private behaviorByCapability = new Map<string, MockCapabilityBehaviorConfig>();
  private capabilityMetadata = new Map<string, MockCapabilityMetadata>();
  // Mirrors the real SDK's `device.available` (offline = false). Defaults online.
  private available = true;
  // Raw `device.zone` payload (either SDK shape: zone-id string, or
  // `{ id, name }` object). Undefined = omitted from the API payload.
  private zone: string | { id: string; name: string } | undefined;
  // Driver identity (`ownerUri` / `driverUri` / `driverId`) as the real device
  // API payload carries it; omitted entirely when unset.
  private driverIdentity: { ownerUri?: string; driverUri?: string; driverId?: string } = {};
  // Capabilities the device does not declare, even one the mock adds by default.
  private removedCapabilities = new Set<string>();

  constructor(
    private id: string,
    private name: string,
    private capabilities: string[],
    private deviceClass: string = 'heater',
  ) {
    if (capabilities.includes('target_temperature')) {
      // Homey dates every value it holds, a default included.
      const nowMs = Date.now();
      for (const [capabilityId, value] of [['target_temperature', 21], ['measure_temperature', 20]] as const) {
        this.capabilityValues.set(capabilityId, value);
        this.actualCapabilityValues.set(capabilityId, value);
        this.capabilityUpdatedAt.set(capabilityId, nowMs);
        this.actualCapabilityUpdatedAt.set(capabilityId, nowMs);
      }
    }
  }

  private getNormalizedCapabilities(): string[] {
    const normalized = new Set(this.capabilities);
    if (normalized.has('target_temperature')) {
      normalized.add('measure_power');
      normalized.add('measure_temperature');
    }
    if (normalized.has('onoff')) {
      normalized.add('measure_power');
    }
    for (const capabilityId of this.removedCapabilities) normalized.delete(capabilityId);
    return Array.from(normalized);
  }

  /**
   * Stop declaring `capabilityId`, including one the mock adds by default: a
   * thermostat or plug without a power meter declares no `measure_power`.
   * Call it before the app first reads the device: it publishes no
   * `device.update`, so a device PELS already read would not learn of it.
   */
  removeCapability(capabilityId: string): void {
    this.removedCapabilities.add(capabilityId);
  }

  /** Declare again a capability `removeCapability` took away: seen at the app's next read of the device. */
  restoreCapability(capabilityId: string): void {
    this.removedCapabilities.delete(capabilityId);
  }

  get idValue() {
    return this.id;
  }

  async ready(): Promise<void> {
    return;
  }

  getCapabilities(): string[] {
    return this.getNormalizedCapabilities();
  }

  getName(): string {
    return this.name;
  }

  getDeviceClass(): string {
    return this.deviceClass;
  }

  // Toggle the device's availability, mirroring the real SDK's `device.available`
  // (offline = false). The next snapshot fetch reflects it.
  // Homey pushes the change as a `device.update`.
  setAvailable(available: boolean): void {
    if (this.available === available) return;
    this.available = available;
    publishDeviceUpdate(this.toHomeyApiDevice());
  }

  async getCapabilityValue(capabilityId: string): Promise<unknown> {
    return this.capabilityValues.get(capabilityId);
  }

  /** A write through the Web API, which Homey refuses in these cases without asking the device. */
  async writeCapabilityFromApi(capabilityId: string, value: unknown, transactionId?: string): Promise<void> {
    if (!this.available) throw new HomeyHttpStatusError(500, homeyErrorBody(UNAVAILABLE_MESSAGE));
    if (!this.getCapabilities().includes(capabilityId)) {
      throw new HomeyHttpStatusError(404, homeyErrorBody(`Invalid Capability: ${capabilityId}`));
    }
    if (!this.isSetable(capabilityId)) {
      throw new HomeyHttpStatusError(400, homeyErrorBody('Capability Not Setable'));
    }
    const written = typeof value === 'number' ? this.fitToCapability(capabilityId, value) : value;
    await this.setCapabilityValue(capabilityId, written, transactionId);
  }

  /** Homey fits a written number to the capability before the device gets it: its step, its range and its exclude band. */
  private fitToCapability(capabilityId: string, value: number): number {
    const {
      min = -Infinity, max = Infinity, step = 0, excludeMin, excludeMax,
    } = this.capabilityMetadata.get(capabilityId) ?? {};
    const isSetpoint = capabilityId.split('.')[0] === 'target_power';
    const hasBand = isSetpoint && (excludeMin !== undefined || excludeMax !== undefined);
    const outsideBand = (watts: number): number => (
      hasBand && watts > (excludeMin ?? 0) && watts < (excludeMax ?? 0) ? 0 : watts
    );
    let fitted = outsideBand(value);
    if (step > 0) {
      // A power setpoint rounds toward 0 W, never past what was asked.
      if (isSetpoint) fitted = outsideBand(Math.trunc(fitted / step) * step);
      const decimals = String(step).split('.')[1]?.length ?? 0;
      fitted = Number((Math.round(fitted / step) * step).toFixed(decimals));
    }
    return Math.min(max, Math.max(min, fitted));
  }

  private isSetable(capabilityId: string): boolean {
    return this.capabilityMetadata.get(capabilityId)?.setable ?? isSetableByDefault(capabilityId);
  }

  /** `transactionId`: the writer's, which Homey's capability event for the write carries back. */
  async setCapabilityValue(capabilityId: string, value: unknown, transactionId?: string): Promise<void> {
    this.lastRequestedCapabilityValues.set(capabilityId, value);
    const behavior = this.resolveApiWriteBehavior(capabilityId);
    if (!behavior.accept) {
      // As the Homey REST client surfaces a capability listener's throw: an answered HTTP error.
      throw new HomeyHttpStatusError(
        500, homeyErrorBody(`Mock capability write rejected for ${this.name}:${capabilityId}`),
      );
    }
    this.applyCapabilityMutation(capabilityId, value, behavior, transactionId);
  }

  getSetCapabilityValue(capabilityId: string) {
    if (this.lastRequestedCapabilityValues.has(capabilityId)) {
      return this.lastRequestedCapabilityValues.get(capabilityId);
    }
    return this.capabilityValues.get(capabilityId);
  }

  async getSettings(): Promise<Record<string, unknown>> {
    return this.settings;
  }

  setSettings(settings: Record<string, unknown>): void {
    this.settings = settings;
  }

  /**
   * Homey's own power figure: the device's reading, or for a device without one
   * the draw its owner set for on and off. Homey answers `W: null` without either.
   */
  private readHomeyEnergyObj(): { W: unknown } {
    const declared = this.getCapabilities();
    if (declared.includes('measure_power')) return { W: this.capabilityValues.get('measure_power') ?? null };
    const { energy_value_on: whenOn, energy_value_off: whenOff } = this.settings;
    if (!declared.includes('onoff') || typeof whenOn !== 'number' || typeof whenOff !== 'number') return { W: null };
    return { W: this.capabilityValues.get('onoff') === true ? whenOn : whenOff };
  }

  getActualCapabilityValue(capabilityId: string): unknown {
    return this.actualCapabilityValues.get(capabilityId);
  }

  getCapabilityLastUpdated(capabilityId: string): string | undefined {
    return toIsoStamp(this.capabilityUpdatedAt.get(capabilityId));
  }

  getActualCapabilityLastUpdated(capabilityId: string): string | undefined {
    return toIsoStamp(this.actualCapabilityUpdatedAt.get(capabilityId));
  }

  setApiCapabilityValue(
    capabilityId: string,
    value: unknown,
    behavior: MockCapabilityMutationBehavior = {},
  ): void {
    this.applyCapabilityMutation(capabilityId, value, {
      updateActual: false,
      updateApi: true,
      emitCapabilityEvent: false,
      emitDeviceUpdate: false,
      ...behavior,
    });
  }

  setActualCapabilityValue(
    capabilityId: string,
    value: unknown,
    behavior: MockCapabilityMutationBehavior = {},
  ): void {
    const resolvedBehavior = this.resolveExternalChangeBehavior(capabilityId, behavior);
    // Homey drops a report of the value it already holds: no event, and no new date.
    const isHeld = this.capabilityUpdatedAt.has(capabilityId)
      && this.capabilityValues.get(capabilityId) === value
      && this.actualCapabilityValues.get(capabilityId) === value;
    if (isHeld && resolvedBehavior.updateApi) return;
    this.applyCapabilityMutation(capabilityId, value, resolvedBehavior);
  }

  syncActualToApi(capabilityId?: string, behavior: MockCapabilityMutationBehavior = {}): void {
    const capabilityIds = capabilityId ? [capabilityId] : Array.from(this.actualCapabilityValues.keys());
    for (const nextCapabilityId of capabilityIds) {
      if (!this.actualCapabilityValues.has(nextCapabilityId)) continue;
      this.applyCapabilityMutation(nextCapabilityId, this.actualCapabilityValues.get(nextCapabilityId), {
        updateActual: false,
        updateApi: true,
        emitCapabilityEvent: false,
        emitDeviceUpdate: false,
        ...behavior,
      });
    }
  }

  tapTile(behavior: MockCapabilityMutationBehavior = {}): void {
    const nextValue = this.actualCapabilityValues.get('onoff') !== true;
    this.setActualCapabilityValue('onoff', nextValue, behavior);
  }

  configureCapabilityBehavior(capabilityId: string, config: MockCapabilityBehaviorConfig): void {
    this.behaviorByCapability.set(capabilityId, config);
  }

  setCapabilityMetadata(capabilityId: string, metadata: MockCapabilityMetadata): void {
    this.capabilityMetadata.set(capabilityId, { ...metadata });
  }

  clearCapabilityBehavior(capabilityId: string): void {
    this.behaviorByCapability.delete(capabilityId);
  }

  /**
   * Configure the driver identity the device API payload carries. Real Homey
   * devices expose these; PELS reads them to recognise vendor wiring (e.g. the
   * Høiax native stepped-load overlay in `nativeSteppedLoadWiring.ts`), so a
   * mock without them cannot exercise those paths.
   */
  setDriverIdentity(identity: { ownerUri?: string; driverUri?: string; driverId?: string }): void {
    // Drop explicitly-undefined keys rather than storing them: spreading those
    // into the payload would leave `ownerUri: undefined` present, which is not
    // what a real device API answers for an absent field and makes mock payloads
    // noisier to diff.
    this.driverIdentity = Object.fromEntries(
      Object.entries(identity).filter(([, value]) => value !== undefined),
    );
  }

  /** Configure the raw `zone` value the device API payload carries (either SDK shape). */
  setZone(zone: string | { id: string; name: string } | undefined): void {
    this.zone = zone;
  }

  toHomeyApiDevice(): Record<string, unknown> {
    const caps = this.getCapabilities();
    const capabilitiesObj: Record<string, unknown> = {};
    for (const cap of caps) {
      const metadata = this.capabilityMetadata.get(cap);
      // A capability the device never reported is `null`, undated.
      const entry: Record<string, unknown> = {
        id: cap,
        value: this.capabilityValues.get(cap) ?? null,
        lastUpdated: this.capabilityUpdatedAt.get(cap) ?? null,
        setable: this.isSetable(cap),
      };
      if (metadata?.units) entry.units = metadata.units;
      if (typeof metadata?.min === 'number') entry.min = metadata.min;
      if (typeof metadata?.max === 'number') entry.max = metadata.max;
      if (typeof metadata?.step === 'number') entry.step = metadata.step;
      if (typeof metadata?.excludeMin === 'number') entry.excludeMin = metadata.excludeMin;
      if (typeof metadata?.excludeMax === 'number') entry.excludeMax = metadata.excludeMax;
      if (metadata?.values) entry.values = metadata.values.map((value) => ({ ...value }));
      capabilitiesObj[cap] = entry;
    }
    return {
      ...HOMEY_DEVICE_FIELDS,
      id: this.idValue,
      data: { id: this.idValue },
      name: this.getName(),
      class: this.getDeviceClass(),
      capabilities: caps,
      capabilitiesObj,
      settings: this.settings,
      energyObj: this.readHomeyEnergyObj(),
      available: this.available,
      unavailableMessage: this.available ? null : UNAVAILABLE_MESSAGE,
      ready: true,
      ...(this.zone !== undefined ? { zone: this.zone } : {}),
      ...this.driverIdentity,
    };
  }

  private resolveApiWriteBehavior(capabilityId: string): Required<MockApiWriteBehavior> {
    return {
      ...DEFAULT_API_WRITE_BEHAVIOR,
      ...(this.behaviorByCapability.get(capabilityId)?.onApiWrite ?? {}),
    };
  }

  private resolveExternalChangeBehavior(
    capabilityId: string,
    overrides: MockCapabilityMutationBehavior,
  ): Required<MockCapabilityMutationBehavior> {
    return {
      ...DEFAULT_EXTERNAL_CHANGE_BEHAVIOR,
      ...(this.behaviorByCapability.get(capabilityId)?.onExternalChange ?? {}),
      ...overrides,
    };
  }

  private applyCapabilityMutation(
    capabilityId: string,
    value: unknown,
    behavior: MockCapabilityMutationBehavior,
    transactionId?: string,
  ): void {
    const nowMs = Date.now();
    if (behavior.updateActual !== false) {
      this.actualCapabilityValues.set(capabilityId, value);
      this.actualCapabilityUpdatedAt.set(capabilityId, nowMs);
    }
    if (behavior.updateApi !== false) {
      this.capabilityValues.set(capabilityId, value);
      this.capabilityUpdatedAt.set(capabilityId, nowMs);
    }
    // Homey pushes both frames over its Web API socket; they reach PELS only
    // through a connected live feed (`test/helpers/liveFeedSocketHarness.ts`).
    if (behavior.emitCapabilityEvent) {
      publishCapability(this.id, capabilityId, value, transactionId);
    }
    if (behavior.emitDeviceUpdate) {
      publishDeviceUpdate(this.toHomeyApiDevice());
    }
  }
}

export class MockDriver {
  constructor(
    public id: string,
    private devices: MockDevice[],
  ) { }

  async ready(): Promise<void> {
    return;
  }

  getDevices(): MockDevice[] {
    return this.devices;
  }
}

let autoEnableMockDevices = false;
const mockHomeyEmitter = new EventEmitter();

export const setAutoEnableMockDevices = (enabled: boolean): void => {
  autoEnableMockDevices = enabled;
};

const buildControllableDevices = (drivers: Record<string, MockDriver>): Record<string, boolean> => {
  const controllable: Record<string, boolean> = {};
  for (const driver of Object.values(drivers)) {
    for (const device of driver.getDevices()) {
      controllable[device.idValue] = true;
    }
  }
  return controllable;
};

// Helper to find a device instance by ID across all mock drivers
const findMockDeviceById = (deviceId: string): MockDevice | null => {
  const drivers = mockHomeyInstance.drivers.getDrivers();
  for (const driver of Object.values(drivers)) {
    for (const device of driver.getDevices()) {
      if (device.idValue === deviceId) {
        return device;
      }
    }
  }
  return null;
};


/**
 * A meter the home or one of its areas selects is a device Homey has. Most specs
 * select one without creating it, and a 404 would tell PELS the meter was removed.
 * To remove it, have the spec answer its device read with a 404.
 */
const isSelectedMeter = (deviceId: string): boolean => {
  const { settings } = mockHomeyInstance;
  if (settings.get('homey_energy_meter_device_id') === deviceId) return true;
  const homes = settings.get(HOMES_CONFIG) as { subHomes?: Array<{ meterDeviceId: string | null }> } | null;
  return homes?.subHomes?.some(({ meterDeviceId }) => meterDeviceId === deviceId) ?? false;
};

const plainMeter = (deviceId: string): MockDevice => new MockDevice(deviceId, 'Meter', ['measure_power'], 'sensor');

/** A Flow token as `flow.createToken` registers it, plus the call record specs assert against. */
// Homey's two production trigger ports disagree about the token type — `object` in
// `lib/device/transport/transportTypes.ts`, `Record<string, unknown>` in
// `lib/ports/homeyRuntime.ts`. The mock's `trigger` accepts the looser one so both wire up,
// and records the stricter view, which is what the specs assert against. One reconciliation
// here beats one cast in every spec that reads a recorded token.
const asTriggerRecord = (value?: object): Record<string, unknown> | undefined => (
  value as Record<string, unknown> | undefined
);

type ManifestFlowCard = {
  id: string;
  args?: ReadonlyArray<{ name: string }>;
  tokens?: ReadonlyArray<{ name: string; type?: string }>;
};
type ManifestFlow = Record<'triggers' | 'conditions' | 'actions', ManifestFlowCard[]>;

const manifestFlow = (
  JSON.parse(readFileSync(resolve(__dirname, '../../app.json'), 'utf8')) as { flow: ManifestFlow }
).flow;

/** The app's declared card; the SDK throws for an id the manifest does not declare. */
const findManifestCard = (kind: keyof ManifestFlow, cardId: string): ManifestFlowCard => {
  const card = manifestFlow[kind].find(({ id }) => id === cardId);
  if (!card) throw new Error(`Invalid Flow Card ID: ${cardId}`);
  return card;
};

const assertCardArgument = (card: ManifestFlowCard, arg: string): void => {
  if (!card.args?.some(({ name }) => name === arg)) throw new Error(`Could not get argument by name: ${arg}`);
};

/** The SDK rejects a trigger that leaves out a declared token or gives it another type. */
const assertTriggerTokens = (card: ManifestFlowCard, tokens: Record<string, unknown>): void => {
  for (const { name, type = 'string' } of card.tokens ?? []) {
    const expected = type === 'image' ? 'object' : type;
    if (typeof tokens[name] !== expected) {
      throw new Error(`Could not trigger Flow card with id "${card.id}": Invalid value for token ${name}. `
        + `Expected ${expected} but got ${typeof tokens[name]}`);
    }
  }
};

export type MockFlowToken = {
  value: unknown;
  type?: string;
  title?: string;
  setValueCount: number;
  setValueCalls: unknown[];
};

export const mockHomeyInstance = {
  on(event: string, listener: (...args: unknown[]) => void) {
    mockHomeyEmitter.on(event, listener);
    return mockHomeyInstance;
  },
  off(event: string, listener: (...args: unknown[]) => void) {
    mockHomeyEmitter.off(event, listener);
    return mockHomeyInstance;
  },
  removeListener(event: string, listener: (...args: unknown[]) => void) {
    mockHomeyEmitter.removeListener(event, listener);
    return mockHomeyInstance;
  },
  emit(event: string, ...args: unknown[]) {
    return mockHomeyEmitter.emit(event, ...args);
  },
  removeAllListeners(event?: string) {
    mockHomeyEmitter.removeAllListeners(event);
    return mockHomeyInstance;
  },
  settings: new MockSettings(),
  notifications: {
    _notifications: [] as Array<{ excerpt: string }>,
    async createNotification(options: { excerpt: string }): Promise<void> {
      mockHomeyInstance.notifications._notifications.push({ ...options });
    },
  },
  // The one `any` left in this file, and deliberately so. Typing this slot makes
  // `getLatestPlanSnapshotForTests` return a real `DevicePlan | null`, which surfaces 154 errors
  // across 7 specs: ~89 unguarded `plan.devices` reads, ~45 possibly-undefined array indexes,
  // and 20 reads of `plannedTarget` that need the temperature discriminant first (it is
  // `?: never` on the other arms of `DevicePlanDevice`). Those 20 are real — the assertions have
  // been reading through `any` — but fixing them is plan-domain work, not a typing chore, so it
  // gets its own change. `reportUnusedDisableDirectives` retires this line the day that lands.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
  app: null as any,
  platform: 'local',
  platformVersion: 2,
  version: '1.0.0',
  // Minimal app.json manifest — the weather MET fetcher reads id/version/contact
  // off it to build the mandatory User-Agent.
  manifest: {
    id: 'com.barelysufficient.pels',
    version: '1.0.0',
    homepage: 'https://pels.barelysufficient.org/',
  },
  clock: {
    getTimezone: () => 'Europe/Oslo',
  },
  // Raw location served by the owner-authenticated Homey Web API route.
  // Defaults to Oslo-ish coordinates; mutate via setMockGeolocation.
  location: {
    _latitude: 59.91,
    _longitude: 10.75,
  },
  images: createMockImagesManager(),
  cloud: {
    getHomeyId: async () => 'mock-homey-id',
  },
  zones: {
    // Raw payload served for `manager/zones/zone`. Configurable via
    // `setMockZones`; `null` makes the route throw (drives the transport's
    // failed-fetch / cached-tree-retained path).
    _zones: {} as Record<string, unknown> | null,
  },
  api: {
    getOwnerApiToken: async () => 'mock-token',
    getLocalUrl: async () => 'http://localhost',
    // Homey Energy day-ahead prices served on
    // `manager/energy/price/electricity/dynamic?date=`, per requested date. The
    // apps SDK has no `homey.api.energy`; this is the Web API route PELS reads.
    // A date Homey has no prices for is answered the way the real route answers
    // it: HTTP 500 `NotFoundError`, not an
    // empty day. A spec that needs prices serves them.
    _dynamicElectricityPrices: (async () => {
      throw new HomeyHttpStatusError(500, '{"error":"NotFoundError","error_description":"NotFoundError"}');
    }) as (opts: { date: string }) => Promise<unknown>,
    // Homey Energy solar forecast route (fw 13.4.0+): `null` = route missing
    // (pre-13.4.0 firmware — api.get keeps throwing its default not-implemented
    // error, faithful to the real HTML "Cannot GET" rejection); a populated map
    // serves per-local-date bodies, and a date with no entry throws an
    // `HTTP 404`-shaped error (no forecast basis for that day).
    _solarForecastByDate: null as Record<string, unknown> | null,
    // Body of `manager/energy/price/electricity/dynamic/user-costs`: `null` is
    // a real Homey with no user costs configured.
    _priceUserCosts: null as unknown,
    _userFlows: null as { regular: Record<string, unknown>; advanced: Record<string, unknown> } | null,
    // App-to-app API (`homey.api.getApiApp`). `null` is a Homey where the call
    // is not allowed — a Cloud Homey, or a missing `homey:app:<id>` permission
    // — and the real SDK reports that by THROWING synchronously, which is the
    // one behaviour every caller of this surface has to survive. A spec that
    // needs a peer app registers one with `setMockApiApp`.
    _apiApps: new Map<string, {
      installed: boolean;
      get: (uri: string) => Promise<unknown>;
    } | null>(),
    getApiApp: (appId: string) => {
      const registered = mockHomeyInstance.api._apiApps.get(appId);
      if (!registered) throw new Error(`No permission to use ${appId}`);
      return {
        getInstalled: async () => registered.installed,
        get: (uri: string) => registered.get(uri),
      };
    },
    _realtimeEvents: [] as Array<{ event: string; data: unknown }>,
    realtime: async (event: string, data: unknown) => {
      // Track realtime events for testing
      mockHomeyInstance.api._realtimeEvents.push({ event, data });
    },
    clearRealtimeEvents: () => {
      mockHomeyInstance.api._realtimeEvents = [];
    },
    get: async (path: string) => {
      // Return devices from mock drivers when API is called
      if (path === 'manager/devices/device' || path === 'manager/devices' || path === 'devices') {
        const drivers = mockHomeyInstance.drivers.getDrivers();
        const devices: Record<string, unknown> = {};
        for (const driver of Object.values(drivers)) {
          for (const device of driver.getDevices()) {
            devices[device.idValue] = device.toHomeyApiDevice();
          }
        }
        return devices;
      }
      // Targeted by-id fetch (`getRawDevice`): `manager/devices/device/<id>`.
      // The real transport reads a single device on a targeted refresh; the mock
      // serves it from the same driver-backed devices so per-id rejection (a 404
      // for one flaky/removed device) is expressible at this SDK seam.
      const byIdMatch = path.match(/^manager\/devices\/device\/([^/]+)$/);
      if (byIdMatch) {
        const device = findMockDeviceById(byIdMatch[1]);
        if (device) return device.toHomeyApiDevice();
        if (isSelectedMeter(byIdMatch[1])) return plainMeter(byIdMatch[1]).toHomeyApiDevice();
        throw deviceNotFound(byIdMatch[1]);
      }
      const flows = mockHomeyInstance.api._userFlows;
      if (flows && path === 'manager/flow/flow/') return flows.regular;
      if (flows && path === 'manager/flow/advancedflow/') return flows.advanced;
      if (path === 'manager/energy/live') {
        return { items: [] };
      }
      const solarForecastMatch = path.match(/^manager\/energy\/forecast\/solar\?date=([0-9-]+)$/);
      if (solarForecastMatch) {
        const byDate = mockHomeyInstance.api._solarForecastByDate;
        if (byDate === null) {
          // Route missing (pre-13.4.0 firmware): the real web server answers the
          // unknown route with HTTP 404 + an HTML "Cannot GET" body, which the
          // transport rejects as a typed HomeyHttpStatusError.
          throw new HomeyHttpStatusError(404, '<!DOCTYPE html>... Cannot GET /api/manager/energy/forecast/solar');
        }
        const body = byDate[solarForecastMatch[1]];
        if (body === undefined) {
          throw new HomeyHttpStatusError(404, '{"error":"not_found","error_description":"No solar forecast"}');
        }
        return body;
      }
      // The owner's price formula. A real Homey answers the option route with
      // `null` when no user costs are configured, which is the default here:
      // raw prices are then the prices. A spec that needs a formula sets
      // `_priceUserCosts` to the option body Homey would return.
      if (path === 'manager/energy/price/electricity/dynamic/user-costs') {
        return mockHomeyInstance.api._priceUserCosts;
      }
      // The import tariff type: dynamic, so the formula above prices the home.
      if (path === 'manager/energy/price/electricity/type') {
        return 'dynamic';
      }
      const dynamicPricesMatch = path.match(/^manager\/energy\/price\/electricity\/dynamic\?date=([0-9-]+)$/);
      if (dynamicPricesMatch) {
        return mockHomeyInstance.api._dynamicElectricityPrices({ date: dynamicPricesMatch[1] });
      }
      if (path === 'manager/geolocation/option/location') {
        return {
          value: {
            latitude: mockHomeyInstance.location._latitude,
            longitude: mockHomeyInstance.location._longitude,
            accuracy: 10,
          },
        };
      }
      if (path === 'manager/zones/zone') {
        const zones = mockHomeyInstance.zones._zones;
        if (zones === null) {
          throw new Error('Mock API GET zones unavailable');
        }
        return zones;
      }
      throw new Error(`Mock API GET not implemented for: ${path}`);
    },
    put: async (path: string, body?: unknown) => {
      // Handle capability value setting: manager/devices/device/{id}/capability/{capId}
      const capMatch = path.match(/^manager\/devices\/device\/(.+?)\/capability\/(.+)$/);
      if (capMatch) {
        const [, deviceId, capabilityId] = capMatch;
        const device = findMockDeviceById(deviceId);
        if (!device) throw deviceNotFound(deviceId);
        // The SDK's `api.put` body is arbitrary; this mock serves only the capability
        // write, so the shape is asserted here, where it is actually interpreted.
        const write = body as { value?: unknown; transactionId?: string } | undefined;
        await device.writeCapabilityFromApi(capabilityId, write?.value, write?.transactionId);
        return;
      }
      throw new Error(`Mock API PUT not implemented for: ${path}`);
    },
    post: async (path: string, _body?: unknown) => {
      const flowMatch = path.match(/^manager\/flow\/flowcardaction\/(.+?)\/(.+?)\/run$/);
      if (flowMatch) {
        // A card that fails is still HTTP 200, with the failure in `error`.
        return { returnTokens: null, usedTokens: {}, error: null, elapsedTime: 1 };
      }
      throw new Error(`Mock API POST not implemented for: ${path}`);
    },
  },
  dashboards: {
    _settingAutocompleteListeners: {} as Record<string, Record<string, (query: string) => unknown>>,
    getWidget: (widgetId: string) => ({
      registerSettingAutocompleteListener: (name: string, listener: (query: string) => unknown) => {
        const listeners = mockHomeyInstance.dashboards._settingAutocompleteListeners;
        listeners[widgetId] = { ...listeners[widgetId], [name]: listener };
      },
    }),
  },
  flow: {
    _tokens: {} as Record<string, MockFlowToken>,
    _actionCardListeners: {} as Record<string, (args: unknown) => Promise<unknown>>,
    _conditionCardListeners: {} as Record<string, (args: unknown) => Promise<unknown>>,
    _triggerCardRunListeners: {} as Record<string, (args: unknown, state: unknown) => Promise<unknown>>,
    // Tokens/state mirror the production `FlowTriggerCard` port in lib/ports/homeyRuntime.ts,
    // so a spec reading a token off a recorded trigger sees the same shape the runtime passes.
    _triggerCardTriggers: {} as Record<string, Array<{
      tokens?: Record<string, unknown>;
      state?: Record<string, unknown>;
    }>>,
    _actionCardAutocompleteListeners: {} as Record<string, Record<string, (query: string) => Promise<unknown>>>,
    _conditionCardAutocompleteListeners: {} as Record<string, Record<string, (query: string) => Promise<unknown>>>,
    _triggerCardAutocompleteListeners: {} as Record<string, Record<string, (query: string) => Promise<unknown>>>,
    createToken: async (id: string, opts: { value: unknown; type?: string; title?: string }) => {
      const entry: MockFlowToken = {
        value: opts.value,
        type: opts.type,
        title: opts.title,
        setValueCount: 0,
        setValueCalls: [],
      };
      mockHomeyInstance.flow._tokens[id] = entry;
      return {
        setValue: async (nextValue: unknown) => {
          if (opts.type !== undefined && opts.type !== 'image' && typeof nextValue !== opts.type) {
            throw new Error(`Invalid Type. Got: ${typeof nextValue}. Expected: ${opts.type}`);
          }
          entry.value = nextValue;
          entry.setValueCount += 1;
          entry.setValueCalls.push(nextValue);
        },
      };
    },
    getActionCard: (cardId: string) => {
      const card = findManifestCard('actions', cardId);
      return {
        registerRunListener: (listener: (args: unknown) => Promise<unknown>) => {
          mockHomeyInstance.flow._actionCardListeners[cardId] = listener;
        },
        registerArgumentAutocompleteListener: (arg: string, listener: (query: string) => Promise<unknown>) => {
          assertCardArgument(card, arg);
          if (!mockHomeyInstance.flow._actionCardAutocompleteListeners[cardId]) {
            mockHomeyInstance.flow._actionCardAutocompleteListeners[cardId] = {};
          }
          mockHomeyInstance.flow._actionCardAutocompleteListeners[cardId][arg] = listener;
        },
      };
    },
    getConditionCard: (cardId: string) => {
      const card = findManifestCard('conditions', cardId);
      return {
        registerRunListener: (listener: (args: unknown) => Promise<unknown>) => {
          mockHomeyInstance.flow._conditionCardListeners[cardId] = listener;
        },
        registerArgumentAutocompleteListener: (arg: string, listener: (query: string) => Promise<unknown>) => {
          assertCardArgument(card, arg);
          if (!mockHomeyInstance.flow._conditionCardAutocompleteListeners[cardId]) {
            mockHomeyInstance.flow._conditionCardAutocompleteListeners[cardId] = {};
          }
          mockHomeyInstance.flow._conditionCardAutocompleteListeners[cardId][arg] = listener;
        },
      };
    },
    getTriggerCard: (cardId: string) => {
      const card = findManifestCard('triggers', cardId);
      return {
        registerRunListener: (listener: (args: unknown, state: unknown) => Promise<unknown>) => {
          mockHomeyInstance.flow._triggerCardRunListeners[cardId] = listener;
        },
        registerArgumentAutocompleteListener: (arg: string, listener: (query: string) => Promise<unknown>) => {
          assertCardArgument(card, arg);
          if (!mockHomeyInstance.flow._triggerCardAutocompleteListeners[cardId]) {
            mockHomeyInstance.flow._triggerCardAutocompleteListeners[cardId] = {};
          }
          mockHomeyInstance.flow._triggerCardAutocompleteListeners[cardId][arg] = listener;
        },
        trigger: async (tokens?: object, state?: object): Promise<void> => {
          assertTriggerTokens(card, asTriggerRecord(tokens) ?? {});
          if (!mockHomeyInstance.flow._triggerCardTriggers[cardId]) {
            mockHomeyInstance.flow._triggerCardTriggers[cardId] = [];
          }
          mockHomeyInstance.flow._triggerCardTriggers[cardId].push({
            tokens: asTriggerRecord(tokens) ?? {},
            state: asTriggerRecord(state) ?? {},
          });
        },
      };
    },
  },
  drivers: {
    getDrivers: (): Record<string, MockDriver> => ({}),
  },
};

/**
 * Configure (or clear) the location returned by the mock Homey Web API. Pass
 * `null`/`undefined` for either coordinate to clear it (normalized to NaN).
 */
export const setMockGeolocation = (
  latitude: number | null | undefined,
  longitude: number | null | undefined,
): void => {
  mockHomeyInstance.location._latitude = latitude ?? Number.NaN;
  mockHomeyInstance.location._longitude = longitude ?? Number.NaN;
};

/**
 * Configure the raw payload the mock `manager/zones/zone` route serves. Pass a
 * zone map (record keyed by zone id, values as raw zone-ish entries) to drive
 * the transport's zone-tree fetch; pass `null` to make the route throw
 * (failed-fetch path). Defaults to `{}` — an empty record, which the transport
 * treats as a failed fetch (a zone-less Homey cannot exist), so unrelated
 * refreshes never commit a tree.
 */
export const setMockZones = (zones: Record<string, unknown> | null): void => {
  mockHomeyInstance.zones._zones = zones;
};

/**
 * Register a peer app on the app-to-app API, so `homey.api.getApiApp(appId)`
 * hands back a handle instead of throwing. Leave an app unregistered to drive
 * the no-permission / Cloud-Homey path, and register one with
 * `installed: false` to drive "the app is not running".
 */
export const setMockApiApp = (
  appId: string,
  app: { installed: boolean; get: (uri: string) => Promise<unknown> } | null,
): void => {
  if (app === null) {
    mockHomeyInstance.api._apiApps.delete(appId);
    return;
  }
  mockHomeyInstance.api._apiApps.set(appId, app);
};

/**
 * Reset the per-test state of the shared mock Homey: settings values and
 * listeners, every Flow card registry, and the recorded realtime events.
 * Drivers, zones, location, API routes and the clock stay as the spec set them.
 */
export const resetMockHomey = (): void => {
  mockHomeyInstance.settings.removeAllListeners();
  mockHomeyInstance.settings.clear();
  mockHomeyInstance.notifications._notifications = [];
  const { flow } = mockHomeyInstance;
  flow._actionCardListeners = {};
  flow._conditionCardListeners = {};
  flow._triggerCardRunListeners = {};
  flow._triggerCardTriggers = {};
  flow._actionCardAutocompleteListeners = {};
  flow._conditionCardAutocompleteListeners = {};
  flow._triggerCardAutocompleteListeners = {};
  mockHomeyInstance.api._userFlows = null;
  mockHomeyInstance.api.clearRealtimeEvents();
};

export const setMockUserFlows = (regular: Record<string, unknown>, advanced: Record<string, unknown> = {}): void => {
  mockHomeyInstance.api._userFlows = { regular, advanced };
};

export const setMockDrivers = (drivers: Record<string, MockDriver>) => {
  mockHomeyInstance.drivers.getDrivers = () => drivers;
  if (!autoEnableMockDevices) return;
  const existingControllable = mockHomeyInstance.settings.get('controllable_devices');
  const existingManaged = mockHomeyInstance.settings.get('managed_devices');
  if ((existingControllable && typeof existingControllable === 'object')
    || (existingManaged && typeof existingManaged === 'object')) {
    return;
  }
  const controllable = buildControllableDevices(drivers);
  if (Object.keys(controllable).length > 0) {
    mockHomeyInstance.settings.set('controllable_devices', controllable);
    const managed = { ...controllable };
    mockHomeyInstance.settings.set('managed_devices', managed);
  }
};

export const getLatestPlanSnapshotForTests = () => (
  mockHomeyInstance.app?.planService?.getLatestPlanSnapshot?.() ?? null
);

class MockApp {
  homey = mockHomeyInstance;

  constructor() {
    mockHomeyInstance.app = this;
  }

  log(...args: unknown[]) {
    /* istanbul ignore next */
    console.log(...args);
  }

  error(...args: unknown[]) {
    /* istanbul ignore next */
    console.error(...args);
  }
}

/** A body crosses the wire as JSON: nothing is shared with the sender, and NaN arrives as null. */
const overTheWire = (body: unknown): unknown => (body === undefined ? undefined : JSON.parse(JSON.stringify(body)));

// Set the REST client so production code uses the mock API methods
// instead of trying real HTTP requests during tests.
const connectMockRestClient = (): void => setRestClient({
  get: async (path: string) => overTheWire(await mockHomeyInstance.api.get(path)),
  put: async (path: string, body: unknown) => overTheWire(await mockHomeyInstance.api.put(path, overTheWire(body))),
});
connectMockRestClient();

const isPlainObject = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
);

/** Copies the containers of the fake; functions and class instances are kept as they are. */
const copyContainers = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(copyContainers);
  if (value instanceof Map) return new Map(value);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copyContainers(entry)]));
};

const homeyAsLoaded = copyContainers(mockHomeyInstance) as typeof mockHomeyInstance;

// Everything a spec can change on the fake Homey, including drivers, API routes
// and members it assigned over, goes back to how the fake loaded.
afterEachSpecFile(() => {
  resetMockHomey();
  Object.assign(mockHomeyInstance, copyContainers(homeyAsLoaded));
  mockHomeyEmitter.removeAllListeners();
  autoEnableMockDevices = false;
  connectMockRestClient();
});

const homeyModule = {
  App: MockApp,
  Device: FakeInsightsDeviceBase,
  Driver: MockDriver,
  __mock: {
    mockHomeyInstance,
    MockDevice,
    MockDriver,
    setMockDrivers,
    setAutoEnableMockDevices,
  },
};

export default homeyModule;
