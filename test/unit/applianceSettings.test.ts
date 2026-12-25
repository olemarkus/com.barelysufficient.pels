import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APPLIANCE_SETTINGS, applianceTimeOfDayMinutes, isWritableApplianceSettings,
  readApplianceSettings, readApplianceSettingsEntry,
} from '../../packages/shared-domain/src/settings/applianceSettings';

const valid = { enabled: true, readyBy: '06:30', pauseEnabled: true };

describe('appliance settings', () => {
  it('reads a whole entry as written', () => {
    expect(readApplianceSettingsEntry(valid)).toEqual(valid);
  });

  it('reads each bad field as its default and keeps the rest', () => {
    expect(readApplianceSettingsEntry({ enabled: 'yes', readyBy: '24:00', pauseEnabled: 1 }))
      .toEqual(DEFAULT_APPLIANCE_SETTINGS);
    expect(readApplianceSettingsEntry({ ...valid, readyBy: 630 })).toEqual({ ...valid, readyBy: '07:00' });
    expect(readApplianceSettingsEntry('nope')).toEqual(DEFAULT_APPLIANCE_SETTINGS);
  });

  it('reads an entry an earlier version wrote with its heating block and longest run left out', () => {
    expect(readApplianceSettingsEntry({ ...valid, blockKw: 1.8, blockMinutes: 25, runMinutes: 200 })).toEqual(valid);
  });

  it('keeps a Maximum power only in whole watts', () => {
    expect(readApplianceSettingsEntry({ ...valid, maximumW: 2000 })).toEqual({ ...valid, maximumW: 2000 });
    for (const maximumW of [0, -5, 1.5, '2000', null]) {
      expect(readApplianceSettingsEntry({ ...valid, maximumW })).toEqual(valid);
    }
  });

  it('reads a key that is not an object as no appliance set up', () => {
    expect(readApplianceSettings(undefined)).toEqual({});
    expect(readApplianceSettings([valid])).toEqual({});
    expect(readApplianceSettings({ a: valid, b: null })).toEqual({ a: valid, b: DEFAULT_APPLIANCE_SETTINGS });
  });

  it('refuses a write the reader would have to repair', () => {
    expect(isWritableApplianceSettings({ a: valid })).toBe(true);
    expect(isWritableApplianceSettings({})).toBe(true);
    expect(isWritableApplianceSettings({ a: { ...valid, runMinutes: 200 } })).toBe(false);
    expect(isWritableApplianceSettings({ a: { ...valid, readyBy: '6:30' } })).toBe(false);
    expect(isWritableApplianceSettings({ a: { ...valid, extra: 1 } })).toBe(false);
    expect(isWritableApplianceSettings({ a: { ...valid, maximumW: 2000 } })).toBe(true);
    expect(isWritableApplianceSettings({ a: { ...valid, maximumW: 0 } })).toBe(false);
    expect(isWritableApplianceSettings({ a: { ...valid, maximumW: undefined } })).toBe(false);
    expect(isWritableApplianceSettings({ a: { ...valid, maximumW: 2000, extra: 1 } })).toBe(false);
    expect(isWritableApplianceSettings({ a: { ...valid, enabled: undefined } })).toBe(false);
    expect(isWritableApplianceSettings(null)).toBe(false);
  });

  it('reads times of day on the 24-hour clock', () => {
    expect(applianceTimeOfDayMinutes('00:00')).toBe(0);
    expect(applianceTimeOfDayMinutes('23:59')).toBe(1439);
    expect(() => applianceTimeOfDayMinutes('7:00')).toThrow();
  });
});

