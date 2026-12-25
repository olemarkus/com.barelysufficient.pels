import http from 'node:http';
import type { AddressInfo } from 'node:net';

type HttpRequestModule = typeof import('../../lib/utils/httpRequest');

// `test/setup.ts` stubs the helper for every other spec; this one exercises it.
let httpRequest: HttpRequestModule['httpRequest'];
let HttpResponseTooLargeError: HttpRequestModule['HttpResponseTooLargeError'];

beforeAll(async () => {
  ({ httpRequest, HttpResponseTooLargeError } = await vi.importActual<HttpRequestModule>('../../lib/utils/httpRequest'));
});

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let handler: Handler;
let baseUrl: string;

beforeEach(async () => {
  handler = (_req, res) => res.end();
  server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const readBody = (req: http.IncomingMessage): Promise<string> => new Promise((resolve) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

describe('httpRequest', () => {
  it('sends the method, headers and body, and reads status, headers and JSON', async () => {
    let seen: { method?: string; headers?: http.IncomingHttpHeaders; body?: string } = {};
    handler = (req, res) => {
      void readBody(req).then((body) => {
        seen = { method: req.method, headers: req.headers, body };
        res.writeHead(201, 'Made', { 'Content-Type': 'application/json', 'X-Homey-ID': 'h1' });
        res.end('{"answer":42}');
      });
    };
    const response = await httpRequest(`${baseUrl}/api/x`, {
      method: 'POST', headers: { Authorization: 'Bearer k' }, body: '{"q":"æ"}',
    });
    expect(response).toMatchObject({ status: 201, ok: true, statusText: 'Made' });
    expect(response.headers.get('x-homey-id')).toBe('h1');
    expect(response.headers.get('X-Missing')).toBeNull();
    await expect(response.json()).resolves.toEqual({ answer: 42 });
    expect(seen).toMatchObject({ method: 'POST', body: '{"q":"æ"}' });
    expect(seen.headers).toMatchObject({
      authorization: 'Bearer k', 'user-agent': 'node', accept: '*/*', 'content-length': '10',
    });
  });

  it('sends a byte body as it is', async () => {
    const bytes = new Uint8Array([0x00, 0xff, 0x80, 0x0a, 0xc3]);
    let received: Buffer | null = null;
    handler = (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received = Buffer.concat(chunks);
        res.end();
      });
    };
    await httpRequest(`${baseUrl}/push`, { method: 'POST', body: bytes });
    expect(received).toEqual(Buffer.from(bytes));
  });

  it('resolves an error status with its body, and rejects unreadable JSON on read', async () => {
    handler = (_req, res) => { res.writeHead(503); res.end('down'); };
    const response = await httpRequest(baseUrl);
    expect(response).toMatchObject({ status: 503, ok: false });
    await expect(response.text()).resolves.toBe('down');
    await expect(response.json()).rejects.toThrow(SyntaxError);
  });

  it('returns a redirect unfollowed, or rejects it when asked', async () => {
    handler = (_req, res) => { res.writeHead(302, { Location: '/elsewhere' }); res.end(); };
    await expect(httpRequest(baseUrl)).resolves.toMatchObject({ status: 302, ok: false });
    await expect(httpRequest(baseUrl, { rejectRedirects: true })).rejects.toThrow('Unexpected redirect');
  });

  it('rejects with the timeout signal reason when the body does not finish in time', async () => {
    handler = (_req, res) => { res.writeHead(200); res.write('partial'); };
    await expect(httpRequest(baseUrl, { signal: AbortSignal.timeout(50) }))
      .rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('rejects an already aborted signal without sending', async () => {
    const requests = vi.fn();
    handler = (_req, res) => { requests(); res.end(); };
    const controller = new AbortController();
    controller.abort();
    await expect(httpRequest(baseUrl, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).not.toHaveBeenCalled();
  });

  it('rejects a network failure', async () => {
    const closed = `${baseUrl}/`;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(httpRequest(closed)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  it('rejects a connection that drops mid-body', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('short');
      setTimeout(() => res.socket?.destroy(), 10);
    };
    await expect(httpRequest(baseUrl)).rejects.toThrow();
  });

  it('caps a successful body, but answers an error status without its body', async () => {
    handler = (req, res) => {
      res.writeHead(req.url === '/missing' ? 404 : 200);
      res.end('x'.repeat(2048));
    };
    await expect(httpRequest(baseUrl, { maxBodyBytes: 1024 })).rejects.toBeInstanceOf(HttpResponseTooLargeError);
    const missing = await httpRequest(`${baseUrl}/missing`, { maxBodyBytes: 1024 });
    expect(missing).toMatchObject({ status: 404, ok: false });
    await expect(missing.text()).resolves.toBe('');
    await expect((await httpRequest(baseUrl, { maxBodyBytes: 2048 })).text()).resolves.toHaveLength(2048);
  });

  it('rejects a protocol it cannot speak', async () => {
    await expect(httpRequest('ftp://example.invalid/')).rejects.toThrow('Unsupported protocol');
  });
});
