import type { Logger as PinoLogger } from '../logging/logger';
import { httpRequest } from '../utils/httpRequest';
import type { HomeyWebApiGet } from './homeyPriceFormula';
import { isNorwayMunicipalityCode } from './priceServiceNorway';
import type {
  NorwayPriceSetup,
  NorwayPriceSetupSuggestion,
} from '../../packages/contracts/src/settingsUi/prices';
import type { SettingsUiHubMarketRead } from '../../packages/contracts/src/settingsUi/webApp';
import { asUnknownRecord } from '../../packages/shared-domain/src/recordGuards';

/**
 * The hub's location as the wiring reads it from Homey. Declared here rather
 * than imported because its owner is `lib/solar`, which the price module may
 * not import (`no-price-to-peer`); the wiring's reader satisfies it as is.
 */
export type HubLocationRead =
  | { kind: 'resolved'; coordinates: { latitude: number; longitude: number } }
  | { kind: 'unavailable' };

/** What the suggestion reads, each through its own port. */
export type NorwayPriceSetupSuggestionPorts = {
  readHubMarket: () => Promise<SettingsUiHubMarketRead>;
  readHubLocation: () => Promise<HubLocationRead>;
  homeyWebApiGet: HomeyWebApiGet;
  structuredLog: PinoLogger;
};

type Lookup<T> = { kind: 'found'; value: T } | { kind: 'none' } | { kind: 'failed' };

type GridCompany = { organizationNumber: string; name: string };

/** The county and municipality a point is in, by their official numbers. */
type NorwayPlace = { countyCode: string; municipalityCode: string };

const LOOKUP_TIMEOUT_MS = 8000;

// NVE's map of area concessions: which grid company owns the grid at a point.
// Its owner id is the company's organization number, the one PELS stores.
const NVE_GRID_COMPANY_URL = 'https://kart.nve.no/enterprise/rest/services/Nettanlegg4/MapServer/6/query';

// Kartverket's municipality lookup: the county and municipality a point is in,
// by the numbers PELS stores.
const KARTVERKET_POINT_URL = 'https://api.kartverket.no/kommuneinfo/v1/punkt';

const HOMEY_ENERGY_ZONE_PATH = 'manager/energy/price/electricity/dynamic/zone';

const ORGANIZATION_NUMBER = /^\d{9}$/;
const COUNTY_CODE = /^\d{2}$/;
const AREA_ZONE_NAME = { NO: /^NO-(NO[1-5])$/, SE: /^(?:SE-)?(SE[1-4])$/ };
type SupportedZoneCountry = keyof typeof AREA_ZONE_NAME;

