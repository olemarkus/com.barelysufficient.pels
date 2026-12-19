/** Shared Homey.Device base for the Insights driver. The SDK alias exposes
 * it as Device and isolated driver specs can install just this base. */
import { createMockImagesManager, type MockImagesManager } from '../mocks/homeyImages';

export type CapabilityListener = (value: unknown) => Promise<void> | void;

export class FakeInsightsSettings {
  private store = new Map<string, unknown>();

  private listeners = new Map<string, Set<(key: string) => void>>();

  // When set, `set` throws to simulate a rejected settings write.
  public failOnSet = false;

  // A value whose write rejects *asynchronously* (returns a rejected promise
  // without storing) to model an in-flight write that fails after a later tap
  // has already started.
  public asyncFailValue: string | null = null;

  getKeys(): string[] {
    return [...this.store.keys()];
  }

  get(key: string): unknown {
    return this.store.get(key);
  }

  set(key: string, value: unknown): void | Promise<void> {
    if (this.asyncFailValue !== null && value === this.asyncFailValue) {
      return Promise.reject(new Error('settings write rejected (async)'));
    }
    if (this.failOnSet) {
      throw new Error('settings write rejected');
    }
    this.store.set(key, value);
    for (const listener of this.listeners.get('set') ?? []) listener(key);
    return undefined;
  }

  on(event: string, listener: (key: string) => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }

  off(event: string, listener: (key: string) => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

export class FakeInsightsDeviceBase {
  // Every Homey has an images manager, so every fake device gets one. It starts
  // with an empty registry — the steady state on an install whose retired plan
  // images are already gone. A spec seeds `images.registeredImageIds` to model
  // one that still holds them.
  public homey: {
    settings: FakeInsightsSettings;
    images: MockImagesManager;
    /** The running PELS app as the SDK hands it in: untyped, absent until set. */
    app?: unknown;
  } = {
    settings: new FakeInsightsSettings(),
    images: createMockImagesManager(),
  };

  public capabilityValues = new Map<string, unknown>();

  public capabilityListeners = new Map<string, CapabilityListener>();

  // The driver must log structurally (`getLogger`), never through the SDK's
  // prose logger. Nothing should ever land here; a spec asserting the array is
  // empty is pinning that, not checking for an error.
  public errorCalls: unknown[][] = [];

  public setCapabilityOptionsCalls: unknown[][] = [];

  public missingCapabilities = new Set<string>();

  public installed?: Set<string>;

  public store = new Map<string, unknown>();

  getStoreValue(key: string): unknown {
    return this.store.get(key);
  }

  async setStoreValue(key: string, value: unknown): Promise<void> {
    this.store.set(key, value);
  }

  async unsetStoreValue(key: string): Promise<void> {
    this.store.delete(key);
  }

  getCapabilities(): string[] {
    return [...this.installed ?? []];
  }

  public warning: string | null = null;

  async setWarning(message: string): Promise<void> {
    this.warning = message;
  }

  async unsetWarning(): Promise<void> {
    this.warning = null;
  }

  hasCapability(id: string): boolean {
    return this.installed?.has(id) ?? !this.missingCapabilities.has(id);
  }

  async addCapability(id: string): Promise<void> {
    this.installed?.add(id);
  }

  async removeCapability(id: string): Promise<void> {
    this.installed?.delete(id);
  }

  getCapabilityValue(capabilityId: string): unknown {
    return this.capabilityValues.get(capabilityId);
  }

  async setCapabilityValue(capabilityId: string, value: unknown): Promise<void> {
    this.capabilityValues.set(capabilityId, value);
  }

  getCapabilityOptions(capabilityId: string): unknown {
    const options = [...this.setCapabilityOptionsCalls].reverse().find(([id]) => id === capabilityId);
    if (!options) throw new Error(`Invalid Capability: ${capabilityId}`);
    return options[1];
  }

  async setCapabilityOptions(...args: unknown[]): Promise<void> {
    this.setCapabilityOptionsCalls.push(args);
  }

  registerCapabilityListener(capabilityId: string, listener: CapabilityListener): void {
    this.capabilityListeners.set(capabilityId, listener);
  }

  // The driver overrides these at runtime; declared on the fake so the
  // `new () => FakeInsightsDeviceBase`-typed instance exposes the surface the
  // tests drive.
  async onInit(): Promise<void> {
    /* overridden by the real driver */
  }

  error(...args: unknown[]): void {
    this.errorCalls.push(args);
  }
}

/**
 * The driver's own type once it is mounted on the fake base: `export =` plus the
 * `homey` alias mock means a spec cannot name the class, so this states the
 * members a spec drives. Load after a spec installs any SDK overrides.
 */
export type PelsInsightsDeviceUnderTest = FakeInsightsDeviceBase & {
  onDeleted: () => Promise<void>;
  onAdded: () => Promise<void>;
  meterSaved: () => Promise<void>;
  onUninit: () => Promise<void>;
  refreshModeOptions: () => Promise<void>;
  refreshPricesAfterRepair: () => Promise<void>;
};

export const loadPelsInsightsDeviceClass = async (): Promise<
  new () => PelsInsightsDeviceUnderTest
> => {
  // The `.js` extension is required under nodenext module resolution.
  const driverModule = await import('../../drivers/pels_insights/device.js');
  return (driverModule as { default: unknown }).default as new () => PelsInsightsDeviceUnderTest;
};
