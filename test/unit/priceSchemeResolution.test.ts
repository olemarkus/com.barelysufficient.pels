import { describe, expect, it } from 'vitest';
import { PriceSchemeResolver } from '../../lib/price/priceSchemeResolution';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import { EXPORT_FIXED, EXPORT_PRICE_ENABLED, PRICE_SCHEME } from '../../lib/utils/settingsKeys';

type FakeSettings = SettingsPort & {
  values: Record<string, unknown>;
  unreadable: Set<string>;
  keysUnavailable: boolean;
  writesFail: boolean;
};

/**
 * A settings store where a key can be LISTED yet read back empty, where the
 * key list itself can fail, and where writes can fail: the transient misses
 * the resolver must not read as an owner's choice or a settled export price.
 */
const fakeSettings = (values: Record<string, unknown>): FakeSettings => {
  const settings: FakeSettings = {
    values,
    unreadable: new Set(),
    keysUnavailable: false,
    writesFail: false,
    get: (key) => (settings.unreadable.has(key) ? undefined : settings.values[key]),
    set: (key, value) => {
      if (settings.writesFail) throw new Error('settings write failed');
      settings.values[key] = value;
    },
    unset: (key) => { delete settings.values[key]; },
    getKeys: () => {
      if (settings.keysUnavailable) throw new Error('settings key list failed');
      return [...Object.keys(settings.values), ...settings.unreadable];
    },
  };
  return settings;
};

const fakeStore = (cachedResolution: unknown = null) => {
  const store = {
    cachedResolution,
    writesFail: false,
    readPriceSchemeResolution: () => store.cachedResolution,
    readHomeyPricesCurrency: () => null,
    readPowerhourCurrency: () => null,
    writePriceSchemeResolution: (resolution: unknown) => {
      if (store.writesFail) throw new Error('cache write failed');
      store.cachedResolution = resolution;
    },
  };
  return store;
};

const NL = { state: 'resolved', country: 'NL' } as const;
const NO = { state: 'resolved', country: 'NO' } as const;
const NO_ANSWER = { state: 'unavailable' } as const;

const HOMEY_IN_NL = { scheme: 'homey', basis: { kind: 'hub_location', country: 'NL' } };
const POWERHOUR_IN_NL = { scheme: 'powerhour', basis: { kind: 'hub_location', country: 'NL' } };
const NORWAY_DEFAULT = { scheme: 'norway', basis: { kind: 'default' } };

// Entered while the home ran on the Norway source, so -5 means øre/kWh.
const ORE_EXPORT_PRICE = { [EXPORT_PRICE_ENABLED]: true, [EXPORT_FIXED]: -5 };

