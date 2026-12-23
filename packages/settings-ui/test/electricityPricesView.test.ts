import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'preact/test-utils';
import {
  renderElectricityPricesView,
  type ElectricityPricesHandlers,
  type ElectricityPricesViewProps,
} from '../src/ui/views/ElectricityPricesView.tsx';
import type { HomeyStatus, PowerhourStatus, PriceConfigState } from '../src/ui/priceConfigTypes.ts';
import { resolveLiveSummarySignals, type LiveSummarySignals } from '../src/ui/livePriceSignals.ts';
import type { PriceLevelSummaryRead } from '../../contracts/src/settingsUi/prices.ts';
import type { PowerhourSourceUiStatus } from '../../contracts/src/settingsUi/prices.ts';

const buildConfig = (overrides: Partial<PriceConfigState> = {}): PriceConfigState => ({
  optimizationEnabled: true,
  thresholdPercent: 20,
  minDiffOre: 5,
  priceScheme: 'norway',
  norwayPriceModel: 'stromstotte',
  priceArea: 'NO1',
  providerSurcharge: 0,
  countyCode: '03',
  organizationNumber: '123',
  tariffGroup: 'Husholdning',
  flowStatus: null,
  homeyStatus: null,
  powerhourStatus: null,
  powerhourDeviceId: null,
  currentPriceLevel: null,
  liveSummary: { lastFetchedShort: null, exportText: null, priceText: null, breakdownText: null, gridTariffMissing: false },
  exportPriceEnabled: false,
  exportPriceSource: 'manual',
  exportSpotFactor: 0,
  exportFixed: 0,
  pvForecastSource: 'auto',
  pvForecastStatus: { kind: 'unknown' },
  priceSetup: { state: 'unavailable' },
  priceLevelSummary: { state: 'unavailable' },
  priceSetupStatus: { state: 'unavailable' },
  priceSetupSuggestion: { gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'none' } },
  ...overrides,
});

const buildHandlers = (overrides: Partial<ElectricityPricesHandlers> = {}): ElectricityPricesHandlers => ({
  onSchemeChange: vi.fn(),
  onKeepSource: vi.fn(),
  onNorwayModelChange: vi.fn(),
  onPriceAreaChange: vi.fn(),
  onProviderSurchargeChange: vi.fn(),
  onThresholdChange: vi.fn(),
  onMinDiffChange: vi.fn(),
  onCountyChange: vi.fn(),
  onOrganizationChange: vi.fn(),
  onTariffGroupChange: vi.fn(),
  onUsePriceSetupOffer: vi.fn(),
  onRefreshPrices: vi.fn(),
  onRefreshGridTariff: vi.fn(),
  onExportEnabledChange: vi.fn(),
  onExportSourceChange: vi.fn(),
  onUsePowerhourForExport: vi.fn(),
  onExportSpotFactorChange: vi.fn(),
  onExportFixedChange: vi.fn(),
  onPvForecastSourceChange: vi.fn(),
  onPowerhourDeviceChange: vi.fn(),
  ...overrides,
});

const noKeyAccess: ElectricityPricesViewProps['inverterControl']['keyAccess'] = {
  access: null, busy: false, error: '', onLoad: () => {}, onCheck: () => {},
  onSave: async () => true, onRemove: async () => true,
};

const buildProps = (
  config: Partial<PriceConfigState> = {},
  overrides: Partial<ElectricityPricesViewProps> = {},
): ElectricityPricesViewProps => ({
  showSetupGoals: false,
  inverterControl: { read: null, busy: false, error: '', keyAccess: noKeyAccess, onEnabledChange: () => {}, onRetry: () => {} },
  config: buildConfig(config),
  handlers: buildHandlers(),
  gridCompanyOptions: [
    { name: 'Grid Company', organizationNumber: '123' },
  ],
  sourceAssumption: { kind: 'none' },
  market: { state: 'unavailable' },
  norwayChoices: { kind: 'unknown' },
  priceSetupOffer: { kind: 'none' },
  priceAreaConflict: null,
  showExportSection: false,
  showSolarForecastSection: false,
  ...overrides,
});

