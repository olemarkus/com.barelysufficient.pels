/**
 * HTTP requests over `node:http` and `node:https`, which the app process loads
 * anyway. Node's global `fetch` loads its bundled HTTP client on first use and
 * keeps it resident for the life of the process (about 4 to 6 MB), so runtime
 * code uses this helper instead (`no-restricted-globals` in `eslint.config.mjs`).
 *
 * It mirrors the part of `fetch` the app used: the same default `User-Agent`
 * and `Accept`, rejection with the signal's reason on abort (a
 * `AbortSignal.timeout` rejects with a `TimeoutError`), and a network failure
 * as a rejection, not a status. Redirects are never followed. The body is read
 * whole before the promise resolves, so an abort signal bounds the body too.
 */
import http from 'node:http';
import https from 'node:https';

export type HttpRequest = {
  method?: 'GET' | 'POST';
  headers?: Readonly<Record<string, string>>;
  /** Text is sent as UTF-8; bytes are sent as they are. */
  body?: string | Uint8Array<ArrayBuffer>;
  signal?: AbortSignal;
  /** Reject a 3xx as a network failure, like `fetch`'s `redirect: 'error'`. Otherwise a 3xx resolves. */
  rejectRedirects?: boolean;
  /**
   * Reject with `HttpResponseTooLargeError` once a 2xx body passes this many
   * bytes, before anything larger is buffered. Any other status then resolves
   * with an empty body: the status is the answer.
   */
  maxBodyBytes?: number;
};

export type HttpResponse = {
  status: number;
  ok: boolean;
  statusText: string;
  headers: { get: (name: string) => string | null };
  text: () => Promise<string>;
  json: () => Promise<unknown>;
};

/** The request function, for owners that take it as a dependency. */
export type HttpRequester = (url: string | URL, request?: HttpRequest) => Promise<HttpResponse>;

export class HttpResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response body exceeds ${maxBytes} bytes`);
    this.name = 'HttpResponseTooLargeError';
  }
}

// The headers `fetch` sent when a caller did not set them.
const DEFAULT_HEADERS = { 'User-Agent': 'node', Accept: '*/*' } as const;

const isStatusIn = (status: number, from: number): boolean => status >= from && status < from + 100;

const toResponse = (res: http.IncomingMessage, body: Buffer): HttpResponse => {
  const status = res.statusCode ?? 0;
  const text = body.toString('utf8');
  return {
    status,
    ok: isStatusIn(status, 200),
    statusText: res.statusMessage ?? '',
    headers: {
      get: (name) => {
        const value = res.headers[name.toLowerCase()];
        if (value === undefined) return null;
        return Array.isArray(value) ? value.join(', ') : value;
      },
    },
    text: () => Promise.resolve(text),
    json: () => Promise.resolve().then(() => JSON.parse(text) as unknown),
  };
};

const selectTransport = (url: URL): typeof http | typeof https | null => {
  if (url.protocol === 'https:') return https;
  if (url.protocol === 'http:') return http;
  return null;
};

const toBodyBuffer = (body: string | Uint8Array<ArrayBuffer>): Buffer => (
  typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
);

export const httpRequest: HttpRequester = (url, request = {}) => {
  const target = typeof url === 'string' ? new URL(url) : url;
  const transport = selectTransport(target);
  if (!transport) return Promise.reject(new TypeError(`Unsupported protocol ${target.protocol}`));
  const { signal } = request;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const body = request.body === undefined ? undefined : toBodyBuffer(request.body);

  return new Promise<HttpResponse>((resolve, reject) => {
    const req = transport.request(target, {
      method: request.method ?? 'GET',
      headers: {
        ...DEFAULT_HEADERS,
        ...request.headers,
        ...(body === undefined ? {} : { 'Content-Length': String(body.byteLength) }),
      },
    });
    const onAbort = (): void => fail(signal?.reason);
    const fail = (error: unknown): void => {
      signal?.removeEventListener('abort', onAbort);
      req.destroy();
      reject(error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', fail);
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      if (request.rejectRedirects && isStatusIn(status, 300)) {
        fail(new Error(`Unexpected redirect (HTTP ${status})`));
        return;
      }
      const { maxBodyBytes } = request;
      const keepBody = maxBodyBytes === undefined || isStatusIn(status, 200);
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        if (!keepBody) return;
        bytes += chunk.byteLength;
        if (maxBodyBytes !== undefined && bytes > maxBodyBytes) {
          fail(new HttpResponseTooLargeError(maxBodyBytes));
          return;
        }
        // eslint-disable-next-line functional/immutable-data -- Chunks accumulate locally while the body streams in.
        chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('end', () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(toResponse(res, Buffer.concat(chunks)));
      });
      // A connection that drops mid-body closes without `end`.
      res.on('close', () => {
        if (!res.complete) fail(new Error('Connection closed before the response ended'));
      });
    });
    req.end(body);
  });
};
