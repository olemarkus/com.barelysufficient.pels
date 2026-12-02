import { describe, expect, it } from 'vitest';
import { readExportPriceSetup } from '../../lib/price/exportPriceSetupRead';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';

const settingsOf = (values: Record<string, unknown>, listed: string[] = Object.keys(values)): SettingsPort => ({
  get: (key) => values[key],
  set: () => undefined,
  unset: () => undefined,
  getKeys: () => listed,
});

describe('readExportPriceSetup', () => {
  it('reads an export price that is off', () => {
    expect(readExportPriceSetup(settingsOf({ export_price_enabled: false }), 'homey'))
      .toEqual({ state: 'resolved', setup: { enabled: false } });
  });

  it('reads a never-written export price as off', () => {
    expect(readExportPriceSetup(settingsOf({}), 'homey')).toEqual({ state: 'resolved', setup: { enabled: false } });
  });

  it("reads Homey's export terms as PELS mirrored them", () => {
    const settings = settingsOf({
      export_price_enabled: true, export_price_source: 'homey_energy',
      homey_export_price_terms: { mathExpression: '{{ [[importPrice]] }}' },
    });
    expect(readExportPriceSetup(settings, 'homey')).toEqual({
      state: 'resolved',
      setup: { enabled: true, source: 'homey_energy', terms: { mathExpression: '{{ [[importPrice]] }}' } },
    });
  });

  it("reads Homey as the source before PELS has mirrored Homey's terms", () => {
    const settings = settingsOf({ export_price_enabled: true, export_price_source: 'homey_energy' });
    expect(readExportPriceSetup(settings, 'homey')).toEqual({
      state: 'resolved', setup: { enabled: true, source: 'homey_energy', terms: null },
    });
  });

  it("reads the owner's own amounts on a source where Homey's terms do not apply", () => {
    const settings = settingsOf({
      export_price_enabled: true, export_price_source: 'homey_energy', export_spot_factor: 90, export_fixed: 0.05,
    });
    expect(readExportPriceSetup(settings, 'norway')).toEqual({
      state: 'resolved', setup: { enabled: true, source: 'manual', spotFactorPercent: 90, fixedInclVat: 0.05 },
    });
  });

  it("reads Power by the Hour's feed-in price when the owner chose it there", () => {
    const settings = settingsOf({ export_price_enabled: true, export_price_source: 'power_by_the_hour' });
    expect(readExportPriceSetup(settings, 'powerhour')).toEqual({
      state: 'resolved', setup: { enabled: true, source: 'power_by_the_hour' },
    });
  });

  it('is unavailable when a listed export key reads back nothing', () => {
    const settings = settingsOf({ export_price_enabled: undefined }, ['export_price_enabled']);
    expect(readExportPriceSetup(settings, 'homey')).toEqual({ state: 'unavailable' });
  });

  it.each(['export_spot_factor', 'export_fixed'])('rejects a listed malformed %s', (key) => {
    for (const value of [NaN, Infinity, -Infinity, '90', {}, false]) {
      const settings = settingsOf({ export_price_enabled: true, [key]: value });
      expect(readExportPriceSetup(settings, 'norway')).toEqual({ state: 'unavailable' });
    }
  });

  it('defaults truly absent manual amounts', () => {
    expect(readExportPriceSetup(settingsOf({ export_price_enabled: true }), 'norway')).toEqual({
      state: 'resolved',
      setup: { enabled: true, source: 'manual', spotFactorPercent: 0, fixedInclVat: 0 },
    });
  });

  it('is unavailable when the key list cannot be read', () => {
    const settings: SettingsPort = { ...settingsOf({}), getKeys: () => { throw new Error('unreadable'); } };
    expect(readExportPriceSetup(settings, 'homey')).toEqual({ state: 'unavailable' });
  });
});