const liveSummary = (overrides: Partial<LiveSummarySignals>): LiveSummarySignals => ({
  lastFetchedShort: null,
  exportText: null,
  priceText: null,
  breakdownText: null,
  gridTariffMissing: false,
  ...overrides,
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('ElectricityPricesView', () => {
  it('keeps in-form refresh Material buttons out of submit mode', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);

    renderElectricityPricesView(mount, buildProps());

    const refreshButtons = Array.from(mount.querySelectorAll('form md-outlined-button'))
      .filter((button) => button.textContent?.includes('Refresh'));

    expect(refreshButtons.map((button) => button.textContent?.trim())).toEqual([
      'Refresh tariffs',
      'Refresh prices',
    ]);
    refreshButtons.forEach((button) => {
      expect((button as HTMLElement & { type?: string }).type).toBe('button');
    });
  });

  it('gives the grid-company placeholder a non-empty value so md-select never shows a blank field, and maps it back to empty on change', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);

    const onOrganizationChange = vi.fn();
    renderElectricityPricesView(mount, buildProps(
      { organizationNumber: '' },
      { handlers: buildHandlers({ onOrganizationChange }) },
    ));

    const gridSelect = mount.querySelector(
      'md-filled-select[aria-labelledby="electricity-prices-grid-company-label"]',
    ) as (HTMLElement & { value: string }) | null;
    expect(gridSelect).not.toBeNull();

    // md-select renders nothing in the closed field for an empty value, so the
    // placeholder option must carry a non-empty sentinel value while still
    // reading "Select grid company".
    const placeholderOption = gridSelect?.querySelector('md-select-option') as (HTMLElement & { value: string }) | null;
    expect(placeholderOption?.textContent).toContain('Select grid company');
    expect(placeholderOption?.value).toBeTruthy();
    const sentinel = placeholderOption!.value;

    // Picking the placeholder must surface as an empty organization number, never
    // the internal sentinel; picking a real company passes its value through.
    const fireChange = (value: string) => {
      if (gridSelect) {
        gridSelect.value = value;
        gridSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    fireChange(sentinel);
    expect(onOrganizationChange).toHaveBeenLastCalledWith('');
    fireChange('123');
    expect(onOrganizationChange).toHaveBeenLastCalledWith('123');
  });

  it('renders the canonical price-level chip and last-fetched time in the summary card', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);

    renderElectricityPricesView(mount, buildProps({
      currentPriceLevel: 'expensive',
      liveSummary: liveSummary({ lastFetchedShort: '14:05' }),
    }));

    const summary = mount.querySelector('.electricity-prices-live-summary');
    expect(summary).not.toBeNull();
    const chip = summary?.querySelector('.plan-chip');
    // Canonical "Price high" pair from priceLevelChips.ts, with the warn tone.
    expect(chip?.textContent?.trim()).toBe('Price high');
    expect(chip?.classList.contains('plan-chip--warn')).toBe(true);
    expect(chip?.getAttribute('data-price-level')).toBe('expensive');
    expect(summary?.textContent).toContain('14:05');
  });

  it('stays calm (no chip) for normal price level and shows a dash when never fetched', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);

    renderElectricityPricesView(mount, buildProps({
      currentPriceLevel: 'normal',
      liveSummary: liveSummary({ lastFetchedShort: null }),
    }));

    const summary = mount.querySelector('.electricity-prices-live-summary');
    expect(summary?.querySelector('.plan-chip')).toBeNull();
    expect(summary?.textContent).toContain('Normal');
    expect(summary?.textContent).toContain('—');
  });

  it('adds the export-price row for a prosumer, with no solar note on the import-price level', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);

    renderElectricityPricesView(mount, buildProps({
      currentPriceLevel: 'cheap',
      exportPriceEnabled: true,
      liveSummary: liveSummary({
        lastFetchedShort: '14:05',
        exportText: '0.34 kr/kWh',
      }),
    }));

    const summary = mount.querySelector('.electricity-prices-live-summary');
    expect(summary?.textContent).toContain('Export price');
    expect(summary?.textContent).toContain('0.34 kr/kWh');
    expect(summary?.textContent).not.toContain('using your solar');
  });

  it('stays byte-identical for a non-prosumer: no export row', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);

    renderElectricityPricesView(mount, buildProps({
      currentPriceLevel: 'cheap',
      liveSummary: liveSummary({ lastFetchedShort: '14:05' }),
    }));

    const summary = mount.querySelector('.electricity-prices-live-summary');
    expect(summary?.textContent).not.toContain('Export price');
  });

  it('shows "Awaiting prices" (not "Normal") for the unknown level before prices arrive', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);

    renderElectricityPricesView(mount, buildProps({
      currentPriceLevel: 'unknown',
      liveSummary: liveSummary({ lastFetchedShort: null }),
    }));

    const summary = mount.querySelector('.electricity-prices-live-summary');
    expect(summary?.querySelector('.plan-chip')).toBeNull();
    expect(summary?.textContent).toContain('Awaiting prices');
    expect(summary?.textContent).not.toContain('Normal');
  });

  describe('export price section', () => {
    const mountView = (
      config: Partial<PriceConfigState>,
      overrides: Partial<ElectricityPricesViewProps> = { showExportSection: true },
    ) => {
      const mount = document.createElement('div');
      document.body.appendChild(mount);
      renderElectricityPricesView(mount, buildProps(config, overrides));
      return mount;
    };

    it('renders no export section when the prosumer gate is off', () => {
      const mount = mountView({}, { showExportSection: false });
      expect(mount.querySelector('#electricity-prices-export-section')).toBeNull();
    });

    it('offers no export source choice where the price source publishes no feed-in price', () => {
      // Only Homey Energy and Power by the Hour publish one, so anywhere else
      // the owner's own amounts are the only source and a selector would be a
      // choice with one answer.
      const mount = mountView({
        exportPriceEnabled: true,
        priceScheme: 'norway',
      });
      expect(mount.querySelector('#electricity-prices-export-source')).toBeNull();
      expect(mount.querySelector('#electricity-prices-export-fixed')).not.toBeNull();
    });

    it('lets a Homey Energy home choose where the export price comes from', () => {
      const mount = mountView({
        exportPriceEnabled: true,
        priceScheme: 'homey',
        exportPriceSource: 'manual',
      });
      const select = mount.querySelector('#electricity-prices-export-source');
      expect(select).not.toBeNull();
      // Still on the owner's own amounts, so the fields stay.
      expect(mount.querySelector('#electricity-prices-export-fixed')).not.toBeNull();
    });

    it("replaces the amount fields once Homey's terms are the source", () => {
      const mount = mountView({
        exportPriceEnabled: true,
        priceScheme: 'homey',
        exportPriceSource: 'homey_energy',
      });
      // Nothing to type: the price comes from Homey, and leaving dead fields on
      // screen would invite the owner to enter amounts PELS would not use.
      expect(mount.querySelector('#electricity-prices-export-fixed')).toBeNull();
      expect(mount.querySelector('#electricity-prices-export-spot-factor')).toBeNull();
      expect(mount.textContent).toContain('feed-in price set up in Homey');
    });

    it('lets a Power by the Hour home take the app’s feed-in price instead of the amounts', () => {
      const mount = mountView({
        exportPriceEnabled: true,
        priceScheme: 'powerhour',
        exportPriceSource: 'power_by_the_hour',
      });
      const select = mount.querySelector('#electricity-prices-export-source') as HTMLElement & { value: string };
      expect(select.value).toBe('power_by_the_hour');
      expect(mount.querySelector('#electricity-prices-export-fixed')).toBeNull();
      expect(mount.textContent).toContain('feed-in price Power by the Hour publishes');
    });

    it('reads another source’s stored choice as the owner’s amounts', () => {
      // Chosen on Homey Energy, then the home moved to Power by the Hour: the
      // runtime prices from the amounts, so the selector must say so too.
      const mount = mountView({
        exportPriceEnabled: true,
        priceScheme: 'powerhour',
        exportPriceSource: 'homey_energy',
      });
      const select = mount.querySelector('#electricity-prices-export-source') as HTMLElement & { value: string };
      expect(select.value).toBe('manual');
      expect(mount.querySelector('#electricity-prices-export-fixed')).not.toBeNull();
    });

    describe('with Power by the Hour installed on Homey Energy', () => {
      const POWERHOUR_READY = {
        priceScheme: 'homey' as const,
        priceSetupSuggestion: {
          gridCompany: { kind: 'none' as const }, priceArea: { kind: 'none' as const },
          powerhour: { kind: 'has_price_device' as const },
        },
      };

      it('offers its market-following export price while export is off, and switches in one tap', () => {
        const onUsePowerhourForExport = vi.fn();
        const mount = document.createElement('div');
        document.body.appendChild(mount);
        renderElectricityPricesView(mount, buildProps(
          { ...POWERHOUR_READY, exportPriceEnabled: false },
          { showExportSection: true, handlers: buildHandlers({ onUsePowerhourForExport }) },
        ));
        expect(mount.querySelector('#electricity-prices-export-powerhour')?.textContent)
          .toContain('export price that follows the market price');
        const button = [...mount.querySelectorAll('md-outlined-button')]
          .find((entry) => entry.textContent?.includes('Use for import and export')) as HTMLElement;
        expect(button.getAttribute('aria-label')).toBe('Use Power by the Hour for import and export');
        button.click();
        expect(onUsePowerhourForExport).toHaveBeenCalledTimes(1);
      });

      it('points the disabled share of spot price at it instead of the Norway source', () => {
        const mount = mountView({ ...POWERHOUR_READY, exportPriceEnabled: true, exportPriceSource: 'manual' });
        expect(mount.querySelector('#electricity-prices-export-powerhour')).not.toBeNull();
        expect(mount.textContent).toContain('Needs a spot price. For an export price that follows the market price, '
          + 'use Power by the Hour above.');
        expect(mount.textContent).not.toContain('only the Norway price source');
      });

      it('leaves a home on Homey Energy\'s own export terms alone: they may already follow the market', () => {
        const mount = mountView({ ...POWERHOUR_READY, exportPriceEnabled: true, exportPriceSource: 'homey_energy' });
        expect(mount.querySelector('#electricity-prices-export-powerhour')).toBeNull();
      });

      it('is not offered without a price device in Power by the Hour', () => {
        const mount = mountView({ priceScheme: 'homey', exportPriceEnabled: false });
        expect(mount.querySelector('#electricity-prices-export-powerhour')).toBeNull();
      });
    });

    it('shows only the toggle while export pricing is off', () => {
      const mount = mountView({ exportPriceEnabled: false });
      const section = mount.querySelector('#electricity-prices-export-section');
      expect(section).not.toBeNull();
      expect(section?.querySelector('#electricity-prices-export-enabled')).not.toBeNull();
      // Fields stay structurally absent (not CSS-hidden) until the toggle is on.
      expect(section?.querySelector('#electricity-prices-export-spot-factor')).toBeNull();
      expect(section?.querySelector('#electricity-prices-export-fixed')).toBeNull();
    });

    it('reveals both fields with Norwegian units when enabled on the norway scheme', () => {
      const mount = mountView({
        exportPriceEnabled: true,
        exportSpotFactor: 90,
        exportFixed: -5,
        priceScheme: 'norway',
      });
      const factor = mount.querySelector('#electricity-prices-export-spot-factor') as (HTMLElement & { value: string; disabled?: boolean }) | null;
      const fixed = mount.querySelector('#electricity-prices-export-fixed') as (HTMLElement & { value: string }) | null;
      expect(factor?.value).toBe('90');
      expect(Boolean(factor?.disabled)).toBe(false);
      expect(fixed?.value).toBe('-5');
      // Bare label + unit suffix + VAT basis in the hint (control-grammar unit sweep).
      expect(mount.textContent).toContain('Fixed amount');
      expect(mount.textContent).not.toContain('Fixed amount (øre/kWh, incl. VAT)');
      expect(fixed?.getAttribute('suffix-text')).toBe('øre/kWh');
      expect(mount.textContent).toContain('Added for every exported kWh, incl. VAT');
      expect(mount.textContent).not.toContain('Needs a spot price');
      // The hint states the VAT-inclusive basis and the raw-spot conversion
      // recipe (a raw-spot contract enters 80, not 100).
      expect(mount.textContent).toContain('Share of the hourly spot price (incl. VAT)');
      expect(mount.textContent).toContain('If your contract pays the raw spot price, enter 80');
    });

    it('disables a settled spot-price share (0) with the fixed-only note on flow/homey schemes', () => {
      const mount = mountView({
        exportPriceEnabled: true,
        exportSpotFactor: 0,
        priceScheme: 'flow',
      });
      const factor = mount.querySelector('#electricity-prices-export-spot-factor') as (HTMLElement & { value: string; disabled?: boolean }) | null;
      expect(factor?.value).toBe('0');
      expect(Boolean(factor?.disabled)).toBe(true);
      expect(mount.textContent).toContain('Needs a spot price');
      expect(mount.textContent).toContain('Only the fixed amount applies');
      expect(mount.textContent).not.toContain('Set the share to 0');
      // External schemes drop the Norwegian unit from the fixed-amount label.
      expect(mount.textContent).toContain('Fixed amount');
      expect(mount.textContent).not.toContain('Fixed amount (øre/kWh, incl. VAT)');
    });

    it('surfaces a stored non-zero share on a spot-less scheme as editable with the repair note', () => {
      // A stale spot-linked share (CLI-set, or a failed normalization write)
      // yields NO export price at all — the field must show the real value,
      // stay editable so the user can zero it, and name the repair, never
      // pretend a working 0.
      const mount = mountView({
        exportPriceEnabled: true,
        exportSpotFactor: 90,
        priceScheme: 'flow',
      });
      const factor = mount.querySelector('#electricity-prices-export-spot-factor') as (HTMLElement & { value: string; disabled?: boolean }) | null;
      expect(factor?.value).toBe('90');
      expect(Boolean(factor?.disabled)).toBe(false);
      expect(mount.textContent).toContain('Needs a spot price');
      expect(mount.textContent).toContain('Set the share to 0 to use the fixed amount only');
      expect(mount.textContent).not.toContain('Only the fixed amount applies.');
    });

    it('routes toggle and field changes through the handlers', () => {
      const onExportEnabledChange = vi.fn();
      const onExportSpotFactorChange = vi.fn();
      const onExportFixedChange = vi.fn();
      const mount = mountView({ exportPriceEnabled: true }, {
        showExportSection: true,
        handlers: buildHandlers({ onExportEnabledChange, onExportSpotFactorChange, onExportFixedChange }),
      });

      const toggle = mount.querySelector('#electricity-prices-export-enabled') as (HTMLElement & { selected: boolean }) | null;
      expect(toggle).not.toBeNull();
      toggle!.selected = false;
      toggle!.dispatchEvent(new Event('change', { bubbles: true }));
      expect(onExportEnabledChange).toHaveBeenLastCalledWith(false);

      const fireChange = (selector: string, value: string) => {
        const field = mount.querySelector(selector) as (HTMLElement & { value: string });
        field.value = value;
        field.dispatchEvent(new Event('change', { bubbles: true }));
      };
      // Numeric handlers also receive the field element (the snap-back seam).
      fireChange('#electricity-prices-export-spot-factor', '85');
      expect(onExportSpotFactorChange).toHaveBeenLastCalledWith(85, expect.anything());
      fireChange('#electricity-prices-export-fixed', '-2.5');
      expect(onExportFixedChange).toHaveBeenLastCalledWith(-2.5, expect.anything());
      // Non-finite input never reaches the handler (boundary gate).
      fireChange('#electricity-prices-export-fixed', 'junk');
      expect(onExportFixedChange).toHaveBeenCalledTimes(1);
    });
  });

  describe('solar forecast section', () => {
    const mountView = (
      config: Partial<PriceConfigState>,
      overrides: Partial<ElectricityPricesViewProps> = { showSolarForecastSection: true },
    ) => {
      const mount = document.createElement('div');
      document.body.appendChild(mount);
      renderElectricityPricesView(mount, buildProps(config, overrides));
      return mount;
    };

    it('stays hidden for a non-solar home on the default source', () => {
      const mount = mountView({}, {});
      expect(mount.textContent).not.toContain('Solar forecast');
    });

    it('renders the three source choices when shown', () => {
      const mount = mountView({});
      expect(mount.textContent).toContain('Solar forecast');
      const select = mount.querySelector('#solar-forecast-source-select') as (HTMLElement & { value: string }) | null;
      expect(select?.value).toBe('auto');
      const options = Array.from(select?.querySelectorAll('md-select-option') ?? [])
        .map((option) => (option as HTMLElement & { value: string }).value);
      expect(options).toEqual(['auto', 'homey_energy', 'learned']);
    });

    it('says which forecast is in use, from the runtime provenance', () => {
      const homey = mountView({
        pvForecastStatus: { kind: 'selected', activeSource: 'homey_energy', homeyForecastAvailable: true, learnedForecastAvailable: false },
      });
      expect(homey.textContent).toContain('Using Homey\u2019s solar forecast.');

      const learned = mountView({
        pvForecastStatus: { kind: 'selected', activeSource: 'learned', homeyForecastAvailable: false, learnedForecastAvailable: true },
      });
      expect(learned.textContent).toContain('Using the forecast PELS learns from your solar production.');
    });

    it('states honestly that a pinned Homey source has no forecast yet, and names the way out', () => {
      const mount = mountView({
        pvForecastSource: 'homey_energy',
        pvForecastStatus: { kind: 'selected', activeSource: 'homey_energy', homeyForecastAvailable: false, learnedForecastAvailable: true },
      });
      expect(mount.textContent).toContain('Homey has no solar forecast yet, so planning runs without one.');
      expect(mount.textContent).toContain('Switch to Automatic to use the forecast PELS learns from your solar production.');
    });

    it('says so while the learned model is still learning (no forecast from either source)', () => {
      const mount = mountView({
        pvForecastStatus: { kind: 'selected', activeSource: 'learned', homeyForecastAvailable: false, learnedForecastAvailable: false },
      });
      expect(mount.textContent).toContain(
        'PELS is still learning your solar production, so planning runs without a forecast yet.',
      );
    });

    it('says nothing about the active source before the runtime reports', () => {
      const mount = mountView({ pvForecastStatus: { kind: 'unknown' } });
      expect(mount.textContent).not.toContain('Using ');
      expect(mount.textContent).not.toContain('no solar forecast yet');
    });

    it('routes a source change through the handler', () => {
      const onPvForecastSourceChange = vi.fn();
      const mount = mountView({}, {
        showSolarForecastSection: true,
        handlers: buildHandlers({ onPvForecastSourceChange }),
      });
      const select = mount.querySelector('#solar-forecast-source-select') as (HTMLElement & { value: string });
      select.value = 'homey_energy';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      expect(onPvForecastSourceChange).toHaveBeenLastCalledWith('homey_energy');
    });
  });

  it('hides the last-fetched timestamp while awaiting prices (no fetched-vs-awaiting contradiction)', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);

    // Post-midnight / partial-fetch window: a fetch completed (06:31) but no
    // price covers the current hour, so the level is unknown. The card must not
    // claim "Last fetched 06:31" next to "Awaiting prices".
    renderElectricityPricesView(mount, buildProps({
      currentPriceLevel: 'unknown',
      liveSummary: liveSummary({ lastFetchedShort: '06:31' }),
    }));

    const summary = mount.querySelector('.electricity-prices-live-summary');
    expect(summary?.textContent).toContain('Awaiting prices');
    expect(summary?.textContent).not.toContain('06:31');
    expect(summary?.textContent).not.toContain('Last fetched');
  });
  describe('Homey price setup status', () => {
    const homeyStatusWith = (issue: NonNullable<HomeyStatus['priceSetupIssue']>) => ({
      hasPrices: true,
      currency: 'NOK',
      currencyTone: 'ok' as const,
      today: { text: 'Loaded', tone: 'ok' as const },
      tomorrow: { text: 'Loaded', tone: 'ok' as const },
      priceSetupIssue: issue,
    });

    it('says why prices are paused when the formula cannot be used', () => {
      // Without this the owner sees empty prices and no reason anywhere.
      const mount = document.createElement('div');
      document.body.appendChild(mount);
      renderElectricityPricesView(mount, buildProps({
        priceScheme: 'homey',
        homeyStatus: homeyStatusWith({
          value: { text: 'Not usable', tone: 'warn' },
          detail: 'Your price setup in Homey uses something PELS can’t work out (max(x, 0)).',
        }),
      }));

      expect(mount.textContent).toContain('Not usable');
      expect(mount.querySelector('#electricity-prices-setup-issue')?.textContent)
        .toContain('can’t work out');
    });

    it('stays quiet when the prices are working', () => {
      const mount = document.createElement('div');
      document.body.appendChild(mount);
      renderElectricityPricesView(mount, buildProps({
        priceScheme: 'homey',
        homeyStatus: {
          hasPrices: true,
          currency: 'NOK',
          currencyTone: 'ok',
          today: { text: 'Loaded', tone: 'ok' },
          tomorrow: { text: 'Loaded', tone: 'ok' },
          priceSetupIssue: null,
        },
      }));

      expect(mount.querySelector('#electricity-prices-setup-issue')).toBeNull();
      expect(mount.textContent).not.toContain('Price setup');
    });
  });
});

