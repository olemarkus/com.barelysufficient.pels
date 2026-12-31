import { onTestFinished } from 'vitest';
import { buildTargetPowerReachabilityState } from '../../lib/device/targetPowerReachability';
import { findNextTargetPowerProbe } from '../../lib/device/deviceTargetPowerReachabilityOwner';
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
  const reachability = buildTargetPowerReachabilityState(baseConfigs.charger, maxReachedPowerW, 1, 900_000);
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
  const timers = new TimerRegistry();
  onTestFinished(() => timers.clearAll());
  const owner = new DeviceControlSettings(store, ignoredDeviceJournal, timers, () => false);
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
    const reachability = buildTargetPowerReachabilityState({ ...baseConfigs.charger, max: 5_750 }, 5_750);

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

  it('holds learned reachability immediately and retries unavailable persistence every minute', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = settingsStore();
    const owner = ownerOver(store);
    store.keys = LISTED_KEYS;
    const reachability = chargerReachability();

    expect(owner.updateTargetPowerReachability('charger', reachability))
      .toEqual({ applied: true, persistence: 'unavailable' });
    expect(owner.getDeviceTargetPowerConfig('charger')?.reachability).toEqual(reachability);
    expect(store.set).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.set).not.toHaveBeenCalled();

    store.values.set(DEVICE_TARGET_POWER_REACHABILITY, {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_REACHABILITY, {
      charger: reachability,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.set).toHaveBeenCalledTimes(1);
  });

  it('forgets the held and saved evidence of one charger, leaving nothing learnt across a reload', () => {
    const other = chargerReachability(5_520);
    const store = settingsStore({
      [DEVICE_TARGET_POWER_REACHABILITY]: { otherCharger: other, charger: chargerReachability() },
    });
    const owner = ownerOver(store);

    expect(owner.updateTargetPowerReachability('charger', undefined))
      .toEqual({ applied: true, persistence: 'persisted' });
    expect(store.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_REACHABILITY, { otherCharger: other });
    owner.reload();
    expect(owner.getDeviceTargetPowerConfig('charger')?.reachability).toBeUndefined();
    expect(owner.updateTargetPowerReachability('charger', undefined))
      .toEqual({ applied: false, persistence: 'unchanged' });
  });

  it('retries forgetting saved evidence every minute while the saved map cannot be read', async () => {
    vi.useFakeTimers();
    const store = settingsStore({ [DEVICE_TARGET_POWER_REACHABILITY]: { charger: chargerReachability() } });
    const owner = ownerOver(store);
    store.throwOnRead = true;

    expect(owner.updateTargetPowerReachability('charger', undefined))
      .toEqual({ applied: true, persistence: 'unavailable' });
    expect(owner.getDeviceTargetPowerConfig('charger')?.reachability).toBeUndefined();
    store.throwOnRead = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.set).toHaveBeenCalledWith(DEVICE_TARGET_POWER_REACHABILITY, {});
  });

  it('drops a pending write once the config no longer accepts the evidence', async () => {
    vi.useFakeTimers();
    const store = settingsStore();
    const owner = ownerOver(store);
    store.keys = LISTED_KEYS;
    expect(owner.updateTargetPowerReachability('charger', chargerReachability()).persistence).toBe('unavailable');

    store.values.set(DEVICE_TARGET_POWER_CONFIGS, { charger: { ...baseConfigs.charger, max: 5_750 } });
    owner.reload();
    await vi.advanceTimersByTimeAsync(60_000);

    // The evidence would fit again, but the retry that found it unfit dropped it.
    store.values.set(DEVICE_TARGET_POWER_CONFIGS, baseConfigs);
    owner.reload();
    store.values.set(DEVICE_TARGET_POWER_REACHABILITY, {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('schedules the next probe and rebuilds the owning plan when reachability is applied', () => {
    const scheduleTargetPowerProbe = vi.fn();
    const ctx = {
      snapshotHelpers: { scheduleTargetPowerProbe },
    } as unknown as AppContext;
    const rebuildOwningHomePlanForDevice = vi.fn().mockResolvedValue(undefined);
    const wiring = createTargetPowerReachabilityAppWiring(ctx, rebuildOwningHomePlanForDevice);

    wiring.onTargetPowerReachabilityApplied('charger');
    expect(scheduleTargetPowerProbe).toHaveBeenCalledTimes(1);
    expect(rebuildOwningHomePlanForDevice).toHaveBeenCalledWith(
      'charger',
      'target_power_reachability_updated',
    );
  });

  it('finds the next probe only for present managed devices', () => {
    const reachability = buildTargetPowerReachabilityState(baseConfigs.charger, 5_750, 1, 901_000);
    let presentIds: string[] = [];
    let managed = true;
    const configs = { charger: { ...baseConfigs.charger, reachability } };
    const configuration = { ids: () => presentIds };
    const next = () => findNextTargetPowerProbe(configs, configuration, () => managed, () => true, []);

    expect(next()).toBeUndefined();
    presentIds = ['charger'];
    expect(next()).toEqual({ deviceId: 'charger', dueAtMs: 901_000 });
    managed = false;
    expect(next()).toBeUndefined();
  });
});