const fetchJson = async (url: string): Promise<{ status: number; body: unknown }> => {
  const response = await httpRequest(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  return { status: response.status, body: response.ok ? await response.json() : null };
};

/** The grid company whose area concession covers the point, from NVE's answer. */
export const classifyGridCompanyLookup = (body: unknown): Lookup<GridCompany> => {
  const features = asUnknownRecord(body)?.features;
  if (!Array.isArray(features)) return { kind: 'failed' };
  if (features.length === 0) return { kind: 'none' };
  const attributes = asUnknownRecord(asUnknownRecord(features[0])?.attributes);
  const name = attributes?.navn;
  const owner = attributes?.eier_id;
  const organizationNumber = typeof owner === 'number' || typeof owner === 'string' ? String(owner) : '';
  if (typeof name !== 'string' || name.trim() === '' || !ORGANIZATION_NUMBER.test(organizationNumber)) {
    return { kind: 'failed' };
  }
  return { kind: 'found', value: { organizationNumber, name: name.trim() } };
};

/** The county and municipality of the point, from Kartverket's answer. */
export const classifyPlaceLookup = (status: number, body: unknown): Lookup<NorwayPlace> => {
  // Kartverket answers a point outside Norway, such as at sea, with 404.
  if (status === 404) return { kind: 'none' };
  if (status !== 200) return { kind: 'failed' };
  const answer = asUnknownRecord(body);
  const countyCode = answer?.fylkesnummer;
  const municipalityCode = answer?.kommunenummer;
  return typeof countyCode === 'string' && COUNTY_CODE.test(countyCode) && isNorwayMunicipalityCode(municipalityCode)
    ? { kind: 'found', value: { countyCode, municipalityCode } }
    : { kind: 'failed' };
};

const zoneArea = (zone: unknown, country: SupportedZoneCountry): string | null => {
  const record = asUnknownRecord(zone);
  if (record?.zoneCountryKey !== country || typeof record.zoneName !== 'string') return null;
  return AREA_ZONE_NAME[country].exec(record.zoneName)?.[1] ?? null;
};

/** Preserve both areas when the configured and location-derived zones disagree. */
export const classifyHomeyEnergyZone = (
  body: unknown, country: SupportedZoneCountry = 'NO',
): SuggestedPriceArea | { kind: 'failed' } => {
  const record = asUnknownRecord(body);
  if (!record) return { kind: 'failed' };
  const homeyEnergyArea = zoneArea(record.userConfigured, country);
  const locationArea = zoneArea(record.autoConfigured, country);
  if (homeyEnergyArea !== null && locationArea !== null && homeyEnergyArea !== locationArea) {
    return { kind: 'conflict', homeyEnergyArea, locationArea };
  }
  const area = homeyEnergyArea ?? locationArea;
  return area === null ? NO_PRICE_AREA : { kind: 'from_homey_energy', area };
};

const lookUpGridCompany = async (latitude: number, longitude: number): Promise<Lookup<GridCompany>> => {
  const search = new URLSearchParams({
    geometry: `${longitude},${latitude}`,
    geometryType: 'esriGeometryPoint',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: 'navn,eier_id',
    returnGeometry: 'false',
    f: 'json',
  });
  try {
    const { status, body } = await fetchJson(`${NVE_GRID_COMPANY_URL}?${search.toString()}`);
    return status === 200 ? classifyGridCompanyLookup(body) : { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
};

const lookUpPlace = async (latitude: number, longitude: number): Promise<Lookup<NorwayPlace>> => {
  const search = new URLSearchParams({ nord: String(latitude), ost: String(longitude), koordsys: '4258' });
  try {
    const { status, body } = await fetchJson(`${KARTVERKET_POINT_URL}?${search.toString()}`);
    return classifyPlaceLookup(status, body);
  } catch {
    return { kind: 'failed' };
  }
};

type SuggestedGridCompany = NorwayPriceSetupSuggestion['gridCompany'];
type SuggestedPriceArea = NorwayPriceSetupSuggestion['priceArea'];

const NO_GRID_COMPANY: SuggestedGridCompany = { kind: 'none' };
const NO_PRICE_AREA: SuggestedPriceArea = { kind: 'none' };

/** A suggestion with nothing to offer. */
export const NO_NORWAY_PRICE_SETUP_SUGGESTION: NorwayPriceSetupSuggestion = {
  gridCompany: NO_GRID_COMPANY,
  priceArea: NO_PRICE_AREA,
};

type Coordinates = { latitude: number; longitude: number };

type NorwegianHubRead = { kind: 'found'; value: Coordinates } | { kind: 'not_norway' } | { kind: 'no_location' };

type LookupOutcome = 'not_norway' | 'no_location' | 'not_found' | 'failed' | 'found';

/** The grid company part of a suggestion, with how it was reached for the log. */
type GridCompanyAnswer = { suggestion: SuggestedGridCompany; outcome: LookupOutcome | 'not_needed' };

const noGridCompany = (outcome: GridCompanyAnswer['outcome']): GridCompanyAnswer => (
  { suggestion: NO_GRID_COMPANY, outcome }
);

const outcomeOf = (read: NorwegianHubRead | Lookup<unknown>): LookupOutcome => (
  read.kind === 'none' ? 'not_found' : read.kind
);

/**
 * Keeps a settled answer for one location; a failed lookup is asked again next
 * time. Locations compare at about 100 m: a hub that moved further is new.
 */
const settledLookup = <T>(lookUp: (latitude: number, longitude: number) => Promise<Lookup<T>>) => {
  let settled: { location: string; answer: Lookup<T> } | null = null;
  return async ({ latitude, longitude }: Coordinates): Promise<Lookup<T>> => {
    const location = `${latitude.toFixed(3)},${longitude.toFixed(3)}`;
    if (settled?.location === location) return settled.answer;
    const answer = await lookUp(latitude, longitude);
    if (answer.kind !== 'failed') settled = { location, answer };
    return answer;
  };
};

/**
 * Finds the Norway price settings the owner has not chosen, only when the
 * settings UI asks, and the municipality the consumption tax depends on, when
 * the tariff refresh misses it. The lookups send the hub's coordinates to NVE
 * and Kartverket, so they run only while there is something to find and only
 * for a hub known to be in Norway. A settled answer is kept for that location,
 * so asking again asks no one. The price area comes from Homey itself.
 *
 * The owner confirms the suggested settings. The municipality is a fact about
 * where the home is, not a preference, so it is saved as soon as it is found.
 */
export class NorwayPriceSetupSuggester {
  private readonly readGridCompany = settledLookup(lookUpGridCompany);
  private readonly readPlace = settledLookup(lookUpPlace);

  constructor(
    private readonly ports: NorwayPriceSetupSuggestionPorts,
    private readonly saveMunicipality: (municipalityCode: string) => void,
  ) {}

  async suggest(norway: NorwayPriceSetup): Promise<NorwayPriceSetupSuggestion> {
    const [gridCompany, priceArea] = await Promise.all([
      norway.gridCompany.kind === 'none' ? this.suggestGridCompany() : noGridCompany('not_needed'),
      norway.priceArea.chosen ? NO_PRICE_AREA : this.readHomeyEnergyArea(),
    ]);
    this.ports.structuredLog.info({
      event: 'price_setup_suggestion',
      gridCompany: gridCompany.outcome,
      priceArea: priceArea.kind === 'from_homey_energy' ? 'found' : priceArea.kind,
    });
    return { gridCompany: gridCompany.suggestion, priceArea };
  }

  /** Finds and saves the municipality the hub is in. A failed lookup is tried again at the next refresh. */
  async findMunicipality(): Promise<void> {
    const hub = await this.readNorwegianHub();
    const place = hub.kind === 'found' ? await this.readPlace(hub.value) : hub;
    if (place.kind === 'found') this.saveMunicipality(place.value.municipalityCode);
    this.ports.structuredLog.info({ event: 'norway_municipality_lookup', outcome: outcomeOf(place) });
  }

  private async suggestGridCompany(): Promise<GridCompanyAnswer> {
    const hub = await this.readNorwegianHub();
    if (hub.kind !== 'found') return noGridCompany(outcomeOf(hub));
    const [company, place] = await Promise.all([this.readGridCompany(hub.value), this.readPlace(hub.value)]);
    if (company.kind === 'failed' || place.kind === 'failed') return noGridCompany('failed');
    if (company.kind === 'none' || place.kind === 'none') return noGridCompany('not_found');
    return {
      suggestion: { kind: 'found', ...company.value, countyCode: place.value.countyCode },
      outcome: 'found',
    };
  }

  /** Only a hub known to be in Norway: an unread country sends the location nowhere. */
  private async readNorwegianHub(): Promise<NorwegianHubRead> {
    const market = await this.ports.readHubMarket();
    if (market.state !== 'resolved' || market.country !== 'NO') return { kind: 'not_norway' };
    const location = await this.ports.readHubLocation();
    return location.kind === 'resolved' ? { kind: 'found', value: location.coordinates } : { kind: 'no_location' };
  }

  suggestSwedenArea(): Promise<SuggestedPriceArea> {
    return this.readHomeyEnergyArea('SE');
  }

  private async readHomeyEnergyArea(country: SupportedZoneCountry = 'NO'): Promise<SuggestedPriceArea> {
    try {
      const area = classifyHomeyEnergyZone(await this.ports.homeyWebApiGet(HOMEY_ENERGY_ZONE_PATH), country);
      return area.kind === 'failed' ? NO_PRICE_AREA : area;
    } catch {
      return NO_PRICE_AREA;
    }
  }
}