const powerhourDevice = (deviceId: string, name: string) => ({
  deviceId,
  deviceName: name,
  priceIntervalMinutes: 60,
  biddingZone: '10YNO-2--------T',
});

const powerhourStatus = (
  source: PowerhourSourceUiStatus,
  hasStoredDays = true,
): PowerhourStatus => ({
  source,
  currency: '\u20ac',
  currencyTone: 'ok',
  today: { text: '12/24 hours, updated 1 min ago', tone: 'ok' },
  tomorrow: { text: 'No data received', tone: 'warn' },
  hasStoredDays,
});

const renderPowerhour = (
  source: PowerhourSourceUiStatus,
  hasStoredDays = true,
  powerhourDeviceId: string | null = null,
) => {
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  renderElectricityPricesView(mount, buildProps({
    priceScheme: 'powerhour',
    powerhourStatus: powerhourStatus(source, hasStoredDays),
    powerhourDeviceId,
  }));
  return mount;
};

describe('ElectricityPricesView, Power by the Hour source', () => {
  it('offers the source, and tells the flow source apart from it', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps());

    const labels = [...mount.querySelectorAll('#price-source-select md-select-option')]
      .map((option) => option.textContent?.trim());
    expect(labels).toContain('Power by the Hour (app)');
    // The flow option used to be the only place that name appeared; with a
    // direct source beside it, two options reading "Power by the Hour" would
    // be a coin toss for the owner.
    expect(labels).not.toContain('Flow (Power by the Hour)');
  });

  it('names the device in force and what it costs to read', () => {
    const only = powerhourDevice('no2', 'NO_Norway_2');
    const mount = renderPowerhour({ kind: 'reading', selected: only, devices: [only] });

    expect(mount.textContent).toContain('NO_Norway_2');
    expect(mount.textContent).toContain('12/24 hours');
  });

  // A failed read is a no-op, so PELS is still planning against these prices —
  // hiding them would leave the owner unable to tell whether tonight is priced.
  it('keeps showing the stored days while the source is unavailable', () => {
    const mount = renderPowerhour({ kind: 'app_unavailable' });
    expect(mount.textContent).toContain('12/24 hours');
  });

  // Each unavailable state names the place the fix is, which is never this page.
  it.each([
    [{ kind: 'app_unavailable' } as const, 'No prices from the app'],
    [{ kind: 'not_permitted' } as const, 'No access to the app'],
    [{ kind: 'no_devices' } as const, 'No price devices'],
    [{ kind: 'unknown' } as const, 'Not read yet'],
  ])('explains %o', (source, expected) => {
    const mount = renderPowerhour(source);
    expect(mount.textContent).toContain(expected);
  });

  // ...but with nothing stored there is no claim to make.
  it('shows no day counts when nothing has been stored', () => {
    const mount = renderPowerhour({ kind: 'app_unavailable' }, false);
    expect(mount.textContent).not.toContain('12/24 hours');
  });

  it('asks the owner to choose when the app has several price devices', () => {
    const devices = [powerhourDevice('no1', 'NO_Norway_1'), powerhourDevice('no2', 'NO_Norway_2')];
    const mount = renderPowerhour({ kind: 'device_missing', deviceId: '', devices });

    expect(mount.textContent).toContain('more than one price device');
    const options = [...mount.querySelectorAll('#powerhour-device-select md-select-option')]
      .map((option) => option.textContent?.trim());
    expect(options).toHaveLength(3);
    expect(options).toContain('NO_Norway_1 (hourly prices)');
  });

  // One device is not a choice; a select with a single option is a question the
  // owner cannot answer usefully.
  it('offers no device picker on a home with one price device', () => {
    const only = powerhourDevice('no2', 'NO_Norway_2');
    const mount = renderPowerhour({ kind: 'reading', selected: only, devices: [only] });

    expect(mount.querySelector('#powerhour-device-select')).toBeNull();
    // ...and with no picker, the row is the only place the device is named.
    expect(mount.textContent).toContain('NO_Norway_2');
  });

  // ...but once the chosen device is gone the copy asks them to pick another,
  // and PELS will not adopt the survivor on their behalf — so a picker with one
  // option is the only way that sentence is answerable.
  it('still offers the picker when the chosen device has gone and one is left', () => {
    const survivor = powerhourDevice('no1', 'NO_Norway_1');
    const mount = renderPowerhour({ kind: 'device_missing', deviceId: 'no2', devices: [survivor] });

    expect(mount.querySelector('#powerhour-device-select')).not.toBeNull();
    expect(mount.textContent).toContain('Pick another one below');
    expect(mount.textContent).toContain('Price device is gone');
  });

  // The picker's closed field already reads the name; a status row repeating it
  // is the doubling this page retired once already.
  it('does not name the device twice when the picker renders', () => {
    const devices = [powerhourDevice('no1', 'NO_Norway_1'), powerhourDevice('no2', 'NO_Norway_2')];
    const mount = renderPowerhour({ kind: 'reading', selected: devices[1]!, devices });

    expect(mount.textContent).toContain('Reading prices');
    expect(mount.textContent?.match(/NO_Norway_2 \(hourly prices\)/g) ?? []).toHaveLength(1);
  });

  describe('chosen vs assumed', () => {
    const mountWith = (
      config: Partial<PriceConfigState>,
      overrides: Partial<ElectricityPricesViewProps> = {},
    ) => {
      const mount = document.createElement('div');
      document.body.appendChild(mount);
      renderElectricityPricesView(mount, buildProps(config, overrides));
      return mount;
    };

    const alertHints = (mount: HTMLElement) => (
      Array.from(mount.querySelectorAll('.field__hint--alert')).map((hint) => hint.textContent)
    );

    it('says when PELS picked the source, with a button to keep it', () => {
      const onKeepSource = vi.fn();
      const mount = mountWith({
        priceScheme: 'homey',
        homeyStatus: {
          hasPrices: true,
          currency: 'EUR',
          currencyTone: 'ok',
          today: { text: 'Loaded', tone: 'ok' },
          tomorrow: { text: 'Loaded', tone: 'ok' },
          priceSetupIssue: null,
        },
      }, {
        sourceAssumption: { kind: 'assumed', reason: 'outside_norway' },
        handlers: buildHandlers({ onKeepSource }),
      });

      expect(alertHints(mount)).toEqual([
        'Not chosen yet. Your Homey is outside Norway, so PELS uses Homey Energy.',
      ]);
      const keep = Array.from(mount.querySelectorAll('md-outlined-button'))
        .find((button) => button.textContent === 'Keep Homey Energy') as HTMLElement | undefined;
      keep?.click();
      expect(onKeepSource).toHaveBeenCalledTimes(1);
    });

    describe('with Power by the Hour installed', () => {
      const HOMEY_PRICED = {
        hasPrices: true,
        currency: 'EUR',
        currencyTone: 'ok',
        today: { text: 'Loaded', tone: 'ok' },
        tomorrow: { text: 'Loaded', tone: 'ok' },
        priceSetupIssue: null,
      } as const;
      const suggestion = (kind: 'has_price_device' | 'no_price_device') => ({
        gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind },
      } as const);
      const outsideNorway = { kind: 'assumed', reason: 'outside_norway' } as const;
      const buttonLabels = (mount: HTMLElement) => (
        Array.from(mount.querySelectorAll('md-outlined-button')).map((button) => button.textContent)
      );

      it('names the markups an assumed Power by the Hour prices with', () => {
        const mount = mountWith({ priceScheme: 'powerhour' }, { sourceAssumption: outsideNorway });

        expect(alertHints(mount))
          .toContain('Not chosen yet. PELS uses Power by the Hour, with the markups you set there.');
        expect(buttonLabels(mount)).toContain('Keep Power by the Hour');
      });

      it('says why PELS uses Homey Energy when Power by the Hour has no price device', () => {
        const mount = mountWith({
          priceScheme: 'homey', homeyStatus: HOMEY_PRICED, priceSetupSuggestion: suggestion('no_price_device'),
        }, { sourceAssumption: outsideNorway });

        expect(alertHints(mount))
          .toEqual(['Not chosen yet. Power by the Hour has no price device, so PELS uses Homey Energy.']);
        expect(buttonLabels(mount)).not.toContain('Use Power by the Hour');
      });

      it('offers Power by the Hour next to keeping an assumed Homey Energy', () => {
        const onSchemeChange = vi.fn();
        const mount = mountWith({
          priceScheme: 'homey', homeyStatus: HOMEY_PRICED, priceSetupSuggestion: suggestion('has_price_device'),
        }, { sourceAssumption: outsideNorway, handlers: buildHandlers({ onSchemeChange }) });

        expect(buttonLabels(mount)).toEqual(expect.arrayContaining(['Keep Homey Energy', 'Use Power by the Hour']));
        const use = Array.from(mount.querySelectorAll('md-outlined-button'))
          .find((button) => button.textContent === 'Use Power by the Hour') as HTMLElement | undefined;
        use?.click();
        expect(onSchemeChange).toHaveBeenCalledWith('powerhour');
      });
    });

    it('says PELS could not tell where the Homey is before an owner keeps the Norway source', () => {
      const onKeepSource = vi.fn();
      const mount = mountWith({ priceScheme: 'norway' }, {
        sourceAssumption: { kind: 'assumed', reason: 'location_unknown' },
        handlers: buildHandlers({ onKeepSource }),
      });

      expect(alertHints(mount)).toContain('Not chosen yet. PELS couldn’t tell where your Homey is, so it uses '
        + 'Norway’s prices. Outside Norway, choose where your prices come from above.');
      const use = Array.from(mount.querySelectorAll('md-outlined-button'))
        .find((button) => button.textContent === 'Use Norway') as HTMLElement | undefined;
      use?.click();
      expect(onKeepSource).toHaveBeenCalledTimes(1);
    });

    it('says Homey Energy has no prices, with where to set them up, rather than offering to keep it', () => {
      const mount = mountWith({
        priceScheme: 'homey',
        homeyStatus: {
          hasPrices: false,
          currency: 'Unknown',
          currencyTone: 'warn',
          today: { text: 'No data received', tone: 'warn' },
          tomorrow: { text: 'No data received', tone: 'warn' },
          priceSetupIssue: null,
        },
      }, { sourceAssumption: { kind: 'assumed', reason: 'outside_norway' } });

      expect(alertHints(mount)).toEqual(['Homey Energy has no prices for your Homey.']);
      expect(mount.textContent).toContain('under Energy > Electricity');
      expect(mount.textContent).toContain('No prices');
      expect(mount.textContent).not.toContain('Keep Homey Energy');
    });

    it('marks every Norway setting PELS is assuming, and never claims a grid tariff it leaves out', () => {
      const mount = mountWith({
        organizationNumber: '',
        // The runtime's values, which the hints name: not the page's own copy.
        priceArea: 'NO4',
      }, {
        norwayChoices: {
          kind: 'resolved',
          choices: {
            county: { value: '03', chosen: false },
            pricingModel: { value: 'stromstotte', chosen: false },
            priceArea: { value: 'NO1', chosen: false },
          },
        },
      });

      expect(alertHints(mount)).toEqual([
        'Not chosen yet, so your prices leave out the grid tariff.',
        'Not chosen yet. PELS uses Strømstøtte.',
        'Not chosen yet. PELS uses NO1.',
      ]);
      expect(mount.textContent).toContain('Not chosen yet. Showing grid companies in Oslo.');
      expect(mount.textContent).toContain('plus your grid tariff once you choose a grid company.');
      expect(mount.textContent).not.toContain('combines spot prices, grid tariff');
    });

    it('lets an owner choose the default PELS was assuming', () => {
      // Showing NO1 in the field would leave nothing to pick for an owner in NO1:
      // selecting the value already shown fires no change.
      const onPriceAreaChange = vi.fn();
      const mount = mountWith({}, {
        norwayChoices: {
          kind: 'resolved',
          choices: {
            county: { value: '03', chosen: true },
            pricingModel: { value: 'stromstotte', chosen: true },
            priceArea: { value: 'NO1', chosen: false },
          },
        },
        handlers: buildHandlers({ onPriceAreaChange }),
      });
      const area = mount.querySelector(
        'md-filled-select[aria-labelledby="electricity-prices-price-area-label"]',
      ) as HTMLElement & { value: string };
      expect(area.value).not.toBe('NO1');

      area.value = 'NO1';
      area.dispatchEvent(new Event('change', { bubbles: true }));

      expect(onPriceAreaChange).toHaveBeenCalledWith('NO1');
    });

    it('shows chosen settings as the owner left them', () => {
      const mount = mountWith({});

      expect(alertHints(mount)).toEqual([]);
      expect(mount.textContent).toContain('Where PELS fetches price data.');
      expect(mount.textContent).toContain('combines spot prices, grid tariff');
    });

    it('links to the devices that respond to these prices', () => {
      const mount = mountWith({});

      expect(mount.querySelector('[data-settings-target="price-aware-devices"]')?.textContent?.trim())
        .toBe('Manage price-aware devices →');
    });
  });
});

