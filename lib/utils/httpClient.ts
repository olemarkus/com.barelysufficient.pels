import https from 'https';

const REQUEST_TIMEOUT_MS = 10000;

class NotFoundError extends Error {
  public readonly statusCode = 404;
}

/**
 * Make an HTTPS GET request and parse the JSON response. The host's
 * certificate is verified against the standard trust store; a chain that does
 * not verify fails the request, and no data is read from it.
 */
export function httpsGetJson(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { Accept: 'application/json' }, rejectUnauthorized: true },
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

    req.on('error', reject);

    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
  });
}
