import type { Mock } from 'vitest';
import https from 'https';
import { httpsGetJson } from '../../lib/utils/httpClient';

// Mock the https outward seam (same shape as prices.test.ts).
vi.mock('https', () => ({
  default: {
    get: vi.fn(),
  },
}));

const mockGet = https.get as unknown as Mock;

const PRICE_URL = 'https://www.hvakosterstrommen.no/api/v1/prices/2026/06-30_NO3.json';

type Recorded = { url: string; options: { rejectUnauthorized?: boolean; ca?: string } };

type Outcome =
  | { ok: true; status?: number; body?: unknown }
  | { ok: false; code: string; message?: string };

// A response whose `on('data'|'end')` fire synchronously, like the real mock helper.
const successResponse = (status: number, body: unknown) => ({
  statusCode: status,
  statusMessage: status === 200 ? 'OK' : 'Error',
  on: vi.fn((event: string, cb: (chunk?: string) => void) => {
    if (event === 'data') cb(JSON.stringify(body));
    if (event === 'end') cb();
  }),
});

// A request that fires its 'error' handler synchronously on registration —
// httpsGetJson attaches `req.on('error', …)` right after https.get returns.
const erroringRequest = (code: string, message: string) => {
  const req: Record<string, unknown> = { setTimeout: vi.fn(), destroy: vi.fn() };
  req.on = vi.fn((event: string, handler: (err: NodeJS.ErrnoException) => void) => {
    if (event === 'error') {
      const err = new Error(message) as NodeJS.ErrnoException;
      err.code = code;
      handler(err);
    }
    return req;
  });
  return req;
};

// Drive https.get through an ordered list of per-call outcomes; record each call's TLS options.
const installOutcomes = (outcomes: Outcome[]): Recorded[] => {
  const calls: Recorded[] = [];
  let index = 0;
  mockGet.mockImplementation((url: string, options: Recorded['options'], callback: (res: unknown) => void) => {
    const outcome = outcomes[Math.min(index, outcomes.length - 1)];
    index += 1;
    calls.push({ url, options });
    if (outcome.ok) {
      callback(successResponse(outcome.status ?? 200, outcome.body ?? []));
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    }
    return erroringRequest(outcome.code, outcome.message ?? 'error');
  });
  return calls;
};

const SSL_CODE = 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'; // the exact code seen against the live cert

describe('httpsGetJson certificate verification', () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it('verifies the host against the standard trust store', async () => {
    const calls = installOutcomes([{ ok: true, body: [{ NOK_per_kWh: 0.35 }] }]);

    const result = await httpsGetJson(PRICE_URL);

    expect(calls).toHaveLength(1);
    expect(calls[0].options.rejectUnauthorized).toBe(true);
    expect(calls[0].options.ca).toBeUndefined();
    expect(result).toEqual([{ NOK_per_kWh: 0.35 }]);
  });

  it('refuses a chain the standard trust store does not verify, with no second request', async () => {
    const calls = installOutcomes([
      { ok: false, code: SSL_CODE },
      { ok: true, body: { unverified: true } },
    ]);

    await expect(httpsGetJson(PRICE_URL)).rejects.toMatchObject({ code: SSL_CODE });
    expect(calls).toHaveLength(1);
    expect(calls[0].options.rejectUnauthorized).toBe(true);
    expect(calls[0].options.ca).toBeUndefined();
  });

  it('rejects a network error', async () => {
    const calls = installOutcomes([{ ok: false, code: 'ECONNRESET', message: 'socket hang up' }]);

    await expect(httpsGetJson(PRICE_URL)).rejects.toThrow('socket hang up');
    expect(calls).toHaveLength(1);
  });

  it('rejects a 404 with a NotFoundError carrying statusCode 404', async () => {
    installOutcomes([{ ok: true, status: 404 }]);

    await expect(httpsGetJson(PRICE_URL)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('rejects a non-200, non-404 response', async () => {
    const calls = installOutcomes([{ ok: true, status: 500 }]);

    await expect(httpsGetJson(PRICE_URL)).rejects.toThrow('HTTP 500');
    expect(calls).toHaveLength(1);
  });
});