describe('ElectricityPricesView, suggestion from the hub\'s location', () => {
  it('lists what PELS found and saves it all with one tap', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const onUsePriceSetupOffer = vi.fn();
    const offer = {
      kind: 'grid_company_and_area' as const,
      gridCompany: { organizationNumber: '978631029', name: 'TENSIO TS AS', county: { kind: 'set' as const, code: '50' } },
      priceArea: 'NO3',
    };
    renderElectricityPricesView(mount, buildProps({ organizationNumber: '' }, {
      priceSetupOffer: offer,
      handlers: buildHandlers({ onUsePriceSetupOffer }),
    }));

    const box = mount.querySelector('#electricity-prices-location-suggestion');
    expect(box?.textContent).toContain('TENSIO TS AS');
    expect(box?.textContent).toContain('Trøndelag');
    expect(box?.textContent).toContain('NO3');
    expect(mount.textContent).toContain('based on your Homey’s location');
    expect(mount.textContent).toContain('Price area from Homey Energy.');
    const use = Array.from(mount.querySelectorAll('md-outlined-button'))
      .find((button) => button.textContent === 'Use these') as HTMLElement | undefined;
    use?.click();
    expect(onUsePriceSetupOffer).toHaveBeenCalledWith(offer);
  });

  it('shows nothing without an offer', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps());

    expect(mount.querySelector('#electricity-prices-location-suggestion')).toBeNull();
    expect(mount.textContent).not.toContain('Suggested settings');
  });
});

