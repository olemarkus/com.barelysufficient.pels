import type { Mock } from 'vitest';
import { X509Certificate } from 'node:crypto';
import https from 'https';
import { FALLBACK_ROOT_CERTS } from '../../lib/utils/fallbackRootCerts';
import { httpsGetJson } from '../../lib/utils/httpClient';
import { captureLogger } from '../utils/loggerCapture';

// Mock the https outward seam (same shape as prices.test.ts).
vi.mock('https', () => ({
  default: {
    get: vi.fn(),
  },
}));

const mockGet = https.get as unknown as Mock;

const PRICE_URL = 'https://www.hvakosterstrommen.no/api/v1/prices/2026/06-30_NO3.json';
const OTHER_URL = 'https://example.com/data.json';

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

describe('httpsGetJson TLS strategy escalation', () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it('tries the default trust store first for the price host and uses it when it works', async () => {
    const calls = installOutcomes([{ ok: true, body: [{ NOK_per_kWh: 0.35 }] }]);

    const result = await httpsGetJson(PRICE_URL);

    expect(calls).toHaveLength(1);
    expect(calls[0].options.rejectUnauthorized).toBe(true);
    expect(calls[0].options.ca).toBeUndefined(); // default store, not the fallback roots
    expect(result).toEqual([{ NOK_per_kWh: 0.35 }]);
  });

  it('verifies against the fallback roots when the default store fails TLS', async () => {
    const capture = captureLogger('info', []);
    const calls = installOutcomes([
      { ok: false, code: SSL_CODE },
      { ok: true, body: [{ ok: 1 }] },
    ]);

    const result = await httpsGetJson(PRICE_URL);

    expect(calls).toHaveLength(2);
    expect(calls[0].options.ca).toBeUndefined();
    expect(calls[1].options.ca).toBe(FALLBACK_ROOT_CERTS);
    expect(calls[1].options.rejectUnauthorized).toBe(true);
    expect(result).toEqual([{ ok: 1 }]);
    // One TLS fallback occurred → exactly one diagnostic emitted. Assert the
    // structural fact, not the log wording (the call-option asserts above
    // already prove the default → fallback-roots escalation).
    expect(capture.findEvents('https_tls_verification_fallback')).toEqual([
      expect.objectContaining({ strategy: 'default-ca', nextStrategy: 'fallback-roots' }),
    ]);
    capture.restore();
  });

  it('refuses a chain that neither the default store nor the fallback roots verify', async () => {
    const calls = installOutcomes([
      { ok: false, code: SSL_CODE },
      { ok: false, code: SSL_CODE },
      { ok: true, body: { unverified: true } },
    ]);

    await expect(httpsGetJson(PRICE_URL)).rejects.toMatchObject({ code: SSL_CODE });
    expect(calls).toHaveLength(2); // default + fallback roots; no unverified request follows
    expect(calls.every((c) => c.options.rejectUnauthorized === true)).toBe(true);
  });

  it('refuses a failed chain from any other host without trying the fallback roots', async () => {
    const calls = installOutcomes([
      { ok: false, code: SSL_CODE },
      { ok: true, body: [] },
    ]);

    await expect(httpsGetJson(OTHER_URL)).rejects.toMatchObject({ code: SSL_CODE });
    expect(calls).toHaveLength(1);
    expect(calls[0].options.ca).toBeUndefined();
    expect(calls[0].options.rejectUnauthorized).toBe(true);
  });

  it('does not escalate on a non-TLS error — rejects immediately', async () => {
    const calls = installOutcomes([{ ok: false, code: 'ECONNRESET', message: 'socket hang up' }]);

    await expect(httpsGetJson(PRICE_URL)).rejects.toThrow('socket hang up');
    expect(calls).toHaveLength(1); // no fallback attempted
  });

  it('rejects a 404 with a NotFoundError carrying statusCode 404', async () => {
    installOutcomes([{ ok: true, status: 404 }]);

    await expect(httpsGetJson(PRICE_URL)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('rejects a non-200, non-404 response without escalating', async () => {
    const calls = installOutcomes([{ ok: true, status: 500 }]);

    await expect(httpsGetJson(PRICE_URL)).rejects.toThrow('HTTP 500');
    expect(calls).toHaveLength(1);
  });
});

describe('fallback root certificates', () => {
  const roots = FALLBACK_ROOT_CERTS.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];

  it('are self-signed certificate authorities, each listed once', () => {
    const certificates = roots.map((pem) => new X509Certificate(pem));

    expect(certificates).toHaveLength(8);
    expect(new Set(certificates.map((certificate) => certificate.fingerprint256)).size).toBe(8);
    for (const certificate of certificates) {
      expect(certificate.ca).toBe(true);
      expect(certificate.subject).toBe(certificate.issuer);
      expect(certificate.verify(certificate.publicKey)).toBe(true);
    }
  });
});
