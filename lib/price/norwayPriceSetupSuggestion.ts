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

type HubPlaceOutcome = 'not_needed' | 'not_norway' | 'no_location' | 'not_found' | 'failed' | 'found';

/** The grid company part of a suggestion, with how the hub's location was resolved for the log. */
type HubPlaceAnswer = { suggestion: SuggestedGridCompany; outcome: HubPlaceOutcome };

const noGridCompany = (outcome: HubPlaceOutcome): HubPlaceAnswer => ({ suggestion: NO_GRID_COMPANY, outcome });

const outcomeOf = (lookup: Lookup<unknown>): HubPlaceOutcome => (
  lookup.kind === 'none' ? 'not_found' : lookup.kind
);

/** Keeps a settled answer for one location; a failed lookup is asked again next time. */
const settledLookup = <T>() => {
  let settled: { location: string; answer: Lookup<T> } | null = null;
  return async (location: string, lookUp: () => Promise<Lookup<T>>): Promise<Lookup<T>> => {
    if (settled?.location === location) return settled.answer;
    const answer = await lookUp();
    if (answer.kind !== 'failed') settled = { location, answer };
    return answer;
  };
};

/**
 * Finds the Norway price settings the owner has not chosen, only when the
 * settings UI asks. The lookups send the hub's coordinates to NVE and
 * Kartverket, so they run only while no grid company is chosen or the
 * municipality the consumption tax depends on is missing, and only for a hub
 * known to be in Norway, never in the background. A settled answer is kept for
 * that location, so opening the page again asks no one. The price area comes
 * from Homey itself.
 *
 * The municipality is a fact about where the home is, not a preference, so it
 * is saved as soon as it is found; the rest waits for the owner.
 */
export class NorwayPriceSetupSuggester {
  private readonly readGridCompany = settledLookup<GridCompany>();
  private readonly readPlace = settledLookup<NorwayPlace>();

  constructor(
    private readonly ports: NorwayPriceSetupSuggestionPorts,
    private readonly saveMunicipality: (municipalityCode: string) => void,
  ) {}

  async suggest(norway: NorwayPriceSetup): Promise<NorwayPriceSetupSuggestion> {
    const [hubPlace, priceArea] = await Promise.all([
      this.resolveHubPlace(norway),
      norway.priceArea.chosen ? NO_PRICE_AREA : this.readHomeyEnergyArea(),
    ]);
    this.ports.structuredLog.info({
      event: 'price_setup_suggestion',
      gridCompany: norway.gridCompany.kind === 'none' ? hubPlace.outcome : 'not_needed',
      municipality: norway.municipalityMissing ? hubPlace.outcome : 'not_needed',
      priceArea: priceArea.kind === 'from_homey_energy' ? 'found' : priceArea.kind,
    });
    return { gridCompany: hubPlace.suggestion, priceArea };
  }

  private async resolveHubPlace(norway: NorwayPriceSetup): Promise<HubPlaceAnswer> {
    const needsGridCompany = norway.gridCompany.kind === 'none';
    if (!needsGridCompany && !norway.municipalityMissing) return noGridCompany('not_needed');
    // Only a hub known to be in Norway: an unread country sends the location nowhere.
    const market = await this.ports.readHubMarket();
    if (market.state !== 'resolved' || market.country !== 'NO') return noGridCompany('not_norway');
    const location = await this.ports.readHubLocation();
    if (location.kind !== 'resolved') return noGridCompany('no_location');
    const { latitude, longitude } = location.coordinates;
    // About 100 m: a hub that moved further is asked about again.
    const key = `${latitude.toFixed(3)},${longitude.toFixed(3)}`;
    const findPlace = async (): Promise<Lookup<NorwayPlace>> => {
      const place = await this.readPlace(key, () => lookUpPlace(latitude, longitude));
      if (place.kind === 'found') this.saveMunicipality(place.value.municipalityCode);
      return place;
    };
    if (!needsGridCompany) return noGridCompany(outcomeOf(await findPlace()));

    const [company, place] = await Promise.all([
      this.readGridCompany(key, () => lookUpGridCompany(latitude, longitude)),
      findPlace(),
    ]);
    if (company.kind === 'failed' || place.kind === 'failed') return noGridCompany('failed');
    if (company.kind === 'none' || place.kind === 'none') return noGridCompany('not_found');
    return {
      suggestion: { kind: 'found', ...company.value, countyCode: place.value.countyCode },
      outcome: 'found',
    };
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