describe('ElectricityPricesView, price now', () => {
  const render = (config: Partial<PriceConfigState>) => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps(config));
    return mount.querySelector('.electricity-prices-live-summary');
  };

  it('shows the Norway price with the parts it adds up from', () => {
    const summary = render({
      currentPriceLevel: 'normal',
      liveSummary: liveSummary({ priceText: '0.82 kr/kWh', breakdownText: 'Spot 0.50 · grid tariff 0.25 · taxes 0.10' }),
    });

    expect(summary?.textContent).toContain('Price0.82 kr/kWh');
    expect(summary?.querySelector('.electricity-prices-breakdown')?.textContent)
      .toBe('Spot 0.50 · grid tariff 0.25 · taxes 0.10');
    expect(summary?.querySelector('.field__hint--alert')).toBeNull();
  });

  it('says the grid tariff is missing while no grid company is chosen', () => {
    const summary = render({
      organizationNumber: '',
      liveSummary: liveSummary({ priceText: '0.57 kr/kWh', breakdownText: 'Spot 0.47 · taxes 0.10' }),
    });

    expect(summary?.querySelector('.field__hint--alert')?.textContent)
      .toBe('Grid tariff not included. Choose your grid company below.');
  });

  it('calls it the import price beside an export price', () => {
    const summary = render({
      exportPriceEnabled: true,
      liveSummary: liveSummary({ priceText: '0.82 kr/kWh', exportText: '0.34 kr/kWh' }),
    });

    expect(summary?.textContent).toContain('Import price0.82 kr/kWh');
  });

  it.each(['homey', 'powerhour', 'flow'] as const)('shows the current native-period price for %s', (priceScheme) => {
    const summary = render({
      priceScheme,
      liveSummary: liveSummary({ priceText: '0.31 EUR/kWh', breakdownText: null }),
    });

    expect(summary?.textContent).toContain('0.31 EUR/kWh');
    expect(summary?.querySelector('.electricity-prices-breakdown')).toBeNull();
  });
});

