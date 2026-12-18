import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { startWebSocketTestServer, type TestConnection, type TestServer } from '../helpers/webSocketTestServer';

// The live feed must reach Homey without Node's WebSocket, whose first touch
// loads Node's bundled HTTP client into the app process. The test runner has
// already loaded that client, so the feed runs in a fresh Node process, bundled
// as CommonJS like the app build, against a server speaking just enough
// Engine.IO and Socket.IO for the feed to subscribe.

const TEXT = 1;
const repoRoot = process.cwd();

const childEntry = `
import { createDeviceLiveFeed } from ${JSON.stringify(path.join(repoRoot, 'lib/device/liveFeed'))};

const noop = () => undefined;
const structuredLog = new Proxy({}, { get: () => noop });
const homey = {
  api: { getOwnerApiToken: async () => 'token', getLocalUrl: async () => process.env.FEED_URL },
  cloud: { getHomeyId: async () => 'homey-id' },
};
const feed = createDeviceLiveFeed({
  homey: homey as never,
  logger: { log: noop, error: noop, structuredLog } as never,
  callbacks: { onDeviceUpdate: noop, onDeviceInventoryChanged: async () => undefined },
});

void (async () => {
  await feed.start();
  const deadline = Date.now() + 10_000;
  while (feed.getHealth().lastLiveEventMs === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const health = feed.getHealth();
  const undiciLoaded = process.moduleLoadList.some((name) => name.includes('internal/deps/undici/undici'));
  process.stdout.write(JSON.stringify({
    state: health.subscriptionState, received: health.lastLiveEventMs !== null, undiciLoaded,
  }));
  await feed.stop();
  process.exit(0);
})();
`;

/** Answers the feed's Engine.IO open, Socket.IO connects, handshake and subscribe. */
const serveHomeyFeed = async (connection: TestConnection): Promise<void> => {
  const send = (message: string) => connection.sendFrame(TEXT, message);
  send(`0${JSON.stringify({ sid: 'engine', upgrades: [], pingInterval: 25_000, pingTimeout: 20_000, maxPayload: 1e6 })}`);
  for (;;) {
    const message = (await connection.nextFrame(TEXT)).payload.toString();
    if (message === '40') send('40{"sid":"root"}');
    const namespaceConnect = /^40(\/[^,]+),/.exec(message);
    if (namespaceConnect) send(`40${namespaceConnect[1]},{"sid":"api"}`);
    const event = /^42(?:(\/[^,]+),)?(\d+)(\[.*)$/.exec(message);
    if (!event) continue;
    const [, namespace = '', id, body] = event;
    const [name] = JSON.parse(body ?? '[]') as [string];
    const prefix = namespace ? `${namespace},` : '';
    if (name === 'handshakeClient') send(`43${id}[null,{"namespace":"/api"}]`);
    if (name === 'subscribe') {
      send(`43${prefix}${id}[null]`);
      // After the feed has attached its listener, which it does once the ack resolves.
      setTimeout(() => send(`42${prefix}["homey:manager:devices","device.update",{"id":"device-1"}]`), 100);
    }
  }
};

describe('live feed WebSocket footprint', () => {
  let server: TestServer | null = null;
  let buildDir: string | null = null;

  afterEach(async () => {
    await server?.close();
    if (buildDir) rmSync(buildDir, { recursive: true, force: true });
  });

  it('subscribes and receives events without loading Node\'s bundled HTTP client', async () => {
    server = await startWebSocketTestServer({ onConnection: (connection) => { void serveHomeyFeed(connection); } });
    buildDir = mkdtempSync(path.join(tmpdir(), 'pels-live-feed-'));
    const bundle = path.join(buildDir, 'liveFeedChild.js');
    buildSync({
      stdin: { contents: childEntry, loader: 'ts', resolveDir: repoRoot },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      outfile: bundle,
      logLevel: 'silent',
    });

    const output = await new Promise<string>((resolve, reject) => {
      // A clean environment: the child must not inherit the test runner's hooks.
      const child = spawn(process.execPath, [bundle], {
        env: {
          PATH: process.env.PATH,
          NODE_PATH: path.join(repoRoot, 'node_modules'),
          FEED_URL: server!.url.replace(/^ws:/, 'http:'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`child exited ${code}: ${stderr}`))));
    });

    expect(JSON.parse(output)).toEqual({ state: 'subscribed', received: true, undiciLoaded: false });
  }, 30_000);
});
