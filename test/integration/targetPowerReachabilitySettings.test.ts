import { onTestFinished } from 'vitest';
import { buildTargetPowerReachabilityState } from '../../lib/device/targetPowerReachability';
import { deviceControlSettingsFixture } from '../helpers/deviceControlSettingsFixture';
import { ignoredDeviceJournal } from '../helpers/deviceJournalStub';
import { DEVICE_TARGET_POWER_CONFIGS, DEVICE_TARGET_POWER_REACHABILITY } from '../../lib/utils/settingsKeys';
import { DeviceControlSettings } from '../../lib/device/deviceControlSettings';
import type { DeviceTargetPowerConfigs, TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import { createTargetPowerReachabilityAppWiring } from '../../setup/appTargetPowerReachabilityWiring';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import type { AppContext } from '../../lib/app/appContext';
import { captureLogger } from '../utils/loggerCapture';

const baseConfigs: DeviceTargetPowerConfigs = {
  charger: {
    enabled: true,
    preset: 'ev_charger_1_phase',
    max: 7360,
  },
  heater: {
    enabled: true,
    min: 0,
    max: 3000,
    step: 500,
  },
};

const chargerReachability = (maxReachedPowerW = 5_750): TargetPowerReachabilityState => {
  const reachability = buildTargetPowerReachabilityState({
    config: baseConfigs.charger,
    maxReachedPowerW,
    probeFailureCount: 1,
    nextProbeAtMs: 900_000,
  });
  if (!reachability) throw new Error('fixture reachability does not fit the charger');
  return reachability;
};

/**
 * One settings store for both the owner's boot read and its writes. A spec
 * changes `values` to change what a later read answers, sets `keys` to replace
 * the key list, and arms a thrown read of the reachability key or a thrown write.
 */
const settingsStore = (initial: Record<string, unknown> = {}) => {
  const values = new Map<string, unknown>([[DEVICE_TARGET_POWER_CONFIGS, baseConfigs], ...Object.entries(initial)]);
  const store = {
    values,
    keys: undefined as string[] | undefined,
    throwOnRead: false,
    throwOnWrite: false,
    get: vi.fn((key: string): unknown => {
      if (store.throwOnRead && key === DEVICE_TARGET_POWER_REACHABILITY) throw new Error('temporary read failure');
      return values.get(key) ?? null;
    }),
    getKeys: vi.fn((): string[] => store.keys ?? [...values.keys()]),
    set: vi.fn((key: string, value: unknown): void => {
      if (store.throwOnWrite) throw new Error('temporary write failure');
      values.set(key, value);
    }),
  };
  return store;
};

const LISTED_KEYS = [DEVICE_TARGET_POWER_CONFIGS, DEVICE_TARGET_POWER_REACHABILITY];

const ownerOver = (store: ReturnType<typeof settingsStore>): DeviceControlSettings => {
  const owner = new DeviceControlSettings(store, ignoredDeviceJournal);
  owner.reload();
  return owner;
};

describe('target-power reachability persistence', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds the reachability and merges it into the freshly read saved map', () => {
    const other = chargerReachability(5_520);
    const store = settingsStore({ [DEVICE_TARGET_POWER_REACHABILITY]: { otherCharger: other } });
    const owner = ownerOver(store);
    const reachability = chargerReachability();

    expect(owner.updateTargetPowerReachability('charger', reachability))
      .toEqual({ applied: true, persistence: 'persisted' });
    expect(owner.getDeviceTargetPowerConfig('charger')?.reachability).toEqual(reachability);
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(store.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_REACHABILITY, {
      otherCharger: other,
      charger: reachability,
    });
  });

  it('neither holds nor writes reachability built for another candidate profile', () => {
    const store = settingsStore();
    const owner = ownerOver(store);
    const reachability = buildTargetPowerReachabilityState({
      config: { ...baseConfigs.charger, max: 5_750 },
      maxReachedPowerW: 5_750,
    });

    expect(owner.updateTargetPowerReachability('charger', reachability!))
      .toEqual({ applied: false, persistence: 'invalid' });
    expect(owner.getDeviceTargetPowerConfig('charger')?.reachability).toBeUndefined();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('writes into a store where the unlisted key was never written', () => {
    const store = settingsStore();
    const owner = ownerOver(store);
    const reachability = chargerReachability();

    expect(owner.updateTargetPowerReachability('charger', reachability).persistence).toBe('persisted');
    expect(store.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_REACHABILITY, { charger: reachability });
  });

  it('holds the reachability but abandons the write when a listed key transiently reads empty', () => {
    const store = settingsStore();
    const owner = ownerOver(store);
    store.keys = LISTED_KEYS;
    const reachability = chargerReachability();

    expect(owner.updateTargetPowerReachability('charger', reachability))
      .toEqual({ applied: true, persistence: 'unavailable' });
    expect(owner.getDeviceTargetPowerConfig('charger')?.reachability).toEqual(reachability);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('abandons the write when the fresh read throws', () => {
    const store = settingsStore();
    const owner = ownerOver(store);
    store.throwOnRead = true;

    expect(owner.updateTargetPowerReachability('charger', chargerReachability()).persistence).toBe('unavailable');
    expect(store.set).not.toHaveBeenCalled();
  });

  it('abandons the whole-map write when a sibling entry is malformed', () => {
    const store = settingsStore();
    const owner = ownerOver(store);
    store.values.set(DEVICE_TARGET_POWER_REACHABILITY, { otherCharger: { maxReachedPowerW: 'new-schema' } });

    expect(owner.updateTargetPowerReachability('charger', chargerReachability()).persistence).toBe('unavailable');
    expect(store.set).not.toHaveBeenCalled();
  });

  it('reports a failed write as unavailable and logs it', () => {
    const logs = captureLogger();
    onTestFinished(() => logs.restore());
    const store = settingsStore();
    const owner = ownerOver(store);
    store.throwOnWrite = true;

    expect(owner.updateTargetPowerReachability('charger', chargerReachability()))
      .toEqual({ applied: true, persistence: 'unavailable' });
    expect(logs.findEvent('target_power_reachability_write_failed')).toMatchObject({ deviceId: 'charger' });
  });

  it('writes held reachability the saved map lacks, though the held config already says the same', () => {
    const store = settingsStore();
    const owner = ownerOver(store);
    const reachability = chargerReachability();
    store.keys = LISTED_KEYS;
    expect(owner.updateTargetPowerReachability('charger', reachability).persistence).toBe('unavailable');
    store.keys = undefined;

    expect(owner.updateTargetPowerReachability('charger', reachability))
      .toEqual({ applied: false, persistence: 'persisted' });
    expect(store.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_REACHABILITY, { charger: reachability });
  });

  it('leaves a saved map that already holds the reachability unwritten', () => {
    const reachability = chargerReachability();
    const store = settingsStore({ [DEVICE_TARGET_POWER_REACHABILITY]: { charger: reachability } });
    const owner = ownerOver(store);

    expect(owner.updateTargetPowerReachability('charger', { ...reachability }))
      .toEqual({ applied: false, persistence: 'unchanged' });
    expect(store.set).not.toHaveBeenCalled();
  });

  it('writes when only one saved field differs', () => {
    const reachability = chargerReachability();
    const store = settingsStore({ [DEVICE_TARGET_POWER_REACHABILITY]: { charger: reachability } });
    const owner = ownerOver(store);
    const next = { ...reachability, nextProbeAtMs: 960_000 };

    expect(owner.updateTargetPowerReachability('charger', next))
      .toEqual({ applied: true, persistence: 'persisted' });
    expect(store.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_REACHABILITY, { charger: next });
  });

  it('applies learned reachability immediately and retries unavailable persistence', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = settingsStore();
    const deviceControlSettings = ownerOver(store);
    store.keys = LISTED_KEYS;
    const scheduleTargetPowerProbe = vi.fn();
    const timers = new TimerRegistry();
    const ctx = {
      deviceControlSettings,
      timers,
      snapshotHelpers: {
        scheduleTargetPowerProbe,
      },
      deviceControlHelpers: {
        reconcileTargetPowerReachability: vi.fn(),
        hasPendingTargetPowerProbe: vi.fn(() => false),
      },
    } as unknown as AppContext;
    const rebuildOwningHomePlanForDevice = vi.fn().mockResolvedValue(undefined);
    const wiring = createTargetPowerReachabilityAppWiring(ctx, rebuildOwningHomePlanForDevice);
    const reachability = chargerReachability();

    expect(wiring.updateTargetPowerReachability('charger', reachability)).toBe(true);
    expect(deviceControlSettings.getDeviceTargetPowerConfig('charger')?.reachability).toEqual(reachability);
    expect(scheduleTargetPowerProbe).toHaveBeenCalledTimes(1);
    expect(rebuildOwningHomePlanForDevice).toHaveBeenCalledWith(
      'charger',
      'target_power_reachability_updated',
    );
    expect(store.set).not.toHaveBeenCalled();

    store.values.set(DEVICE_TARGET_POWER_REACHABILITY, {});
    await vi.advanceTimersByTimeAsync(60_000);

    expect(store.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_REACHABILITY, {
      charger: reachability,
    });
    // The retry writes what is already held; it does not apply it again.
    expect(scheduleTargetPowerProbe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.set).toHaveBeenCalledTimes(1);
    timers.clearAll();
  });

  it('schedules retries only for present managed devices', () => {
    const reachability = buildTargetPowerReachabilityState({
      config: baseConfigs.charger,
      maxReachedPowerW: 5_750,
      probeFailureCount: 1,
      nextProbeAtMs: 901_000,
    });
    let snapshots: Array<{ id: string }> = [];
    let managed = true;
    const ctx = {
      deviceControlSettings: deviceControlSettingsFixture({
        deviceTargetPowerConfigs: { charger: { ...baseConfigs.charger, reachability } },
      }),
      deviceManager: { getSnapshot: () => snapshots },
      deviceConfiguration: { ids: () => snapshots.map(({ id }) => id) },
      // The probe scheduler asks an identity/config question, so it reads
      // descriptors; same devices, narrower declared surface.
      getDeviceDescriptors: () => snapshots,
      resolveManagedState: () => managed,
      isCapacityControlEnabled: () => true,
      timers: new TimerRegistry(),
      snapshotHelpers: { scheduleTargetPowerProbe: vi.fn() },
      deviceControlHelpers: {
        reconcileTargetPowerReachability: vi.fn(),
        hasPendingTargetPowerProbe: vi.fn(() => false),
      },
    } as unknown as AppContext;
    const wiring = createTargetPowerReachabilityAppWiring(ctx, vi.fn().mockResolvedValue(undefined));

    expect(wiring.snapshotDeps.getNextTargetPowerProbe()).toBeUndefined();
    snapshots = [{ id: 'charger' }];
    expect(wiring.snapshotDeps.getNextTargetPowerProbe()).toEqual({
      deviceId: 'charger',
      dueAtMs: 901_000,
    });
    managed = false;
    expect(wiring.snapshotDeps.getNextTargetPowerProbe()).toBeUndefined();
  });
});
