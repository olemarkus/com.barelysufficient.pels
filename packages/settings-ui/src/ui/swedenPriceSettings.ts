import type { PriceSetup, PriceSetupSuggestion } from '../../../contracts/src/settingsUi/prices.ts';
import { SETTINGS_UI_POWER_PATH, SETTINGS_UI_PRICES_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import {
  SWEDEN_PRICE_AREA, SWEDEN_PROVIDER_SURCHARGE, SWEDEN_TARIFF,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import { isSwedenPriceArea, SWEDEN_TARIFF_NONE } from '../../../shared-domain/src/settings/swedenPrice.ts';
import { CapacityTariffDiscovery } from './capacityTariffDiscovery.ts';
import { invalidateApiCache, setSetting } from './homey.ts';
import { publishSwedishCatalogueUnavailable } from './setupPathFacts.ts';
import { trackSetupSave } from './setupJourneyState.ts';
import { showToast, showToastError } from './toast.ts';
import { saveWithoutPeakHoursTarget } from './priceSourceChange.ts';

type SwedenSetup = NonNullable<PriceSetup['sweden']>;
type AreaOffer = PriceSetupSuggestion['swedenPriceArea'];

export class SwedenPriceSettings {
  private active = false;
  private setup: SwedenSetup | null = null;
  private saving = false;
  /** The owner turned the grid tariff on before choosing a company; nothing is saved until they do. */
  private includingTariff = false;
  /** The Homey Energy area already applied on this visit, so a failed save is not retried in a loop. */
  private appliedAreaOffer: string | null = null;
  private discovering = false;
  private readonly discovery: CapacityTariffDiscovery;

  constructor(private readonly repaint: () => void, private readonly refresh: () => Promise<void>) {
    this.discovery = new CapacityTariffDiscovery(() => queueMicrotask(() => {
      this.publishDirectoryStatus();
      repaint();
    }));
  }

  private get includesTariff(): boolean {
    return this.setup?.tariff != null || this.includingTariff;
  }

  /**
   * Discovery belongs to the visible Sweden form while it includes the grid
   * tariff. Keep responses from older visits out of it.
   */
  update(active: boolean, setup: SwedenSetup | null): void {
    const previousCompany = this.setup?.tariff?.companyOrgNo ?? '';
    const wasDiscovering = this.discovering;
    this.setup = setup;
    this.active = active && setup !== null;
    if (!this.active) this.includingTariff = false;
    this.discovering = this.active && this.includesTariff;
    if (!this.discovering) {
      if (wasDiscovering) {
        this.discovery.suspend();
        queueMicrotask(() => this.publishDirectoryStatus());
      }
      return;
    }
    const company = setup?.tariff?.companyOrgNo ?? '';
    if (!wasDiscovering) void this.discovery.loadDirectory();
    if (!wasDiscovering || previousCompany !== company) void this.discovery.loadCompany(company);
  }

  /**
   * A home without a price area takes the one Homey Energy reports, so a new
   * install has spot prices without asking. Areas that disagree are left to
   * the owner, and each offered area is applied once per visit.
   */
  applyAreaOffer(areaOffer: AreaOffer): void {
    if (!this.active || this.saving || this.setup?.priceArea !== null) return;
    if (areaOffer?.kind !== 'from_homey_energy' || this.appliedAreaOffer === areaOffer.area) return;
    this.appliedAreaOffer = areaOffer.area;
    this.chooseArea(areaOffer.area);
  }

  private setIncludeTariff(include: boolean): void {
    if (!this.active || this.saving) return;
    if (include) {
      this.includingTariff = true;
      this.update(true, this.setup);
      this.repaint();
      return;
    }
    this.includingTariff = false;
    if (this.setup?.tariff == null) {
      this.update(true, this.setup);
      this.repaint();
      return;
    }
    void this.save(SWEDEN_TARIFF, SWEDEN_TARIFF_NONE);
  }

  private publishDirectoryStatus(): void {
    publishSwedishCatalogueUnavailable(this.active && this.discovery.directory.state === 'unavailable');
  }

  private async save(key: string, value: unknown): Promise<void> {
    if (!this.active || this.saving) return;
    this.saving = true;
    this.repaint();
    try {
      const write = () => setSetting(key, value);
      await trackSetupSave(key, key === SWEDEN_TARIFF ? () => saveWithoutPeakHoursTarget(write) : write);
      invalidateApiCache(SETTINGS_UI_PRICES_PATH);
      invalidateApiCache(SETTINGS_UI_POWER_PATH);
      await this.refresh();
      await showToast('Price settings saved.', 'ok');
    } catch (error) {
      await showToastError(error, 'Could not save Swedish price settings.');
    } finally {
      this.saving = false;
      this.repaint();
    }
  }

  private chooseArea(area: string): void {
    if (isSwedenPriceArea(area)) void this.save(SWEDEN_PRICE_AREA, area);
  }

  private chooseCompany(companyOrgNo: string): void {
    const directory = this.discovery.directory;
    if (companyOrgNo !== this.setup?.tariff?.companyOrgNo && directory.state === 'ready'
      && directory.value.companies.some((entry) => entry.companyOrgNo === companyOrgNo)) {
      void this.save(SWEDEN_TARIFF, { companyOrgNo });
    }
  }

  private chooseTariff(tariffName: string): void {
    const companyOrgNo = this.setup?.tariff?.companyOrgNo;
    const company = this.discovery.company;
    if (companyOrgNo && company?.organization === companyOrgNo && company.read.state === 'ready'
      && company.read.value.tariffs.some((entry) => entry.tariffName === tariffName)) {
      void this.save(SWEDEN_TARIFF, { companyOrgNo, tariffName });
    }
  }

  private changeSurcharge(text: string): void {
    const surcharge = Number(text);
    if (text.trim() !== '' && Number.isFinite(surcharge)) void this.save(SWEDEN_PROVIDER_SURCHARGE, surcharge);
  }

  props(areaOffer: AreaOffer) {
    const companyOrgNo = this.setup?.tariff?.companyOrgNo;
    const directory = this.discovery.directory;
    const company = this.discovery.company?.organization === companyOrgNo ? this.discovery.company?.read : null;
    return {
      setup: this.setup, areaOffer, directory, company, busy: this.saving || !this.active,
      includesTariff: this.includesTariff,
      areaFromHomeyEnergy: this.appliedAreaOffer !== null && this.setup?.priceArea === this.appliedAreaOffer,
      onIncludeTariff: (include: boolean) => this.setIncludeTariff(include),
      onArea: (area: string) => this.chooseArea(area),
      onCompany: (orgNo: string) => this.chooseCompany(orgNo),
      onTariff: (name: string) => this.chooseTariff(name),
      onSurcharge: (text: string) => this.changeSurcharge(text),
      onRetryDirectory: () => {
        if (this.active && !this.saving && directory.state === 'unavailable') void this.discovery.loadDirectory();
      },
      onRetryCompany: () => {
        if (this.active && !this.saving && companyOrgNo && company?.state === 'unavailable') {
          void this.discovery.loadCompany(companyOrgNo);
        }
      },
    };
  }
}

export type SwedenPriceSectionProps = ReturnType<SwedenPriceSettings['props']>;