describe('ElectricityPricesView, cheap and expensive lines', () => {
  const summary = (overrides: Partial<Extract<PriceLevelSummaryRead, { state: 'ready' }>> = {}): PriceLevelSummaryRead => ({
    state: 'ready',
    lines: { average: 75.3, cheapAtOrBelow: 56.5, expensiveFrom: 94.2 },
    lowest: 68,
    highest: 79,
    hasCheap: false,
    hasExpensive: false,
    priceUnit: 'øre/kWh',
    suggestion: { kind: 'none' },
    ...overrides,
  });

  const render = (priceLevelSummary: PriceLevelSummaryRead, handlers: Parameters<typeof buildHandlers>[0] = {}) => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps({ priceLevelSummary }, { handlers: buildHandlers(handlers) }));
    return mount;
  };

  const button = (mount: HTMLElement, label: string) => Array.from(mount.querySelectorAll('md-outlined-button'))
    .find((candidate) => candidate.textContent === label) as HTMLElement | undefined;

  it('states where the lines are, in the settings page\'s own words', () => {
    const mount = render(summary({ lowest: 40, highest: 120, hasCheap: true, hasExpensive: true }));

    expect(mount.querySelector('#electricity-prices-level-lines')?.textContent)
      .toBe('Cheap at or below 56.50\u00a0øre · expensive from 94.20\u00a0øre');
  });

  it('still states the lines when no price counts as cheap or expensive, and where the prices stay', () => {
    const mount = render(summary());

    expect(mount.querySelector('#electricity-prices-level-lines')?.textContent).toBe(
      'Cheap at or below 56.50\u00a0øre · expensive from 94.20\u00a0øre. '
        + 'No cheap or expensive prices: they stay between 68.00 and 79.00\u00a0øre.',
    );
  });

  it('offers a lower threshold when the threshold keeps the cheapest prices normal', () => {
    const onThresholdChange = vi.fn();
    const mount = render(summary({ suggestion: { kind: 'lower_threshold', percent: 9, cheapUpTo: 68 } }), { onThresholdChange });

    expect(mount.textContent).toContain('At 9 %, the cheapest quarter of these prices, up to 68.00\u00a0øre, counts as cheap.');
    button(mount, 'Use 9 %')?.click();
    expect(onThresholdChange).toHaveBeenCalledWith(9);
  });

  it('offers a lower minimum difference when that keeps the cheapest prices normal', () => {
    // The owner's Norgespris days at 10 % and 10\u00a0øre.
    const onMinDiffChange = vi.fn();
    const onThresholdChange = vi.fn();
    const mount = render(summary({
      lines: { average: 83.17, cheapAtOrBelow: 73.17, expensiveFrom: 93.17 },
      lowest: 73.84,
      highest: 87.84,
      suggestion: { kind: 'lower_min_difference', minDifference: 9, cheapUpTo: 73.84 },
    }), { onMinDiffChange, onThresholdChange });

    expect(mount.querySelector('#electricity-prices-level-lines')?.textContent).toBe(
      'Cheap at or below 73.17\u00a0øre · expensive from 93.17\u00a0øre. '
        + 'No cheap or expensive prices: they stay between 73.84 and 87.84\u00a0øre.',
    );
    expect(mount.textContent).toContain('At 9\u00a0øre, the cheapest quarter of these prices, up to 73.84\u00a0øre, counts as cheap.');
    button(mount, 'Use 9\u00a0øre')?.click();
    expect(onMinDiffChange).toHaveBeenCalledWith(9);
    expect(onThresholdChange).not.toHaveBeenCalled();
  });

  it('states no lines without the read', () => {
    expect(render({ state: 'unavailable' }).querySelector('#electricity-prices-level-lines')).toBeNull();
  });
});

describe('ElectricityPricesView, Homey Energy without prices', () => {
  const noPricesStatus = {
    hasPrices: false,
    currency: 'Unknown',
    currencyTone: 'warn' as const,
    today: { text: 'No data received', tone: 'warn' as const },
    tomorrow: { text: 'No data received', tone: 'warn' as const },
    priceSetupIssue: null,
  };

  it('offers Power by the Hour when it has a price device on this Homey', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const onSchemeChange = vi.fn();
    renderElectricityPricesView(mount, buildProps({
      priceScheme: 'homey',
      homeyStatus: noPricesStatus,
      priceSetupSuggestion: { gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'has_price_device' } },
    }, { handlers: buildHandlers({ onSchemeChange }) }));

    expect(mount.textContent).toContain('Or use Power by the Hour, which already has a price device.');
    const use = Array.from(mount.querySelectorAll('md-outlined-button'))
      .find((button) => button.textContent?.trim() === 'Use Power by the Hour') as HTMLElement | undefined;
    use?.click();
    expect(onSchemeChange).toHaveBeenCalledWith('powerhour');
  });

  it('points to the other sources when Power by the Hour has none', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps({ priceScheme: 'homey', homeyStatus: noPricesStatus }));

    expect(mount.textContent).toContain('You can also supply prices from another source with a Flow.');
    expect(mount.textContent).not.toContain('Use Power by the Hour');
    expect(mount.textContent).not.toContain('Get Power by the Hour');
  });

  it('explains Power by the Hour coverage before offering it when the app is not running', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps({
      priceScheme: 'homey',
      homeyStatus: noPricesStatus,
      priceSetupSuggestion: { gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'app_unavailable' } },
    }));

    expect(mount.textContent).toContain('If Homey Energy covers your country, turn on dynamic prices');
    expect(mount.textContent).toContain('Check that it covers your tariff before adding it.');
    const get = Array.from(mount.querySelectorAll('md-outlined-button'))
      .find((button) => button.textContent?.trim() === 'Get Power by the Hour') as (HTMLElement & { href?: string; target?: string }) | undefined;
    expect(get?.href).toBe('https://homey.app/a/com.gruijter.powerhour');
    expect(get?.target).toBe('_blank');
    expect(mount.textContent).not.toContain('Use Power by the Hour');
  });

  it('gives a Korean home a custom Flow route and a return to device choices without changing its settings', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const onSchemeChange = vi.fn();
    renderElectricityPricesView(mount, buildProps({
      priceScheme: 'homey',
      homeyStatus: noPricesStatus,
      priceSetupSuggestion: { gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'app_unavailable' } },
    }, {
      market: { state: 'resolved', country: 'KR' },
      handlers: buildHandlers({ onSchemeChange }),
      showSetupGoals: true,
    }));

    expect(mount.textContent).toContain('Power by the Hour offers European market prices');
    expect(mount.textContent).toContain('You need to supply the prices for your own contract.');
    const buttons = Array.from(mount.querySelectorAll('md-outlined-button'));
    const flow = buttons.find((button) => button.textContent?.trim() === 'Use Flow prices') as HTMLElement;
    const goals = buttons.find((button) => button.textContent?.trim() === 'Choose what PELS does') as HTMLElement;
    expect(onSchemeChange).not.toHaveBeenCalled();
    goals.click();
    expect(goals.dataset.settingsTarget).toBe('devices');
    expect(goals.dataset.setupJourney).toBe('goals');
    expect(onSchemeChange).not.toHaveBeenCalled();
    flow.click();
    expect(onSchemeChange).toHaveBeenCalledWith('flow');
    expect(mount.querySelector('md-outlined-button[href="https://pels.barelysufficient.org/configuration#settings-electricity-prices"]'))
      .not.toBeNull();
  });

  it('keeps the setup return out of the ordinary prices page', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps({ priceScheme: 'homey', homeyStatus: noPricesStatus }));

    expect(mount.textContent).not.toContain('Choose what PELS does');
  });

  it('asks for a price device when Power by the Hour runs without one', () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps({
      priceScheme: 'homey',
      homeyStatus: noPricesStatus,
      priceSetupSuggestion: { gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'no_price_device' } },
    }));

    expect(mount.textContent).toContain('Add a price device only if it can represent your tariff.');
    expect(mount.textContent).not.toContain('Get Power by the Hour');
  });
});



describe('ElectricityPricesView, source order by hub location', () => {
  it.each([
    [{ state: 'resolved', country: 'NL' }, ['homey', 'powerhour', 'flow', 'norway', 'sweden']],
    [{ state: 'resolved', country: 'NO' }, ['norway', 'homey', 'powerhour', 'flow', 'sweden']],
    [{ state: 'resolved', country: 'SE' }, ['sweden', 'homey', 'powerhour', 'flow', 'norway']],
    [{ state: 'unavailable' }, ['homey', 'powerhour', 'flow', 'norway', 'sweden']],
  ] as const)('orders options for %j without changing the selected source', (market, expected) => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps({ priceScheme: 'flow' }, { market }));
    const select = mount.querySelector('#price-source-select') as HTMLElement & { value: string };
    expect(Array.from(select.querySelectorAll<HTMLElement & { value: string }>('md-select-option')).map((option) => option.value))
      .toEqual(expected);
    expect(select.value).toBe('flow');
  });
});


