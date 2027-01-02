import { describe, expect, it } from 'vitest';
import { BatteryManagedSettings, readBatteryControlSettings } from '../../lib/battery/batteryControlSettings';
import {
  isBatteryControlEnabled,
  parseBatteryControlDevices,
} from '../../packages/shared-domain/src/settings/batteryControlDevices';
import { BatteryClaimStore } from '../../lib/battery/batteryClaimStore';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import {
  BATTERY_CONTROL_DEVICES, BATTERY_MANAGED_CHOICES_SETTLED, PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX,
} from '../../lib/utils/settingsKeys';

// A settings store as the SDK answers it: an unset key reads `null`, and the
// key list follows `set`/`unset`. `keyListThrows` models a key list that fails.
const settingsStore = (initial: Record<string, unknown>, options: { keyListThrows?: boolean } = {}): SettingsPort => {
  const values = new Map(Object.entries(initial));
  return {
    get: (key) => (values.has(key) ? values.get(key) : null),
    set: (key, value) => { values.set(key, value); },
    unset: (key) => { values.delete(key); },
    getKeys: () => {
      if (options.keyListThrows === true) throw new Error('settings unavailable');
      return [...values.keys()];
    },
  };
};

describe('battery_control_devices', () => {
  it('reads a per-battery map and takes only an explicit true as managed', () => {
    const devices = parseBatteryControlDevices({ a: false, b: true });
    expect(devices).toEqual({ a: false, b: true });
    expect(isBatteryControlEnabled(devices ?? {}, 'a')).toBe(false);
    expect(isBatteryControlEnabled(devices ?? {}, 'b')).toBe(true);
    expect(isBatteryControlEnabled(devices ?? {}, 'absent')).toBe(false);
  });

  it.each([null, [], 'on', { a: 'false' }, { a: false, b: 0 }, { '': false }])(
    'refuses %j whole rather than turning one battery off',
    (value) => {
      expect(parseBatteryControlDevices(value)).toBeNull();
    },
  );

  it('reads a never-written key as no battery on, and a failed list or junk as unknown', () => {
    expect(readBatteryControlSettings(settingsStore({ other: 1 }))).toEqual({ status: 'resolved', devices: {} });
    expect(readBatteryControlSettings(settingsStore({}))).toEqual({ status: 'resolved', devices: {} });
    expect(readBatteryControlSettings(settingsStore({ [BATTERY_CONTROL_DEVICES]: { a: false } })))
      .toEqual({ status: 'resolved', devices: { a: false } });
    expect(readBatteryControlSettings(
      settingsStore({ [BATTERY_CONTROL_DEVICES]: { a: false } }, { keyListThrows: true }),
    )).toEqual({ status: 'unavailable' });
    expect(readBatteryControlSettings(settingsStore({ [BATTERY_CONTROL_DEVICES]: 'junk' })))
      .toEqual({ status: 'unavailable' });
  });
});

