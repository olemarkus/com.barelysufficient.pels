import { isIP } from 'node:net';
import { isTariffCompanyOrgNo } from '../../packages/shared-domain/src/settings/swedenPrice';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { getLogger } from '../logging/logger';

export const GRID_TARIFF_DIRECTORY_URL = 'https://eltariff.se/tariffcatalogue/all';
const MAX_DIRECTORY_ENTRIES = 2_000;
const logger = getLogger('power/peak-hours-tariff');
export type GridCompany = {
  companyOrgNo: string;
  companyName: string;
  catalogueUrl: string;
};

function catalogueUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 1_000) return undefined;
  try {
    const url = new URL(raw);
    // Only the directory may supply a base URL: a public HTTPS DNS hostname,
    // no literal IP, credentials, query, fragment, or custom port.
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
      || !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.endsWith('.')) return undefined;
    const lastLabel = url.hostname.split('.').at(-1) ?? '';
    if (['local', 'localhost', 'internal', 'lan', 'home'].includes(lastLabel)) return undefined;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}/tariffs`;
  } catch { return undefined; }
}

function parseCompany(entry: unknown): GridCompany | undefined {
  if (!isUnknownRecord(entry) || !isTariffCompanyOrgNo(entry.companyOrgNo)
    || typeof entry.companyName !== 'string' || !entry.companyName.trim() || entry.companyName.length > 300) {
    return undefined;
  }
  const endpoint = catalogueUrl(entry.apiUrl);
  if (!endpoint) return undefined;
  const companyName = entry.companyName.trim();
  return {
    companyOrgNo: entry.companyOrgNo, companyName, catalogueUrl: endpoint,
  };
}

/** The metering area ranges in the directory duplicate companies. Accept only
 * coherent identities and never let a conflicting URL become an arbitrary fetch. */
export type GridTariffDirectory = {
  companies: ReadonlyMap<string, GridCompany>;
  unavailableCompanyOrgNos: ReadonlySet<string>;
};

export function parseGridTariffDirectory(raw: unknown): GridTariffDirectory {
  if (!Array.isArray(raw) || raw.length > MAX_DIRECTORY_ENTRIES) throw new Error('Invalid tariff directory');
  const companies = new Map<string, GridCompany>();
  // Resolve identifiable entries as unavailable until a coherent mapping is admitted.
  const unavailableCompanyOrgNos = new Set(raw.filter(isUnknownRecord)
    .map((entry) => entry.companyOrgNo).filter(isTariffCompanyOrgNo));
  const conflicting = new Set<string>();
  let skippedEntries = 0;
  for (const entry of raw) {
    const company = parseCompany(entry);
    if (!company) {
      skippedEntries += 1;
      continue;
    }
    const prior = companies.get(company.companyOrgNo);
    if (!prior) companies.set(company.companyOrgNo, company);
    else if (prior.catalogueUrl !== company.catalogueUrl) conflicting.add(company.companyOrgNo);
  }
  // One valid mapping is enough, unless another valid mapping conflicts with it.
  for (const id of conflicting) companies.delete(id);
  for (const id of companies.keys()) unavailableCompanyOrgNos.delete(id);
  if (raw.length > 0 && companies.size === 0) throw new Error('No supported tariff companies in directory');
  if (skippedEntries || conflicting.size) {
    logger.warn({ event: 'peak_hours_directory_rows_skipped', skippedEntries, conflictingCompanies: conflicting.size });
  }
  return { companies, unavailableCompanyOrgNos };
}

export type GridTariffFetchJson = (url: string) => Promise<unknown>;
const MAX_CATALOGUE_BYTES = 4 * 1024 * 1024;

class GridTariffHttpError extends Error {
  constructor(readonly status: number) {
    super(`Tariff catalogue returned HTTP ${status}`);
  }
}

export async function fetchGridCompanyTariffs(company: GridCompany, fetchJson: GridTariffFetchJson): Promise<unknown> {
  try {
    return await fetchJson(company.catalogueUrl);
  } catch (error) {
    if (!(error instanceof GridTariffHttpError)) throw error;
    // Try the other published path on the same validated host. Never use Location.
    return fetchJson(`${company.catalogueUrl}/`);
  }
}

/* eslint-disable functional/immutable-data -- Bounded response stream accumulates bytes locally. */
async function readBoundedText(response: Awaited<ReturnType<typeof fetch>>): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing tariff catalogue body');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const value = chunk.value as Uint8Array;
    bytes += value.byteLength;
    if (bytes > MAX_CATALOGUE_BYTES) {
      await reader.cancel();
      throw new Error('Tariff catalogue exceeds the response limit');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
/* eslint-enable functional/immutable-data */

/** Runtime transport only: no auth/cookies, no redirects, and a finite read. */
export async function fetchGridTariffJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    credentials: 'omit',
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new GridTariffHttpError(response.status);
  }
  return JSON.parse(await readBoundedText(response)) as unknown;
}