describe('ElectricityPricesView, focused setup', () => {
  const unchosen: ElectricityPricesViewProps['norwayChoices'] = {
    kind: 'resolved',
    choices: {
      county: { value: '03', chosen: false },
      pricingModel: { value: 'stromstotte', chosen: false },
      priceArea: { value: 'NO1', chosen: false },
    },
  };
  const offer: ElectricityPricesViewProps['priceSetupOffer'] = {
    kind: 'grid_company_and_area',
    gridCompany: { organizationNumber: '978631029', name: 'TENSIO TS AS', county: { kind: 'set', code: '50' } },
    priceArea: 'NO3',
  };
  const mountSetup = (overrides: Partial<ElectricityPricesViewProps> = {}) => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    renderElectricityPricesView(mount, buildProps({
      organizationNumber: '',
      liveSummary: liveSummary({ priceText: '0.85 kr/kWh' }),
    }, {
      showSetupGoals: true,
      sourceAssumption: { kind: 'assumed', reason: 'in_norway' },
      norwayChoices: unchosen,
      priceSetupOffer: offer,
      showExportSection: true,
      showSolarForecastSection: true,
      ...overrides,
    }));
    return mount;
  };

  it('leads with the location offer and keeps price tuning out of setup', () => {
    const onUsePriceSetupOffer = vi.fn();
    const mount = mountSetup({ handlers: buildHandlers({ onUsePriceSetupOffer }) });
    const form = mount.querySelector('form')!;
    const suggestion = form.querySelector('#electricity-prices-location-suggestion')!;
    const source = form.querySelector('#price-source-select')!;
    expect(suggestion.compareDocumentPosition(source) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mount.querySelectorAll('#electricity-prices-location-suggestion')).toHaveLength(1);
    expect(suggestion.textContent).toContain('NO3');
    expect(mount.querySelectorAll('.field__hint--alert')).toHaveLength(0);
    expect(mount.textContent).not.toContain('Not chosen yet');
    expect(mount.querySelector('[aria-labelledby="electricity-prices-provider-surcharge-label"]')).toBeNull();
    expect(mount.querySelector('[data-settings-target="price-aware-devices"]')).toBeNull();
    expect(mount.querySelector('[aria-labelledby="electricity-prices-threshold-label"]')).toBeNull();
    expect(mount.textContent).not.toContain('Export price source');
    expect(mount.textContent).not.toContain('Solar forecast source');
    const use = Array.from(mount.querySelectorAll('md-outlined-button'))
      .find((button) => button.textContent === 'Use these') as HTMLElement;
    use.click();
    expect(onUsePriceSetupOffer).toHaveBeenCalledWith(offer);
  });

  it('shows the conflicting sources in collapsed setup and leaves the area to the selector', async () => {
    const onUsePriceSetupOffer = vi.fn();
    const onPriceAreaChange = vi.fn();
    const gridOnly = { kind: 'grid_company' as const, gridCompany: offer.gridCompany };
    const mount = mountSetup({
      priceSetupOffer: gridOnly,
      priceAreaConflict: { kind: 'conflict', homeyEnergyArea: 'NO1', locationArea: 'NO3' },
      handlers: buildHandlers({ onUsePriceSetupOffer, onPriceAreaChange }),
    });
    const details = mount.querySelector('details')!;
    await act(() => {
      details.open = false;
      details.dispatchEvent(new Event('toggle'));
    });

    const summary = details.querySelector('summary')!;
    expect(details.open).toBe(false);
    expect(summary.textContent).toContain('Homey Energy uses NO1. Your Homey’s location suggests NO3.');
    const use = Array.from(mount.querySelectorAll('md-outlined-button'))
      .find((button) => button.textContent === 'Use these') as HTMLElement;
    use.click();
    expect(onUsePriceSetupOffer).toHaveBeenCalledWith(gridOnly);
    expect(onPriceAreaChange).not.toHaveBeenCalled();

    details.open = true;
    const area = details.querySelector<HTMLElement & { value: string }>(
      'md-filled-select[aria-labelledby="electricity-prices-price-area-label"]',
    )!;
    area.value = 'NO3';
    area.dispatchEvent(new Event('change', { bubbles: true }));
    expect(onPriceAreaChange).toHaveBeenCalledWith('NO3');
  });

  it.each([
    ['NO4', true, '40 øre/kWh (VAT exempt)'],
    ['NO1', true, '50 øre/kWh (including VAT)'],
    ['NO1', false,
      'Until you choose your price area, PELS uses NO1, where the fixed spot price is 50 øre/kWh (including VAT).'],
  ] as const)('shows the runtime Norgespris rate for %s and whether the area is chosen (%s)', (area, chosen, expected) => {
    const mount = mountSetup({
      config: buildConfig({ norwayPriceModel: 'norgespris', priceArea: area }),
      norwayChoices: {
        kind: 'resolved',
        choices: { ...unchosen.choices, priceArea: { value: area, chosen } },
      },
    });
    expect(mount.textContent).toContain(expected);
    if (!chosen) expect(mount.textContent).not.toContain('PELS uses NO3');
  });

  it('quotes no rate when the effective area is unread, even with a stored area and a location offer', () => {
    const mount = mountSetup({
      config: buildConfig({ norwayPriceModel: 'norgespris', priceArea: 'NO4' }),
      norwayChoices: { kind: 'unknown' },
    });
    expect(mount.textContent).toContain('Your price area determines whether VAT applies to the fixed spot price.');
    expect(mount.textContent).not.toMatch(/(?:40|50) øre\/kWh/);
  });

  it('puts the pricing model before a compact location disclosure and leaves normal settings in their original order', () => {
    const mount = mountSetup();
    const model = mount.querySelector('[aria-labelledby="electricity-prices-norway-model-label"]')!;
    const details = mount.querySelector('details')!;
    expect(model.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toContain('TENSIO TS AS · Trøndelag · NO3');
    renderElectricityPricesView(mount, buildProps());
    expect(mount.querySelector('details')).toBeNull();
    const county = mount.querySelector('[aria-labelledby="electricity-prices-county-label"]')!;
    const normalModel = mount.querySelector('[aria-labelledby="electricity-prices-norway-model-label"]')!;
    const area = mount.querySelector('[aria-labelledby="electricity-prices-price-area-label"]')!;
    expect(county.compareDocumentPosition(normalModel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(normalModel.compareDocumentPosition(area) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    { kind: 'none' },
    { kind: 'grid_company', gridCompany: offer.gridCompany },
    { kind: 'price_area', priceArea: 'NO3' },
  ] as ElectricityPricesViewProps['priceSetupOffer'][])(
    'keeps missing location fields visible when the offer is $kind', (priceSetupOffer) => {
      const mount = mountSetup({ priceSetupOffer });
      const details = mount.querySelector('details')!;
      expect(details.open).toBe(true);
      expect(details.querySelector('[aria-labelledby="electricity-prices-county-label"]')).not.toBeNull();
      expect(details.querySelector('[aria-labelledby="electricity-prices-grid-company-label"]')).not.toBeNull();
      expect(details.querySelector('[aria-labelledby="electricity-prices-price-area-label"]')).not.toBeNull();
    },
  );

  it('settles the initial lookup without expanding a complete offer, and opens manual choices when none arrives', async () => {
    const mount = mountSetup({ priceSetupSuggestionPending: true, priceSetupOffer: { kind: 'none' } });
    expect(mount.querySelector('details')?.open).toBe(false);
    expect(mount.textContent).toContain('Finding settings for your Homey’s location');
    await act(() => renderElectricityPricesView(mount, buildProps({ organizationNumber: '' }, {
      showSetupGoals: true, norwayChoices: unchosen, priceSetupOffer: offer, priceSetupSuggestionPending: false,
    })));
    expect(mount.querySelector('details')?.open).toBe(false);
    await act(() => renderElectricityPricesView(mount, buildProps({ organizationNumber: '' }, {
      showSetupGoals: true, norwayChoices: unchosen, priceSetupOffer: { kind: 'none' }, priceSetupSuggestionPending: false,
    })));
    expect(mount.querySelector('details')?.open).toBe(true);
  });

  it('keeps a manually opened location panel open after an offer is saved', async () => {
    const mount = mountSetup();
    const details = mount.querySelector('details')!;
    await act(() => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    await act(() => renderElectricityPricesView(mount, buildProps({
      countyCode: '50', organizationNumber: '978631029', priceArea: 'NO3',
    }, {
      showSetupGoals: true,
      norwayChoices: {
        kind: 'resolved', choices: {
          county: { value: '50', chosen: true },
          pricingModel: { value: 'stromstotte', chosen: false },
          priceArea: { value: 'NO3', chosen: true },
        },
      },
      gridCompanyOptions: [{ organizationNumber: '978631029', name: 'TENSIO TS AS' }],
    })));
    expect(mount.querySelector('details')?.open).toBe(true);
    expect(mount.querySelector('summary')?.textContent).toContain('TENSIO TS AS · Trøndelag · NO3');
  });

  it('resets a manually closed location panel on a new page visit while preserving it within the visit', async () => {
    const mount = mountSetup({ priceSetupVisit: 1, priceSetupOffer: { kind: 'none' } });
    const details = mount.querySelector('details')!;
    expect(details.open).toBe(true);
    await act(() => {
      details.open = false;
      details.dispatchEvent(new Event('toggle'));
    });
    const renderVisit = (priceSetupVisit: number) => renderElectricityPricesView(mount, buildProps({
      organizationNumber: '',
    }, {
      showSetupGoals: true, norwayChoices: unchosen, priceSetupOffer: { kind: 'none' }, priceSetupVisit,
    }));
    await act(() => renderVisit(1));
    expect(mount.querySelector('details')?.open).toBe(false);
    await act(() => renderVisit(2));
    expect(mount.querySelector('details')?.open).toBe(true);
  });

  it('withholds the unrelated NO1 total until the owner confirms the area', () => {
    const mount = mountSetup();
    expect(mount.querySelector('.electricity-prices-live-summary')).toBeNull();
    expect(mount.textContent).not.toContain('0.85 kr/kWh');
    renderElectricityPricesView(mount, buildProps({
      priceArea: 'NO3', organizationNumber: '978631029',
      liveSummary: liveSummary({ priceText: '1.37 kr/kWh' }),
    }, {
      showSetupGoals: true,
      norwayChoices: {
        kind: 'resolved',
        choices: {
          county: { value: '50', chosen: true },
          pricingModel: { value: 'stromstotte', chosen: true },
          priceArea: { value: 'NO3', chosen: true },
        },
      },
    }));
    expect(mount.querySelector('.electricity-prices-live-summary')?.textContent).toContain('1.37 kr/kWh');
  });

  it('does not revive a stale combined total when the live timeline has no prices for the chosen area', () => {
    const now = Date.parse('2026-01-15T10:05:00.000Z');
    const staleCombined = {
      priceScheme: 'norway', lastFetched: '2026-01-15T10:00:00.000Z',
      prices: [{ startsAt: '2026-01-15T10:00:00.000Z', total: 85 }],
    };
    const mount = mountSetup({
      config: buildConfig({
        priceArea: 'NO3', currentPriceLevel: 'normal',
        liveSummary: resolveLiveSummarySignals(staleCombined, { state: 'unavailable', reason: 'no_prices' }, now),
      }),
      norwayChoices: {
        kind: 'resolved',
        choices: {
          county: { value: '50', chosen: true },
          pricingModel: { value: 'stromstotte', chosen: true },
          priceArea: { value: 'NO3', chosen: true },
        },
      },
    });
    expect(mount.querySelector('.electricity-prices-live-summary')?.textContent).toContain('Awaiting prices');
    expect(mount.textContent).not.toContain('0.85 kr/kWh');
  });

  it('supplies closed-field labels and still lets the owner choose the default pricing model', () => {
    const onNorwayModelChange = vi.fn();
    const mount = mountSetup({ handlers: buildHandlers({ onNorwayModelChange }) });
    const model = mount.querySelector(
      'md-filled-select[aria-labelledby="electricity-prices-norway-model-label"]',
    ) as HTMLElement & { value: string };
    expect(model.value).toBe('__not_chosen__');
    const labels = Array.from(model.querySelectorAll('md-select-option'))
      .map((option) => (option as HTMLElement & { displayText: string }).displayText);
    expect(labels).toEqual(['Select pricing model', 'Strømstøtte', 'Norgespris']);
    const area = mount.querySelector('md-filled-select[aria-labelledby="electricity-prices-price-area-label"]')!;
    expect((area.querySelector('md-select-option') as HTMLElement & { displayText: string }).displayText)
      .toBe('Select price area');
    model.value = 'stromstotte';
    model.dispatchEvent(new Event('change', { bubbles: true }));
    expect(onNorwayModelChange).toHaveBeenCalledWith('stromstotte');
  });
});


describe('ElectricityPricesView, Swedish setup', () => {
  const market = { state: 'resolved', country: 'SE' } as const;

  it('offers Swedish prices on an unchosen Swedish source and lets the owner choose Homey Energy', () => {
    const mount = document.createElement('div');
    const onSchemeChange = vi.fn();
    const handlers = buildHandlers({ onSchemeChange });
    renderElectricityPricesView(mount, buildProps({ priceScheme: 'homey' }, {
      handlers, market, showSetupGoals: true, sourceAssumption: { kind: 'assumed', reason: 'in_sweden' },
    }));
    expect(mount.textContent).not.toContain('outside Norway');
    expect(mount.querySelector('md-filled-button')?.textContent?.trim())
      .toBe('Use Swedish spot prices');
    mount.querySelector<HTMLElement>('md-filled-button')?.click();
    expect(mount.querySelector('md-outlined-button')?.textContent?.trim()).toBe('Use Homey Energy');
    mount.querySelector<HTMLElement>('md-outlined-button')?.click();
    expect(onSchemeChange.mock.calls).toEqual([['sweden'], ['homey']]);

    renderElectricityPricesView(mount, buildProps({ priceScheme: 'homey' }, {
      handlers, market, showSetupGoals: true, sourceAssumption: { kind: 'none' },
    }));
    expect(mount.textContent).not.toContain('Use Swedish spot prices');
    renderElectricityPricesView(mount, buildProps({ priceScheme: 'homey' }, {
      handlers, showSetupGoals: true, market: { state: 'resolved', country: 'NL' },
      sourceAssumption: { kind: 'assumed', reason: 'outside_norway' },
    }));
    expect(mount.textContent).toContain('Keep Homey Energy');
    expect(mount.textContent).not.toContain('Use Swedish spot prices');
  });

  it('provides area hints and a way to choose Homey Energy when the company is unlisted', () => {
    const mount = document.createElement('div');
    const onSchemeChange = vi.fn();
    const onArea = vi.fn();
    renderElectricityPricesView(mount, buildProps({ priceScheme: 'sweden' }, {
      handlers: buildHandlers({ onSchemeChange }), market, showSetupGoals: true,
      sweden: {
        setup: { priceArea: null, tariff: null, providerSurcharge: null, status: { kind: 'area_missing' } },
        directory: { state: 'ready', value: { kind: 'directory', companies: [] } },
        areaOffer: { kind: 'from_homey_energy', area: 'SE3' },
        company: null, busy: false, onArea, onCompany: vi.fn(), onTariff: vi.fn(), onSurcharge: vi.fn(),
        onRetryDirectory: vi.fn(), onRetryCompany: vi.fn(), includesTariff: true, onIncludeTariff: vi.fn(),
      },
    }));
    expect(mount.textContent).toContain('Grid company not listed?');
    expect(mount.textContent).toContain('set your Peak demand target in Limits & safety');
    expect(mount.querySelector('#sweden-price-area')?.textContent).toContain('SE3 · Stockholm / Göteborg');
    expect(mount.querySelector('#electricity-prices-location-suggestion')?.textContent).toContain('SE3');
    expect(mount.textContent).toContain('Price area from Homey Energy.');
    const buttons = [...mount.querySelectorAll<HTMLElement>('md-outlined-button')];
    expect(buttons.some((button) => button.textContent?.trim() === 'Use SE3 from Homey Energy')).toBe(false);
    buttons.find((button) => button.textContent?.trim() === 'Use this')?.click();
    expect(onArea).toHaveBeenCalledWith('SE3');
    buttons.find((button) => button.textContent?.trim() === 'Use Homey Energy')?.click();
    expect(onSchemeChange).toHaveBeenCalledWith('homey');
  });

  it('starts a new Swedish install on spot prices with the grid tariff switched off', () => {
    const mount = document.createElement('div');
    const onIncludeTariff = vi.fn();
    const sweden = {
      setup: { priceArea: 'SE3', tariff: null, providerSurcharge: 0, status: { kind: 'ready' } },
      directory: { state: 'idle', value: null }, areaOffer: { kind: 'none' },
      company: null, busy: false, onArea: vi.fn(), onCompany: vi.fn(), onTariff: vi.fn(), onSurcharge: vi.fn(),
      onRetryDirectory: vi.fn(), onRetryCompany: vi.fn(), includesTariff: false, onIncludeTariff,
    } as const;
    renderElectricityPricesView(mount, buildProps({ priceScheme: 'sweden' }, {
      handlers: buildHandlers(), market, showSetupGoals: true,
      sourceAssumption: { kind: 'assumed', reason: 'in_sweden' }, sweden,
    }));
    expect(mount.textContent).toContain('Choose your price area. Include your grid tariff');
    expect(mount.textContent).not.toContain('Not chosen yet');
    expect(mount.textContent).toContain('Keep Sweden');
    expect(mount.textContent).not.toContain('Use Swedish spot prices');
    expect(mount.querySelector('#sweden-grid-company')).toBeNull();
    expect(mount.textContent).not.toContain('Choose what PELS does');
    const toggle = mount.querySelector<HTMLElement & { selected: boolean }>('#sweden-include-grid-tariff');
    expect(toggle?.hasAttribute('selected')).toBe(false);
    toggle!.selected = true;
    toggle!.dispatchEvent(new Event('change'));
    expect(onIncludeTariff).toHaveBeenCalledWith(true);

    renderElectricityPricesView(mount, buildProps({ priceScheme: 'sweden' }, {
      handlers: buildHandlers(), market, showSetupGoals: true,
      sourceAssumption: { kind: 'assumed', reason: 'in_sweden' }, sweden: { ...sweden, includesTariff: true },
    }));
    expect(mount.querySelector('#sweden-grid-company')).not.toBeNull();
  });
});
