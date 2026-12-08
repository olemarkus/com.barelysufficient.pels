import {
  CAPACITY_TARIFF, EXPORT_PRICE_ENABLED, EXPORT_SPOT_FACTOR, PRICE_MIN_DIFF_ORE, PRICE_SCHEME,
} from '../../shared-domain/src/settings/settingsKeys.ts';
import type { PriceSchemeSetting } from '../../contracts/src/settingsUi/prices.ts';
import type { PriceConfigState } from '../src/ui/priceConfigTypes.ts';
import { createPriceSourceChangeHandler } from '../src/ui/priceSourceChange.ts';

const { getSetting, getSettingFresh, setSetting, showToastError } = vi.hoisted(() => ({
  getSetting: vi.fn(),
  getSettingFresh: vi.fn(),
  setSetting: vi.fn(),
  showToastError: vi.fn(),
}));

vi.mock('../src/ui/homey.ts', () => ({
  getSetting, getSettingFresh, setSetting, invalidateApiCache: vi.fn(), invalidateSettingCache: vi.fn(),
}));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/ui/toast.ts', () => ({ showToast: vi.fn().mockResolvedValue(undefined), showToastError }));

const peakTarget = {
  kind: 'peakHours',
  peakLimitKw: 3,
};

const controller = (initialSource: PriceSchemeSetting = 'sweden') => {
  let config = {
    priceScheme: initialSource, exportPriceEnabled: true, exportSpotFactor: 10, exportFixed: 0.25, minDiffOre: 0.2,
  } as PriceConfigState;
  const settings = new Map<string, unknown>([
    [PRICE_SCHEME, initialSource],
    [CAPACITY_TARIFF, initialSource === 'sweden' ? peakTarget : { kind: 'none' }],
    [EXPORT_PRICE_ENABLED, config.exportPriceEnabled],
    [EXPORT_SPOT_FACTOR, config.exportSpotFactor],
    [PRICE_MIN_DIFF_ORE, config.minDiffOre],
  ]);
  getSetting.mockImplementation(async (key: string) => settings.get(key));
  getSettingFresh.mockImplementation(async (key: string) => settings.get(key));
  setSetting.mockImplementation(async (key: string, value: unknown) => { settings.set(key, value); });
  const refresh = vi.fn().mockResolvedValue(undefined);
  const change = createPriceSourceChangeHandler({
    readConfig: () => config,
    patchConfig: (patch) => { config = { ...config, ...patch }; },
    readPrices: () => null,
    savePriceSettings: vi.fn().mockResolvedValue(undefined),
    refresh,
    repaint: vi.fn(),
    askForSuggestion: vi.fn().mockResolvedValue(undefined),
  });
  const dialog = document.createElement('div');
  dialog.id = 'sweden-price-source-confirm';
  const control = Object.assign(dialog, {
    open: false,
    returnValue: '',
    show: () => {
      control.returnValue = 'confirm';
      control.dispatchEvent(new Event('close'));
    },
  });
  document.body.replaceChildren(dialog);
  return { change, settings, refresh, shownSource: () => config.priceScheme };
};

beforeEach(() => vi.resetAllMocks());

describe('price source changes', () => {
  it('settles price amounts before committing departure from Sweden and refreshes both source owners', async () => {
    const { change, refresh, settings } = controller();
    await change('homey');
    expect(setSetting.mock.calls).toEqual([
      [EXPORT_PRICE_ENABLED, false], [PRICE_MIN_DIFF_ORE, 0], [CAPACITY_TARIFF, { kind: 'none' }], [PRICE_SCHEME, 'homey'],
    ]);
    expect(refresh).toHaveBeenCalledWith('sweden', 'homey');
    expect(settings.get(PRICE_SCHEME)).toBe('homey');
  });

  it('retains the Swedish source and target when an amount save fails before departure', async () => {
    const { change, settings, refresh, shownSource } = controller();
    setSetting.mockImplementationOnce(async () => { throw new Error('write failed'); });
    await change('homey');
    expect(setSetting).not.toHaveBeenCalledWith(PRICE_SCHEME, 'homey');
    expect(getSettingFresh).not.toHaveBeenCalledWith(PRICE_SCHEME);
    expect(settings.get(CAPACITY_TARIFF)).toEqual(peakTarget);
    expect(settings.get(EXPORT_PRICE_ENABLED)).toBe(true);
    expect(shownSource()).toBe('sweden');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('restores price amounts and the target when the scheme write fails', async () => {
    const { change, settings, shownSource } = controller();
    setSetting.mockImplementation(async (key: string, value: unknown) => {
      if (key === PRICE_SCHEME) throw new Error('write failed');
      settings.set(key, value);
    });
    await change('homey');
    expect(settings.get(CAPACITY_TARIFF)).toEqual(peakTarget);
    expect(settings.get(EXPORT_PRICE_ENABLED)).toBe(true);
    expect(settings.get(PRICE_MIN_DIFF_ORE)).toBe(0.2);
    expect(shownSource()).toBe('sweden');
  });

  it('keeps the new source and settled amounts when the scheme write lands before the bridge fails', async () => {
    const { change, settings, shownSource, refresh } = controller();
    setSetting.mockImplementation(async (key: string, value: unknown) => {
      settings.set(key, value);
      if (key === PRICE_SCHEME) throw new Error('bridge disconnected after saving');
    });
    await change('homey');
    expect(getSettingFresh).toHaveBeenCalledWith(PRICE_SCHEME);
    expect(settings.get(PRICE_SCHEME)).toBe('homey');
    expect(settings.get(CAPACITY_TARIFF)).toEqual({ kind: 'none' });
    expect(settings.get(EXPORT_PRICE_ENABLED)).toBe(false);
    expect(settings.get(PRICE_MIN_DIFF_ORE)).toBe(0);
    expect(shownSource()).toBe('homey');
    expect(refresh).toHaveBeenCalledWith('sweden', 'homey');
    expect(showToastError).not.toHaveBeenCalled();
  });

  it('keeps the saved source when the post-save refresh fails', async () => {
    const { change, settings, shownSource, refresh } = controller();
    refresh.mockRejectedValueOnce(new Error('read failed'));
    await change('homey');
    expect(settings.get(PRICE_SCHEME)).toBe('homey');
    expect(settings.get(CAPACITY_TARIFF)).toEqual({ kind: 'none' });
    expect(shownSource()).toBe('homey');
    expect(showToastError).toHaveBeenCalledWith(expect.any(Error), expect.stringContaining('Price source saved'));
  });

  it('serializes consecutive source changes against the current saved source', async () => {
    const { change, settings, refresh, shownSource } = controller('norway');
    await Promise.all([change('homey'), change('powerhour')]);
    expect(settings.get(EXPORT_PRICE_ENABLED)).toBe(false);
    expect(refresh.mock.calls).toEqual([['norway', 'homey'], ['homey', 'powerhour']]);
    expect(shownSource()).toBe('powerhour');
  });
});
