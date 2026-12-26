import https from 'https';
import { getLogger } from '../logging/logger';
import { FALLBACK_ROOT_CERTS } from './fallbackRootCerts';

const httpLogger = getLogger('utils/http');

export type HttpsJsonOptions = {
  fallbackRootHosts?: string[];
  timeoutMs?: number;
};

class NotFoundError extends Error {
  public readonly statusCode = 404;
}

type TlsStrategy = {
  name: string;
  /** The roots to verify against; the standard trust store when absent. */
  ca?: string;
};

/**
 * Ordered TLS strategies. The certificate is verified in every one. The next
 * is tried only when the current one fails with an SSL/cert error; any other
 * failure (network, timeout, non-200) rejects immediately, because other roots
 * would not fix it.
 *
 * 1. default-ca: the standard trust store, which normally succeeds outright.
 * 2. fallback-roots: the roots in `fallbackRootCerts.ts`, only for
 *    `fallbackRootHosts`. For a Homey whose trust store lacks a root the
 *    host's chain needs.
 *
 * A chain that neither verifies is refused: the request fails and no data is
 * read from a host whose identity is unproven.
 */
function buildTlsStrategies(usesFallbackRoots: boolean): TlsStrategy[] {
  return [
    { name: 'default-ca' },
    ...(usesFallbackRoots ? [{ name: 'fallback-roots', ca: FALLBACK_ROOT_CERTS }] : []),
  ];
}

/**
  * Make an HTTPS GET request and parse the JSON response.
  * Tries the standard trust store first, then (for fallback-root hosts) the
  * fallback roots, the second only on a TLS verification error. See
  * `buildTlsStrategies` for the ordering and rationale.
  */
export function httpsGetJson(url: string, options: HttpsJsonOptions = {}): Promise<unknown> {
  const {
    fallbackRootHosts = ['hvakosterstrommen.no'],
    timeoutMs = 10000,
  } = options;

  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const usesFallbackRoots = fallbackRootHosts.some((host) => (
      urlObj.hostname === host || urlObj.hostname.endsWith(`.${host}`)
    ));
    const strategies = buildTlsStrategies(usesFallbackRoots);

    const attempt = (index: number): void => {
      const strategy = strategies[index];
      if (!strategy) {
        reject(new Error('no HTTPS strategy left to try'));
        return;
      }
      const req = https.get(
        url,
        {
          headers: { Accept: 'application/json' },
          rejectUnauthorized: true,
          ...(strategy.ca === undefined ? {} : { ca: strategy.ca }),
        },
        (res) => {
          if (res.statusCode === 404) {
            reject(new NotFoundError('Not found'));
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
            return;
          }

          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            try {
              resolve(JSON.parse(data));
            } catch (_e) {
              reject(new Error('Failed to parse JSON response'));
            }
          });
        },
      );

      req.on('error', (err: NodeJS.ErrnoException) => {
        const next = strategies[index + 1];
        if (next && isSslError(err)) {
          const reason = err.code ?? 'certificate error';
          // Log host only (not the full URL) — httpsGetJson is generic and a URL may carry query secrets.
          httpLogger.warn({
            event: 'https_tls_verification_fallback',
            host: urlObj.host,
            strategy: strategy.name,
            nextStrategy: next.name,
            reason,
          });
          attempt(index + 1);
          return;
        }
        reject(err);
      });

      req.setTimeout(timeoutMs, () => {
        req.destroy();
        reject(new Error('Request timeout'));
      });
    };

    attempt(0);
  });
}

/**
 * Check if an error is an SSL/TLS certificate error.
 */
export function isSslError(err: NodeJS.ErrnoException): boolean {
  const sslErrorCodes = [
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'CERT_CHAIN_TOO_LONG',
    'CERT_REVOKED',
    'CERT_UNTRUSTED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
  ];
  return sslErrorCodes.includes(err.code || '') || (err.message || '').includes('certificate');
}
