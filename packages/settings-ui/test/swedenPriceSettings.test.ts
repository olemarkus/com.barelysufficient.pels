import { SWEDEN_TARIFF } from '../../shared-domain/src/settings/settingsKeys.ts';
import { SwedenPriceSettings } from '../src/ui/swedenPriceSettings.ts';

const { setSetting, loadDirectory } = vi.hoisted(() => ({
  setSetting: vi.fn().mockResolvedValue(undefined),
  loadDirectory: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/ui/homey.ts', () => ({ setSetting, invalidateApiCache: vi.fn() }));
vi.mock('../src/ui/toast.ts', () => ({
  showToast: vi.fn().mockResolvedValue(undefined), showToastError: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/ui/setupJourneyState.ts', () => ({ trackSetupSave: (_key: string, write: () => Promise<void>) => write() }));
vi.mock('../src/ui/setupPathFacts.ts', () => ({ publishSwedishCatalogueUnavailable: vi.fn() }));
vi.mock('../src/ui/capacityTariffDiscovery.ts', () => ({
  CapacityTariffDiscovery: class {
    directory = { state: 'idle' };
    company = {
      organization: '556379-2729',
      read: { state: 'ready', value: { tariffs: [{ tariffName: 'Another tariff', hasPeakHours: true }] } },
    };
    loadDirectory = loadDirectory;
    loadCompany = vi.fn().mockResolvedValue(undefined);
    suspend = vi.fn();
  },
}));

const unset = { priceArea: null, tariff: null, providerSurcharge: 0, status: { kind: 'area_missing' } } as const;
const tariff = { companyOrgNo: '556379-2729', tariffName: 'Synthetic energy charges' };

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('SwedenPriceSettings', () => {
  beforeEach(() => {
    setSetting.mockClear();
    loadDirectory.mockClear();
  });

  it('looks up grid companies only once the grid tariff is included, and saves spot-only when it is turned off', async () => {
    const settings = new SwedenPriceSettings(vi.fn(), vi.fn().mockResolvedValue(undefined));
    const spotOnly = { ...unset, priceArea: 'SE3', status: { kind: 'ready' } } as const;
    settings.update(true, spotOnly);
    expect(settings.props({ kind: 'none' }).includesTariff).toBe(false);
    expect(loadDirectory).not.toHaveBeenCalled();

    settings.props({ kind: 'none' }).onIncludeTariff(true);
    expect(settings.props({ kind: 'none' }).includesTariff).toBe(true);
    expect(loadDirectory).toHaveBeenCalledTimes(1);
    settings.props({ kind: 'none' }).onIncludeTariff(false);
    expect(setSetting).not.toHaveBeenCalled();

    settings.update(true, { ...spotOnly, tariff });
    expect(settings.props({ kind: 'none' }).includesTariff).toBe(true);
    settings.props({ kind: 'none' }).onIncludeTariff(false);
    await flush();
    expect(setSetting.mock.calls).toEqual([[SWEDEN_TARIFF, false]]);
  });

  it('changes only the tariff when another one is chosen, so the peak hours target stays saved', async () => {
    const settings = new SwedenPriceSettings(vi.fn(), vi.fn().mockResolvedValue(undefined));
    settings.update(true, { ...unset, priceArea: 'SE3', tariff, status: { kind: 'ready' } });
    settings.props({ kind: 'none' }).onTariff('Another tariff');
    await flush();
    expect(setSetting.mock.calls).toEqual([
      [SWEDEN_TARIFF, { companyOrgNo: tariff.companyOrgNo, tariffName: 'Another tariff' }],
    ]);
  });
});
