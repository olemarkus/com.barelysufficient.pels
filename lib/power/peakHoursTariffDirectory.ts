import { isIP } from 'node:net';
import { isTariffCompanyOrgNo } from '../../packages/shared-domain/src/settings/capacityTariff';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { PeakHoursTariffClock } from './peakHoursTariffCalendar';

export const PEAK_HOURS_DIRECTORY_URL = 'https://eltariff.se/tariffcatalogue/all';
const MAX_DIRECTORY_ENTRIES = 2_000;
// Metadata exception, not an allowlist: this operator's published rules use
// UTC+1 all year, identified by its stable directory identity.
const GOTEBORG_STANDARD_TIME_ORG_NO = '556379-2729';

export const peakHoursCompanyClock = (companyOrgNo: string): PeakHoursTariffClock => (
  companyOrgNo === GOTEBORG_STANDARD_TIME_ORG_NO ? 'standard' : 'local'
);

export type PeakHoursCompany = {
  companyOrgNo: string;
  companyName: string;
  catalogueUrl: string;
  clock: PeakHoursTariffClock;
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
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}/tariffs/`;
  } catch { return undefined; }
}

function parseCompany(entry: unknown): PeakHoursCompany | undefined {
  if (!isUnknownRecord(entry) || !isTariffCompanyOrgNo(entry.companyOrgNo)
    || typeof entry.companyName !== 'string' || !entry.companyName.trim() || entry.companyName.length > 300) {
    return undefined;
  }
  const endpoint = catalogueUrl(entry.apiUrl);
  if (!endpoint) return undefined;
  const companyName = entry.companyName.trim();
  return {
    companyOrgNo: entry.companyOrgNo, companyName, catalogueUrl: endpoint,
    // Göteborg explicitly settles these windows in standard time year round;
    // the API's stated Europe/Stockholm clock otherwise applies.
    clock: peakHoursCompanyClock(entry.companyOrgNo),
  };
}

/** The metering area ranges in the directory duplicate companies. Accept only
 * coherent identities and never let a conflicting URL become an arbitrary fetch. */
export function parsePeakHoursDirectory(raw: unknown): ReadonlyMap<string, PeakHoursCompany> {
  if (!Array.isArray(raw) || raw.length > MAX_DIRECTORY_ENTRIES) throw new Error('Invalid tariff directory');
  const companies = new Map<string, PeakHoursCompany>();
  const conflicting = new Set<string>();
  for (const entry of raw) {
    const company = parseCompany(entry);
    if (!company) continue;
    const prior = companies.get(company.companyOrgNo);
    if (prior) {
      if (prior.catalogueUrl !== company.catalogueUrl) conflicting.add(company.companyOrgNo);
      continue;
    }
    companies.set(company.companyOrgNo, company);
  }
  for (const id of conflicting) companies.delete(id);
  if (raw.length > 0 && companies.size === 0) throw new Error('No supported tariff companies in directory');
  return companies;
}

export type PeakHoursFetchJson = (url: string) => Promise<unknown>;
const MAX_CATALOGUE_BYTES = 4 * 1024 * 1024;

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
export async function fetchPeakHoursTariffJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Tariff catalogue returned HTTP ${response.status}`);
  return JSON.parse(await readBoundedText(response)) as unknown;
}