describe('PriceSchemeResolver', () => {
  it('starts a new install in Sweden on the Swedish source, which a saved choice still overrides', () => {
    const market = { state: 'resolved', country: 'SE' } as const;
    const settings = fakeSettings({});
    const resolver = new PriceSchemeResolver(settings, fakeStore());
    resolver.refresh(market, 'none', false);
    expect(resolver.resolve()).toEqual({ scheme: 'sweden', basis: { kind: 'hub_location', country: 'SE' } });
    resolver.refresh(market, 'none', true);
    expect(resolver.resolve().scheme).toBe('sweden');
    settings.set(PRICE_SCHEME, 'homey');
    expect(resolver.resolve()).toEqual({ scheme: 'homey', basis: { kind: 'chosen' } });
  });

  it('keeps an existing Swedish install on the source it already assumed', () => {
    const market = { state: 'resolved', country: 'SE' } as const;
    const homeyInSweden = { scheme: 'homey', basis: { kind: 'hub_location', country: 'SE' } };
    const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore(homeyInSweden));
    resolver.refresh(market, 'none', false);
    expect(resolver.resolve()).toEqual(homeyInSweden);
  });

  it('lets Power by the Hour price a new Swedish install that has a price device', () => {
    const market = { state: 'resolved', country: 'SE' } as const;
    const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore());
    resolver.refresh(market, 'price_device', false);
    expect(resolver.resolve().scheme).toBe('powerhour');
  });

  it('runs on the Norway source while it knows neither a choice nor the hub country', () => {
    const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore());

    expect(resolver.resolve()).toEqual(NORWAY_DEFAULT);
  });

  it('switches a hub outside Norway to Homey Energy when the owner never chose a source', () => {
    const store = fakeStore();
    const resolver = new PriceSchemeResolver(fakeSettings({}), store);

    expect(resolver.refresh(NL, 'none', false)).toEqual({ kind: 'switched', resolution: HOMEY_IN_NL, exportPlan: 'none' });
    expect(resolver.resolve()).toEqual(HOMEY_IN_NL);
    expect(store.cachedResolution).toEqual(HOMEY_IN_NL);
  });

  it('assumes the Norway source for a hub in Norway', () => {
    const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore());

    // Same source as the default, so nothing to refetch.
    expect(resolver.refresh(NO, 'none', false)).toEqual({ kind: 'none' });
    expect(resolver.resolve()).toEqual({ scheme: 'norway', basis: { kind: 'hub_location', country: 'NO' } });
  });

  it('keeps the owner\'s saved source whatever country the hub is in', () => {
    const resolver = new PriceSchemeResolver(fakeSettings({ [PRICE_SCHEME]: 'norway' }), fakeStore());

    expect(resolver.refresh(NL, 'none', false)).toEqual({ kind: 'none' });
    expect(resolver.resolve()).toEqual({ scheme: 'norway', basis: { kind: 'chosen' } });
  });

  it('applies a source the owner saves at once', () => {
    // The settings UI settled the export price before saving it.
    const settings = fakeSettings({});
    const resolver = new PriceSchemeResolver(settings, fakeStore(HOMEY_IN_NL));

    settings.values[PRICE_SCHEME] = 'norway';

    expect(resolver.resolve()).toEqual({ scheme: 'norway', basis: { kind: 'chosen' } });
  });

  it('keeps a Norwegian owner on the Norway source they set up, whatever country the hub reports', () => {
    // The Norway form never writes the source key itself, so this owner's grid
    // company is their only record of choosing Norway. A hub placed in the
    // wrong country must not move them to Homey Energy.
    const settings = fakeSettings({ nettleie_orgnr: '979151950' });
    const resolver = new PriceSchemeResolver(settings, fakeStore());

    expect(resolver.refresh({ state: 'resolved', country: 'SE' }, 'none', false)).toEqual({ kind: 'none' });
    expect(resolver.resolve()).toEqual({ scheme: 'norway', basis: { kind: 'chosen' } });
  });

  it('boots on the source last in force rather than on Norwegian prices', () => {
    // Before Homey reports the hub's country, and also when the first settings
    // reads fail, the cached source is what this home was running on.
    const settings = fakeSettings({});
    const resolver = new PriceSchemeResolver(settings, fakeStore(HOMEY_IN_NL));
    expect(resolver.resolve()).toEqual(HOMEY_IN_NL);

    settings.keysUnavailable = true;

    expect(resolver.resolve()).toEqual(HOMEY_IN_NL);
  });

  it('ignores a cached source it cannot vouch for', () => {
    const resolver = new PriceSchemeResolver(
      fakeSettings({}),
      fakeStore({ scheme: 'homey', basis: { kind: 'hub_location', country: 'nowhere' } }),
    );

    expect(resolver.resolve()).toEqual(NORWAY_DEFAULT);
  });

  it('changes nothing when Homey does not answer where the hub is', () => {
    const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore(HOMEY_IN_NL));

    expect(resolver.refresh(NO_ANSWER, 'none', false)).toEqual({ kind: 'none' });
    expect(resolver.resolve()).toEqual(HOMEY_IN_NL);
  });

  it('keeps the source in force through a scheme key that reads back empty', () => {
    const settings = fakeSettings({ [PRICE_SCHEME]: 'homey' });
    const resolver = new PriceSchemeResolver(settings, fakeStore());
    resolver.refresh(NO, 'none', false);
    expect(resolver.resolve()).toEqual({ scheme: 'homey', basis: { kind: 'chosen' } });

    // Listed, so it was written: a miss is not the owner un-choosing it, and
    // assuming Norway from the hub's country here would switch the source.
    settings.unreadable.add(PRICE_SCHEME);

    expect(resolver.refresh(NO, 'none', false)).toEqual({ kind: 'none' });
    expect(resolver.resolve()).toEqual({ scheme: 'homey', basis: { kind: 'chosen' } });
  });

  it('keeps the source in force when the key list cannot be read', () => {
    const settings = fakeSettings({});
    settings.keysUnavailable = true;
    const resolver = new PriceSchemeResolver(settings, fakeStore(HOMEY_IN_NL));

    expect(resolver.refresh(NO, 'none', false)).toEqual({ kind: 'none' });
    expect(resolver.resolve()).toEqual(HOMEY_IN_NL);
  });

  it('switches only on a refresh, settling the export price, after the settings store recovers', () => {
    const settings = fakeSettings({ ...ORE_EXPORT_PRICE });
    settings.keysUnavailable = true;
    const resolver = new PriceSchemeResolver(settings, fakeStore());
    expect(resolver.refresh(NL, 'none', false)).toEqual({ kind: 'none' });

    // The settings store answers again: reading the source must not move it
    // past an export price still entered in øre.
    settings.keysUnavailable = false;
    expect(resolver.resolve()).toEqual(NORWAY_DEFAULT);

    expect(resolver.refresh(NO_ANSWER, 'none', false))
      .toEqual({ kind: 'switched', resolution: HOMEY_IN_NL, exportPlan: 'disable_export' });
    expect(settings.values[EXPORT_PRICE_ENABLED]).toBe(false);
    expect(resolver.resolve()).toEqual(HOMEY_IN_NL);
  });

  it('holds the switch while a saved export amount reads back empty', () => {
    // Read as 0, the øre amount would look like no fixed amount at all and
    // stay enabled, a hundred times too large in Homey Energy's currency.
    const settings = fakeSettings({ ...ORE_EXPORT_PRICE });
    settings.unreadable.add(EXPORT_FIXED);
    const resolver = new PriceSchemeResolver(settings, fakeStore());

    expect(resolver.refresh(NL, 'none', false)).toEqual({ kind: 'held', resolution: HOMEY_IN_NL });
    expect(resolver.resolve()).toEqual(NORWAY_DEFAULT);
    expect(settings.values[EXPORT_PRICE_ENABLED]).toBe(true);

    settings.unreadable.delete(EXPORT_FIXED);

    expect(resolver.refresh(NO_ANSWER, 'none', false))
      .toEqual({ kind: 'switched', resolution: HOMEY_IN_NL, exportPlan: 'disable_export' });
  });

  it('keeps the source in force when turning the export price off fails', () => {
    const settings = fakeSettings({ ...ORE_EXPORT_PRICE });
    settings.writesFail = true;
    const resolver = new PriceSchemeResolver(settings, fakeStore());

    expect(() => resolver.refresh(NL, 'none', false)).toThrow('settings write failed');
    expect(resolver.resolve()).toEqual(NORWAY_DEFAULT);

    settings.writesFail = false;

    expect(resolver.refresh(NO_ANSWER, 'none', false))
      .toEqual({ kind: 'switched', resolution: HOMEY_IN_NL, exportPlan: 'disable_export' });
  });

  it('retries a failed cache write on the next refresh', () => {
    const store = fakeStore();
    store.writesFail = true;
    const resolver = new PriceSchemeResolver(fakeSettings({}), store);
    resolver.refresh(NL, 'none', false);
    expect(store.cachedResolution).toBeNull();

    store.writesFail = false;
    resolver.refresh(NL, 'none', false);

    expect(store.cachedResolution).toEqual(HOMEY_IN_NL);
  });
  describe('with Power by the Hour installed outside Norway', () => {
    it('assumes Power by the Hour while nothing follows prices yet', () => {
      const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore(HOMEY_IN_NL));

      expect(resolver.refresh(NL, 'price_device', false))
        .toEqual({ kind: 'switched', resolution: POWERHOUR_IN_NL, exportPlan: 'none' });
      expect(resolver.resolve()).toEqual(POWERHOUR_IN_NL);
    });

    it('never moves devices that follow Homey Energy\'s prices by itself', () => {
      const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore(HOMEY_IN_NL));

      expect(resolver.refresh(NL, 'price_device', true)).toEqual({ kind: 'none' });
      expect(resolver.resolve()).toEqual(HOMEY_IN_NL);
    });

    it('stays on Power by the Hour once devices follow its prices', () => {
      const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore(POWERHOUR_IN_NL));

      expect(resolver.refresh(NL, 'price_device', true)).toEqual({ kind: 'none' });
      expect(resolver.resolve()).toEqual(POWERHOUR_IN_NL);
    });

    it('hands back to Homey Energy while nothing follows prices, and returns once it can price the home', () => {
      const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore(POWERHOUR_IN_NL));

      expect(resolver.refresh(NL, 'none', false))
        .toEqual({ kind: 'switched', resolution: HOMEY_IN_NL, exportPlan: 'none' });
      expect(resolver.refresh(NL, 'price_device', false))
        .toEqual({ kind: 'switched', resolution: POWERHOUR_IN_NL, exportPlan: 'none' });
    });

    it('keeps devices on Power by the Hour\'s prices through a refresh that finds it not running', () => {
      // After a reboot it may still be starting, and moving the devices to
      // Homey Energy would stick: nothing moves them back by itself.
      const resolver = new PriceSchemeResolver(fakeSettings({}), fakeStore(POWERHOUR_IN_NL));

      expect(resolver.refresh(NL, 'none', true)).toEqual({ kind: 'none' });
      expect(resolver.resolve()).toEqual(POWERHOUR_IN_NL);
    });

    it('asks Power by the Hour only when its answer could move the source', () => {
      const unchosen = new PriceSchemeResolver(fakeSettings({}), fakeStore());
      expect(unchosen.readsPowerhour()).toBe(true);
      unchosen.refresh(NO, 'unread', false);
      expect(unchosen.readsPowerhour()).toBe(false);

      const chosen = new PriceSchemeResolver(fakeSettings({ [PRICE_SCHEME]: 'homey' }), fakeStore());
      expect(chosen.readsPowerhour()).toBe(false);
    });

    it('keeps whichever source is in force through an unanswered read', () => {
      const onPowerhour = new PriceSchemeResolver(fakeSettings({}), fakeStore(POWERHOUR_IN_NL));
      expect(onPowerhour.refresh(NL, 'unread', false)).toEqual({ kind: 'none' });
      expect(onPowerhour.resolve()).toEqual(POWERHOUR_IN_NL);

      const onHomey = new PriceSchemeResolver(fakeSettings({}), fakeStore(HOMEY_IN_NL));
      expect(onHomey.refresh(NL, 'unread', false)).toEqual({ kind: 'none' });
      expect(onHomey.resolve()).toEqual(HOMEY_IN_NL);
    });

    it('leaves a hub in Norway and a chosen source alone', () => {
      const inNorway = new PriceSchemeResolver(fakeSettings({}), fakeStore());
      expect(inNorway.refresh(NO, 'price_device', false)).toEqual({ kind: 'none' });

      const chosen = new PriceSchemeResolver(fakeSettings({ [PRICE_SCHEME]: 'homey' }), fakeStore());
      expect(chosen.refresh(NL, 'price_device', false)).toEqual({ kind: 'none' });
      expect(chosen.resolve()).toEqual({ scheme: 'homey', basis: { kind: 'chosen' } });
    });
  });
});