describe('batteries of an install from before the choice was explicit', () => {
  const claimKey = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}claimed`;
  const known = (...ids: string[]) => ({ status: 'resolved', deviceIds: new Set(ids) }) as const;
  const listed = (...ids: string[]) => ({
    names: new Map<string, string>(), batteryIds: new Set(ids), everyDeviceRead: true, has: () => true,
  });

  it('reads a battery PELS holds a record for as managed until the choices are settled', () => {
    const settings = settingsStore({ [claimKey]: 'unreadable record', [BATTERY_CONTROL_DEVICES]: { off: false } });
    const managed = new BatteryManagedSettings(settings);
    expect(managed.isManaged('claimed')).toBe(true);
    expect(managed.isManaged('off')).toBe(false);
    expect(managed.isManaged('watched')).toBe(false);
    // An opt-out stands over the record of a hand-back still owed.
    expect(new BatteryManagedSettings(settingsStore({
      [claimKey]: {}, [BATTERY_CONTROL_DEVICES]: { claimed: false },
    })).isManaged('claimed')).toBe(false);
  });

  it('stores each battery it finds once, over no choice the owner made', () => {
    const settings = settingsStore({ [claimKey]: {}, [BATTERY_CONTROL_DEVICES]: { off: false } });
    const managed = new BatteryManagedSettings(settings);
    managed.keepExistingBatteries({ status: 'unavailable' });
    expect(settings.get(BATTERY_CONTROL_DEVICES)).toEqual({ off: false });

    managed.settleExistingBatteries(listed('watched', 'off'));
    expect(settings.get(BATTERY_CONTROL_DEVICES)).toEqual({ claimed: true, watched: true, off: false });
    expect(managed.isManaged('watched')).toBe(true);

    managed.keepExistingBatteries(known('watched', 'off', 'added'));
    managed.settleExistingBatteries(listed('watched', 'off', 'added'));
    expect(managed.isManaged('added')).toBe(false);
  });

  it('keeps a battery the first lists lacked, and settles once every listed device was read', () => {
    const settings = settingsStore({ [BATTERY_CONTROL_DEVICES]: { off: false } });
    const managed = new BatteryManagedSettings(settings);
    managed.keepExistingBatteries(known());
    managed.settleExistingBatteries({ ...listed('watched'), everyDeviceRead: false });
    expect(managed.isManaged('watched')).toBe(true);
    expect(settings.getKeys()).not.toContain(BATTERY_MANAGED_CHOICES_SETTLED);

    managed.settleExistingBatteries(listed('watched', 'unreadable before', 'off'));
    expect(settings.get(BATTERY_CONTROL_DEVICES)).toEqual({ watched: true, 'unreadable before': true, off: false });
    expect(settings.get(BATTERY_MANAGED_CHOICES_SETTLED)).toBe(true);
  });

  it('settles a home without a battery, so its first one is left to the owner', () => {
    const settings = settingsStore({ other: 1 });
    new BatteryManagedSettings(settings).settleExistingBatteries(listed());
    const later = new BatteryManagedSettings(settings);
    later.settleExistingBatteries(listed('first'));
    expect(later.isManaged('first')).toBe(false);
  });

  it('tries again at the next list after a write that failed or a map it could not read', () => {
    const base = settingsStore({ other: 1 });
    let refuse = true;
    const settings: SettingsPort = {
      ...base,
      set: (key, value) => {
        if (refuse && key === BATTERY_MANAGED_CHOICES_SETTLED) throw new Error('busy');
        base.set(key, value);
      },
    };
    new BatteryManagedSettings(settings).settleExistingBatteries(listed('watched'));
    expect(settings.getKeys()).not.toContain(BATTERY_MANAGED_CHOICES_SETTLED);
    refuse = false;
    new BatteryManagedSettings(settings).settleExistingBatteries(listed('watched'));
    expect(settings.get(BATTERY_MANAGED_CHOICES_SETTLED)).toBe(true);

    const junk = settingsStore({ [BATTERY_CONTROL_DEVICES]: 'junk' });
    new BatteryManagedSettings(junk).settleExistingBatteries(listed('watched'));
    expect(junk.get(BATTERY_CONTROL_DEVICES)).toBe('junk');
    expect(junk.getKeys()).not.toContain(BATTERY_MANAGED_CHOICES_SETTLED);
  });

  it('keeps nothing for a new install', () => {
    const settings = settingsStore({});
    const managed = new BatteryManagedSettings(settings);
    managed.noteInstallAtBoot('new');
    managed.settleExistingBatteries(listed('battery'));
    expect(managed.isManaged('battery')).toBe(false);
  });
});

describe('BatteryClaimStore', () => {
  const key = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}battery-1`;

  it('stores, reads back and removes one record per battery', () => {
    const settings = settingsStore({ other: 1 });
    const store = new BatteryClaimStore(settings);
    const stored = { capabilityId: 'target_power_mode', previousValue: 'anti_feed', claimedAtMs: 1_000 } as const;
    const record = { kind: 'claim_capability', ...stored } as const;
    expect(store.write('battery-1', record)).toBe(true);
    expect(settings.get(key)).toEqual(stored);
    const read = store.readAll();
    expect(read.status === 'resolved' ? Object.fromEntries(read.records) : read).toEqual({ 'battery-1': record });
    expect(store.remove('battery-1')).toBe(true);
    expect(settings.getKeys()).toEqual(['other']);
  });

  it('reads back a record of every claim capability a battery can be driven by, a fresh store included', () => {
    for (const [capabilityId, previousValue] of [
      ['target_power_mode', 'anti_feed'], ['control_strategy', 'POWER_STRATEGY_NOM'], ['battery_group_charge_mode', 'zero'],
    ] as const) {
      const settings = settingsStore({});
      const record = { kind: 'claim_capability', capabilityId, previousValue, claimedAtMs: 3 } as const;
      expect(new BatteryClaimStore(settings).write('battery-1', record)).toBe(true);
      // A new store over the same settings, as after a restart.
      const read = new BatteryClaimStore(settings).readAll();
      expect(read.status === 'resolved'
        ? { records: Object.fromEntries(read.records), unreadable: read.unreadableDeviceIds }
        : read).toEqual({ records: { 'battery-1': record }, unreadable: [] });
    }
  });

  it('reports a record that does not parse for its own battery only, never as no record', () => {
    const good = { capabilityId: 'control_strategy', previousValue: 'POWER_STRATEGY_NOM', claimedAtMs: 5 };
    for (const junk of [{ capabilityId: 'onoff', previousValue: 'x', claimedAtMs: 1 }, true, {
      capabilityId: 'target_power_mode', previousValue: 'manual',
    }]) {
      const read = new BatteryClaimStore(settingsStore({
        [key]: junk,
        [`${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}battery-2`]: good,
      })).readAll();
      expect(read.status === 'resolved'
        ? { records: Object.fromEntries(read.records), unreadable: read.unreadableDeviceIds }
        : read).toEqual({ records: { 'battery-2': { kind: 'claim_capability', ...good } }, unreadable: ['battery-1'] });
    }
    expect(new BatteryClaimStore(settingsStore({ other: 1 }, { keyListThrows: true })).readAll())
      .toEqual({ status: 'unavailable' });
  });

  it('stores a claim-less battery target with its claim and reads it back after restart', () => {
    const settings = settingsStore({});
    const store = new BatteryClaimStore(settings);
    const target = { appUri: 'homey:app:com.sigenergy', deviceId: 'plant-1' };
    expect(store.write('battery-1', { kind: 'app_actions', target, claimedAtMs: 7 })).toBe(true);
    expect(settings.get(key)).toEqual({ handBack: 'app_actions', target, claimedAtMs: 7 });
    const read = new BatteryClaimStore(settings).readAll();
    expect(read.status === 'resolved' ? Object.fromEntries(read.records) : read)
      .toEqual({ 'battery-1': { kind: 'app_actions', target, claimedAtMs: 7 } });
  });

  it('removes a claim without its target at read, and reports a malformed recorded target as unreadable', () => {
    const settings = settingsStore({ [key]: { handBack: 'app_actions', claimedAtMs: 7, releasePending: true } });
    expect(new BatteryClaimStore(settings).readAll())
      .toEqual({ status: 'resolved', records: new Map(), unreadableDeviceIds: [] });
    expect(settings.getKeys()).toEqual([]);
    for (const target of [null, {}, { appUri: 'x', deviceId: 'plant' }, {
      appUri: 'homey:app:com.sigenergy', deviceId: '',
    }]) {
      const read = new BatteryClaimStore(settingsStore({
        [key]: { handBack: 'app_actions', claimedAtMs: 7, target },
      })).readAll();
      expect(read.status === 'resolved' ? read.unreadableDeviceIds : read).toEqual(['battery-1']);
    }
  });

  it('reads an empty store as no records', () => {
    expect(new BatteryClaimStore(settingsStore({})).readAll())
      .toEqual({ status: 'resolved', records: new Map(), unreadableDeviceIds: [] });
  });

  it('reports a write the store refused, so the battery is not claimed', () => {
    const settings: SettingsPort = { ...settingsStore({}), set: () => { throw new Error('busy'); } };
    expect(new BatteryClaimStore(settings).write('battery-1', {
      kind: 'claim_capability',
      capabilityId: 'control_strategy',
      previousValue: 'POWER_STRATEGY_NOM',
      claimedAtMs: 1,
    })).toBe(false);
  });
});
