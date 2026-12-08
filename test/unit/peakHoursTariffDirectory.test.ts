import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { captureLogger } from '../utils/loggerCapture';
import { fetchGridCompanyTariffs, fetchGridTariffJson, parseGridTariffDirectory } from '../../lib/tariff/gridTariffDirectory';

const company = {
  companyOrgNo: '556379-2729', companyName: 'Göteborg Energi Nät AB',
  apiUrl: 'https://api.provider.example/gridtariff/v0',
};

describe('Swedish tariff directory boundary', () => {
  it('deduplicates metering areas but excludes ambiguous provider mappings', () => {
    const other = {
      companyOrgNo: '123456-7890', companyName: 'Synthetic Local Grid',
      apiUrl: 'https://api.local-grid.example/public',
    };
    const renamed = { ...company, companyName: 'Göteborg Energy Grid' };
    const result = parseGridTariffDirectory([renamed, company, other]);
    expect([...result.companies.values()]).toEqual([
      { companyOrgNo: company.companyOrgNo, companyName: renamed.companyName,
        catalogueUrl: 'https://api.provider.example/gridtariff/v0/tariffs' },
      { companyOrgNo: other.companyOrgNo, companyName: other.companyName,
        catalogueUrl: 'https://api.local-grid.example/public/tariffs' },
    ]);
    const ambiguous = parseGridTariffDirectory([company, other, { ...company, apiUrl: 'https://other.example' }]);
    expect(ambiguous.companies.has(company.companyOrgNo)).toBe(false);
    expect(ambiguous.unavailableCompanyOrgNos).toEqual(new Set([company.companyOrgNo]));
  });

  it('keeps valid siblings while recording identifiable unavailable companies and aggregate diagnostics', () => {
    const capture = captureLogger('info');
    onTestFinished(() => capture.restore());
    const malformed = { companyOrgNo: '123456-7890', companyName: 'Synthetic bad mapping', apiUrl: 'not a URL' };
    const result = parseGridTariffDirectory([null, malformed, { ...company, apiUrl: null }, company]);
    expect([...result.companies.keys()]).toEqual([company.companyOrgNo]);
    expect(result.unavailableCompanyOrgNos).toEqual(new Set([malformed.companyOrgNo]));
    expect(capture.findEvents('peak_hours_directory_rows_skipped')).toEqual([
      expect.objectContaining({ skippedEntries: 3, conflictingCompanies: 0 }),
    ]);
  });

  it('accepts an explicitly empty directory but rejects an unreadable or fully malformed response', () => {
    const empty = parseGridTariffDirectory([]);
    expect(empty.companies.size).toBe(0);
    expect(empty.unavailableCompanyOrgNos.size).toBe(0);
    expect(() => parseGridTariffDirectory(null)).toThrow();
    expect(() => parseGridTariffDirectory({ companies: [] })).toThrow();
    expect(() => parseGridTariffDirectory([null, {}])).toThrow();
    expect(() => parseGridTariffDirectory([company, { ...company, apiUrl: 'https://other.example' }])).toThrow();
  });

  it.each([
    'http://api.provider.example', 'https://localhost', 'https://127.0.0.1', 'https://[::1]',
    'https://user:pass@api.provider.example', 'https://api.provider.example:444',
    'https://api.provider.example?path=secret', 'https://api.provider.example/#part',
  ])('rejects unsafe or non-base URL %s', (apiUrl) => {
    expect(() => parseGridTariffDirectory([{ ...company, apiUrl }])).toThrow();
  });
});

const streamedResponse = (text: string) => ({
  ok: true,
  body: {
    getReader: () => ({
      read: vi.fn().mockResolvedValueOnce({ done: false, value: Buffer.from(text) }).mockResolvedValue({ done: true }),
      cancel: vi.fn().mockResolvedValue(undefined),
    }),
  },
});

const rejectedResponse = (status: number) => ({
  ok: false, status, headers: { get: () => 'https://elsewhere.example/tariffs' },
  body: { cancel: vi.fn().mockResolvedValue(undefined) },
});

describe('public tariff catalogue transport', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends an unauthenticated bounded GET with no redirects', async () => {
    const fetch = vi.fn().mockResolvedValue(streamedResponse(JSON.stringify({ tariffs: [] })));
    vi.stubGlobal('fetch', fetch);
    expect(await fetchGridTariffJson('https://api.provider.example/tariffs/')).toEqual({ tariffs: [] });
    expect(fetch).toHaveBeenCalledWith('https://api.provider.example/tariffs/', expect.objectContaining({
      headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'manual', signal: expect.any(AbortSignal),
    }));
  });

  it('loads a bare tariffs endpoint without trying its redirecting slash variant', async () => {
    const provider = parseGridTariffDirectory([company]).companies.get(company.companyOrgNo)!;
    const fetch = vi.fn().mockResolvedValueOnce(streamedResponse('{"tariffs":[]}'));
    vi.stubGlobal('fetch', fetch);

    expect(await fetchGridCompanyTariffs(provider, fetchGridTariffJson)).toEqual({ tariffs: [] });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([provider.catalogueUrl]);
  });

  it.each([301, 403, 404, 405])('tries the slashed endpoint once after a bare HTTP %s without following Location', async (status) => {
    const provider = parseGridTariffDirectory([company]).companies.get(company.companyOrgNo)!;
    const redirect = rejectedResponse(status);
    const fetch = vi.fn().mockResolvedValueOnce(redirect).mockResolvedValueOnce(streamedResponse('{"tariffs":[]}'));
    vi.stubGlobal('fetch', fetch);

    expect(await fetchGridCompanyTariffs(provider, fetchGridTariffJson)).toEqual({ tariffs: [] });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([provider.catalogueUrl, `${provider.catalogueUrl}/`]);
    expect(fetch.mock.calls.every(([, options]) => options.redirect === 'manual')).toBe(true);
    expect(redirect.body.cancel).toHaveBeenCalledOnce();
  });

  it('stops when the slashed endpoint responds with a redirect too', async () => {
    const provider = parseGridTariffDirectory([company]).companies.get(company.companyOrgNo)!;
    const fetch = vi.fn().mockImplementation(async () => rejectedResponse(307));
    vi.stubGlobal('fetch', fetch);

    await expect(fetchGridCompanyTariffs(provider, fetchGridTariffJson)).rejects.toThrow('HTTP 307');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([provider.catalogueUrl, `${provider.catalogueUrl}/`]);
  });

  it.each([false, true])('cancels a non-OK response body and preserves its HTTP error (cancel fails: %s)', async (fails) => {
    const cancel = fails ? vi.fn().mockRejectedValue(new Error('cancel failed')) : vi.fn().mockResolvedValue(undefined);
    const getReader = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, body: { cancel, getReader } }));
    await expect(fetchGridTariffJson('https://api.provider.example/tariffs/')).rejects.toThrow('HTTP 404');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(getReader).not.toHaveBeenCalled();
  });

  it('rejects oversized responses before parsing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamedResponse('x'.repeat(4 * 1024 * 1024 + 1))));
    await expect(fetchGridTariffJson('https://api.provider.example/tariffs/')).rejects.toThrow('response limit');
  });
});
