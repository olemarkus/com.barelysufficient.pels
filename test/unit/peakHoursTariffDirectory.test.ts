import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPeakHoursTariffJson, parsePeakHoursDirectory } from '../../lib/power/peakHoursTariffDirectory';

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
    const result = parsePeakHoursDirectory([renamed, company, other]);
    expect([...result.values()]).toEqual([
      { companyOrgNo: company.companyOrgNo, companyName: renamed.companyName,
        catalogueUrl: 'https://api.provider.example/gridtariff/v0/tariffs/', clock: 'standard' },
      { companyOrgNo: other.companyOrgNo, companyName: other.companyName,
        catalogueUrl: 'https://api.local-grid.example/public/tariffs/', clock: 'local' },
    ]);
    expect(parsePeakHoursDirectory([company, other, { ...company, apiUrl: 'https://other.example' }]).has(company.companyOrgNo))
      .toBe(false);
  });

  it.each([
    'http://api.provider.example', 'https://localhost', 'https://127.0.0.1', 'https://[::1]',
    'https://user:pass@api.provider.example', 'https://api.provider.example:444',
    'https://api.provider.example?path=secret', 'https://api.provider.example/#part',
  ])('rejects unsafe or non-base URL %s', (apiUrl) => {
    expect(() => parsePeakHoursDirectory([{ ...company, apiUrl }])).toThrow();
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

describe('public tariff catalogue transport', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends an unauthenticated bounded GET with no redirects', async () => {
    const fetch = vi.fn().mockResolvedValue(streamedResponse(JSON.stringify({ tariffs: [] })));
    vi.stubGlobal('fetch', fetch);
    expect(await fetchPeakHoursTariffJson('https://api.provider.example/tariffs/')).toEqual({ tariffs: [] });
    expect(fetch).toHaveBeenCalledWith('https://api.provider.example/tariffs/', expect.objectContaining({
      headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal),
    }));
  });

  it('rejects oversized responses before parsing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamedResponse('x'.repeat(4 * 1024 * 1024 + 1))));
    await expect(fetchPeakHoursTariffJson('https://api.provider.example/tariffs/')).rejects.toThrow('response limit');
  });
});
