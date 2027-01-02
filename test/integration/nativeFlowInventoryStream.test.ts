// @own-process PELS opens its HTTP client once per process, and only when no spec set one.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type Homey from 'homey';
import { classifyNativeWiringConflicts, readNativeWiringFlowFacts } from '../../lib/device/nativeWiringConflictProbe';
import {
  getRawFromHomeyApi, initHomeyHttpClient, readKeyedFromHomeyApi,
} from '../../lib/device/transport/managerHomeyApi';
import {
  ADVANCED_FLOW_API_PATH, FLOW_API_PATH, readFlowCapabilityWrites,
} from '../../lib/flowApi/readUserFlows';

const flatPath = '/api/' + FLOW_API_PATH;
const advancedPath = '/api/' + ADVANCED_FLOW_API_PATH;
const write = (capability = 'max_power_3000') => ({ id: 'homey:device:heater:' + capability });
const standardFlow = (capability = 'max_power_3000') => ({ actions: [write(capability)] });
const owner = { get: getRawFromHomeyApi, readKeyed: readKeyedFromHomeyApi };
const candidate = { id: 'heater', name: 'Heater', nativeWriteCapabilities: ['max_power_2000', 'max_power_3000'] };

function scan() {
  const info = vi.fn();
  return readNativeWiringFlowFacts(owner, { info }).then((result) => ({ result, info }));
}

