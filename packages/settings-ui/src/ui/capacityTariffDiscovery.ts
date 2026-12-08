import type { CapacityTariffCatalogueRead } from '../../../contracts/src/capacityTariff.ts';
import { SETTINGS_UI_POWER_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import { callApi } from './homey.ts';
import { classifyCapacityTariffCatalogue } from './capacityTariffRead.ts';

type Directory = Extract<CapacityTariffCatalogueRead, { kind: 'directory' }>;
type Company = Extract<CapacityTariffCatalogueRead, { kind: 'company' }>;

type CatalogueRead<T> =
  | { state: 'idle' | 'loading' | 'unavailable'; value: T | null }
  | { state: 'ready'; value: T };

const catalogueUri = `${SETTINGS_UI_POWER_PATH}?capacityTariffs=options`;

const fetchCatalogue = async (companyOrgNo?: string): Promise<CapacityTariffCatalogueRead | undefined> => {
  const uri = companyOrgNo ? `${catalogueUri}&companyOrgNo=${encodeURIComponent(companyOrgNo)}` : catalogueUri;
  try {
    return classifyCapacityTariffCatalogue(await callApi<unknown>('GET', uri));
  } catch {
    return undefined;
  }
};

/** Keep last known labels on failed reads, and fence replies after a scope, market or company change. */
export class CapacityTariffDiscovery {
  directory: CatalogueRead<Directory> = { state: 'idle', value: null };
  company: { organization: string; read: CatalogueRead<Company> } | null = null;
  private directoryGeneration = 0;
  private companyGeneration = 0;

  constructor(private readonly onChange: () => void) {}

  suspend(): void {
    this.directoryGeneration += 1;
    this.companyGeneration += 1;
    if (this.directory.state === 'loading') {
      this.directory = { state: 'idle', value: this.directory.value };
    }
    if (this.company?.read.state === 'loading') {
      this.company.read = { state: 'idle', value: this.company.read.value };
    }
  }

  async loadDirectory(): Promise<void> {
    const generation = ++this.directoryGeneration;
    const previous = this.directory.value;
    this.directory = { state: 'loading', value: previous };
    this.onChange();
    const response = await fetchCatalogue();
    if (generation !== this.directoryGeneration) return;
    this.directory = response?.kind === 'directory'
      ? { state: 'ready', value: response } : { state: 'unavailable', value: previous };
    this.onChange();
  }

  async loadCompany(companyOrgNo: string): Promise<void> {
    const generation = ++this.companyGeneration;
    if (!companyOrgNo) {
      this.company = null;
      this.onChange();
      return;
    }
    const previous = this.company?.organization === companyOrgNo ? this.company.read.value : null;
    this.company = { organization: companyOrgNo, read: { state: 'loading', value: previous } };
    this.onChange();
    const response = await fetchCatalogue(companyOrgNo);
    if (generation !== this.companyGeneration) return;
    this.company.read = response?.kind === 'company' && response.companyOrgNo === companyOrgNo
      ? { state: 'ready', value: response } : { state: 'unavailable', value: previous };
    this.onChange();
  }
}
