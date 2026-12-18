import { describe, expect, it } from 'vitest';
import { readBatteryControlSettings } from '../../lib/battery/batteryControlSettings';
import {
  isBatteryControlEnabled,
  parseBatteryControlDevices,
} from '../../packages/shared-domain/src/settings/batteryControlDevices';
import { BatteryClaimStore } from '../../lib/battery/batteryClaimStore';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import { BATTERY_CONTROL_DEVICES, PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX } from '../../lib/utils/settingsKeys';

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
  it('reads a per-battery map and keeps only explicit false as an opt-out', () => {
    const devices = parseBatteryControlDevices({ a: false, b: true });
    expect(devices).toEqual({ a: false, b: true });
    expect(isBatteryControlEnabled(devices ?? {}, 'a')).toBe(false);
    expect(isBatteryControlEnabled(devices ?? {}, 'b')).toBe(true);
    expect(isBatteryControlEnabled(devices ?? {}, 'absent')).toBe(true);
  });

  it.each([null, [], 'on', { a: 'false' }, { a: false, b: 0 }, { '': false }])(
    'refuses %j whole rather than turning an opted-out battery back on',
    (value) => {
      expect(parseBatteryControlDevices(value)).toBeNull();
    },
  );

  it('reads a never-written key as every battery on, and a failed list or junk as unknown', () => {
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