describe('native Flow inventory over the Homey HTTP transport', () => {
  let server: http.Server;
  let requests: string[];
  let respond: (response: http.ServerResponse, url?: string) => void;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      requests.push(request.url ?? '');
      respond(response, request.url);
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    await initHomeyHttpClient({
      homey: {
        api: {
          getOwnerApiToken: async () => 'test-token',
          getLocalUrl: async () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        },
      },
    } as unknown as Homey.App);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  beforeEach(() => { requests = []; });

  it('keeps ordered Flow facts and only logs sizes and counts for streamed maps', async () => {
    const flat = Buffer.concat([
      Buffer.from(`{"shared":${JSON.stringify(standardFlow())},"__proto__":{"name":"💡`),
      Buffer.from([0xe2, 0x28, 0xa1]),
      Buffer.from(`","actions":[${JSON.stringify(write())}]},"disabled":{"enabled":false,"actions":null}}`),
    ]);
    const advanced = JSON.stringify({ shared: {
      name: 'Advanced', cards: { action: { ...write(), type: 'action' }, delay: { type: 'delay' } },
    } });
    const split = flat.indexOf(Buffer.from('💡')) + 1;
    const invalidSplit = flat.indexOf(0xe2) + 1;
    respond = (response, url) => {
      if (url === advancedPath) {
        response.end(advanced);
        return;
      }
      response.write(flat.subarray(0, split));
      setImmediate(() => {
        response.write(flat.subarray(split, invalidSplit));
        setImmediate(() => response.end(flat.subarray(invalidSplit)));
      });
    };

    const { result, info } = await scan();
    const reference = await readFlowCapabilityWrites({ get: getRawFromHomeyApi });
    expect(result).toMatchObject({ status: 'ok', facts: reference.status === 'ok' ? reference.facts : null });
    if (result.status !== 'ok') throw new Error('Expected readable Flows');
    const writes = result.facts.writes.get('heater')?.get('max_power_3000');
    expect([...writes ?? []]).toEqual([['shared', 'Advanced'], ['__proto__', '💡�(�']]);
    expect(requests).toEqual([flatPath, advancedPath, flatPath, advancedPath]);
    expect(info.mock.calls[0]).toEqual([{
      event: 'flow_inventory_read', streamed: true,
      flat: {
        outcome: 'ok', bodyBytes: flat.byteLength, flowCount: 3,
        readMs: expect.any(Number), validationMs: expect.any(Number), projectionMs: expect.any(Number),
      },
      advanced: {
        outcome: 'ok', bodyBytes: Buffer.byteLength(advanced), flowCount: 1,
        readMs: expect.any(Number), validationMs: expect.any(Number), projectionMs: expect.any(Number),
      },
    }]);
  });

  it.each([
    ['duplicate_key', '{"key":null,"k\\u0065y":{"cards":{}}}'],
    ['index_key', '{"4294967294":{"cards":{}}}'],
  ])('re-reads both inventories when an Advanced Flow map needs %s ordering', async (reason, advanced) => {
    const before = JSON.stringify({ old: standardFlow('max_power_2000') });
    const after = JSON.stringify({ current: standardFlow() });
    respond = (response, url) => {
      const flat = requests.length < 3 ? before : after;
      response.end(url === advancedPath ? advanced : flat);
    };

    const { result, info } = await scan();
    if (result.status !== 'ok') throw new Error('Expected readable Flows');
    expect(classifyNativeWiringConflicts(result.facts, [candidate], {}, { info })).toMatchObject({
      conflicts: [{ deviceId: 'heater', conflictingCapabilities: ['max_power_3000'] }],
    });
    expect(requests).toEqual([flatPath, advancedPath, flatPath, advancedPath]);
    expect(info.mock.calls).toHaveLength(2);
    expect(info.mock.calls[0]).toMatchObject([{
      event: 'flow_inventory_read',
      flat: { bodyBytes: Buffer.byteLength(after), flowCount: 1 },
      advanced: { bodyBytes: Buffer.byteLength(advanced), flowCount: 1 },
      fallback: {
        reason, flatBodyBytes: Buffer.byteLength(before), advancedBodyBytes: Buffer.byteLength(advanced),
      },
    }]);
  });

  it('uses the buffered pair immediately when a Flat Flow key requires it', async () => {
    const flat = '{"0":{"actions":[]}}';
    respond = (response, url) => { response.end(url === flatPath ? flat : '{}'); };
    const { result, info } = await scan();
    expect(result).toMatchObject({ status: 'ok' });
    expect(requests[0]).toBe(flatPath);
    expect(requests.slice(1).sort()).toEqual([advancedPath, flatPath]);
    expect(info.mock.calls[0]).toMatchObject([{
      fallback: { reason: 'index_key', flatBodyBytes: Buffer.byteLength(flat), advancedBodyBytes: null },
    }]);
  });

  it('keeps a Flat failure when Advanced contains a key that would normally require a re-read', async () => {
    const advanced = '{"duplicate":null,"duplicate":{"cards":{}}}';
    respond = (response, url) => {
      if (url === flatPath) response.writeHead(403);
      response.end(url === flatPath ? 'Forbidden' : advanced);
    };
    const { result, info } = await scan();
    expect(result).toEqual({ status: 'unknown', reason: expect.any(String) });
    expect(requests).toEqual([flatPath, advancedPath]);
    expect(info.mock.calls[0]).toMatchObject([{
      streamed: true,
      flat: { outcome: 'request_failed' },
      advanced: { outcome: 'duplicate_key', bodyBytes: Buffer.byteLength(advanced), flowCount: null },
    }]);
    expect(info.mock.calls[1]).toMatchObject([{ reason: expect.stringContaining('read manager/flow/flow/ failed') }]);
  });

  it('fails closed if a buffered re-read gets a request error', async () => {
    const flat = '{"0":{"actions":[]}}';
    respond = (response, url) => {
      if (url === flatPath && requests.length > 1) {
        response.writeHead(503);
        response.end('Unavailable');
      } else {
        response.end(url === flatPath ? flat : '{}');
      }
    };
    const { result, info } = await scan();
    expect(result).toEqual({ status: 'unknown', reason: expect.any(String) });
    expect(info.mock.calls[0]).toMatchObject([{
      flat: { outcome: 'request_failed', bodyBytes: 11, flowCount: null },
      advanced: { outcome: 'ok', bodyBytes: 2 },
      fallback: { reason: 'index_key', flatBodyBytes: Buffer.byteLength(flat), advancedBodyBytes: null },
    }]);
  });

  it.each([
    ['invalid_map', '[1,2]', 200, null],
    ['request_failed', '!', 503, null],
    ['request_failed', '{"bad":, "another":{"name":"💡"}}', 200, null],
    ['untrusted_map', '{"bad":null,"another":{"actions":[]}}', 200, 2],
  ])('fails closed for %s and records the independent Advanced read', async (outcome, body, code, flowCount) => {
    respond = (response, url) => {
      if (url === flatPath) {
        response.writeHead(code);
        response.write(body.slice(0, 12));
        setImmediate(() => response.end(body.slice(12)));
      } else {
        response.end('{}');
      }
    };

    const { result, info } = await scan();
    expect(result).toEqual({ status: 'unknown', reason: expect.any(String) });
    expect(requests).toEqual([flatPath, advancedPath]);
    expect(info.mock.calls[0]).toMatchObject([{
      event: 'flow_inventory_read',
      flat: { outcome, bodyBytes: Buffer.byteLength(body), flowCount },
      advanced: { outcome: 'ok', bodyBytes: 2, flowCount: 0 },
    }]);
  });

  it('rejects a valid JSON prefix on a truncated HTTP response', async () => {
    const flat = JSON.stringify({ completeJson: standardFlow() });
    respond = (response, url) => {
      if (url === advancedPath) {
        response.end('{}');
        return;
      }
      response.writeHead(200, { 'Content-Length': Buffer.byteLength(flat) + 10 });
      response.write(flat);
      setImmediate(() => response.destroy());
    };

    const { result, info } = await scan();
    expect(result).toEqual({ status: 'unknown', reason: expect.any(String) });
    expect(requests).toEqual([flatPath, advancedPath]);
    expect(info.mock.calls[0]).toMatchObject([{
      flat: { outcome: 'request_failed', bodyBytes: null, flowCount: null },
      advanced: { outcome: 'ok', bodyBytes: 2, flowCount: 0 },
    }]);
    expect(info.mock.calls[1]).toMatchObject([{ reason: expect.stringMatching(/aborted|socket hang up|ECONNRESET/i) }]);
  });
});
