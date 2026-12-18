import {
  NodeWebSocket, type WebSocketCloseEvent, type WebSocketErrorEvent, type WebSocketMessageEvent,
} from '../../lib/device/webSocketClient';
import { startWebSocketTestServer, type TestConnection, type TestServer } from '../helpers/webSocketTestServer';

const TEXT = 1;
const BINARY = 2;
const CONTINUATION = 0;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

type Recorded = {
  socket: NodeWebSocket;
  opened: Promise<void>;
  closed: Promise<WebSocketCloseEvent>;
  messages: Array<string | ArrayBuffer>;
  errors: WebSocketErrorEvent[];
  nextMessage: () => Promise<string | ArrayBuffer>;
};

const record = (url: string): Recorded => {
  const socket = new NodeWebSocket(url);
  const messages: Array<string | ArrayBuffer> = [];
  const errors: WebSocketErrorEvent[] = [];
  let waiting: ((data: string | ArrayBuffer) => void) | null = null;
  socket.onmessage = (event: WebSocketMessageEvent) => {
    messages.push(event.data);
    waiting?.(event.data);
    waiting = null;
  };
  socket.onerror = (event) => { errors.push(event); };
  return {
    socket,
    messages,
    errors,
    opened: new Promise((resolve) => { socket.onopen = resolve; }),
    closed: new Promise((resolve) => { socket.onclose = resolve; }),
    nextMessage: () => new Promise((resolve) => { waiting = resolve; }),
  };
};

let server: TestServer | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
});

const connect = async (): Promise<{ client: Recorded; connection: TestConnection }> => {
  let connected: (connection: TestConnection) => void = () => undefined;
  const connection = new Promise<TestConnection>((resolve) => { connected = resolve; });
  server = await startWebSocketTestServer({ onConnection: (opened) => connected(opened) });
  const client = record(`${server.url}/socket.io/?EIO=4&transport=websocket`);
  await client.opened;
  return { client, connection: await connection };
};

describe('NodeWebSocket', () => {
  it('completes the handshake and exchanges masked text and binary messages', async () => {
    const { client, connection } = await connect();
    expect(client.socket.readyState).toBe(NodeWebSocket.OPEN);

    client.socket.send('hello');
    const text = await connection.nextFrame(TEXT);
    expect(text).toMatchObject({ fin: true, masked: true });
    expect(text.payload.toString()).toBe('hello');

    client.socket.send(new Uint8Array([1, 2, 3]));
    const binary = await connection.nextFrame(BINARY);
    expect(binary.masked).toBe(true);
    expect([...binary.payload]).toEqual([1, 2, 3]);

    const textMessage = client.nextMessage();
    connection.sendFrame(TEXT, 'æøå');
    await expect(textMessage).resolves.toBe('æøå');

    const binaryMessage = client.nextMessage();
    connection.sendFrame(BINARY, Buffer.from([9, 8, 7]));
    const data = await binaryMessage;
    expect(data).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(data as ArrayBuffer)]).toEqual([9, 8, 7]);
  });

  it('reassembles fragmented messages and carries messages over 64 KiB both ways', async () => {
    const { client, connection } = await connect();
    const fragmented = client.nextMessage();
    connection.sendFrame(TEXT, 'one ', false);
    connection.sendFrame(PING, 'between');
    connection.sendFrame(CONTINUATION, 'two ', false);
    connection.sendFrame(CONTINUATION, 'three');
    await expect(fragmented).resolves.toBe('one two three');

    const large = 'x'.repeat(200 * 1024);
    const received = client.nextMessage();
    connection.sendFrame(TEXT, large);
    await expect(received).resolves.toBe(large);

    client.socket.send(large);
    const sent = await connection.nextFrame(TEXT);
    expect(sent.masked).toBe(true);
    expect(sent.payload.toString()).toBe(large);
  });

  it('answers a ping with a pong carrying the same payload', async () => {
    const { connection } = await connect();
    connection.sendFrame(PING, 'are you there');
    const pong = await connection.nextFrame(PONG);
    expect(pong.masked).toBe(true);
    expect(pong.payload.toString()).toBe('are you there');
  });

  it('echoes a server close and reports its code and reason as a clean close', async () => {
    const { client, connection } = await connect();
    const close = Buffer.alloc(2 + 'going away'.length);
    close.writeUInt16BE(1001, 0);
    close.write('going away', 2);
    connection.sendFrame(CLOSE, close);
    const echoed = await connection.nextFrame(CLOSE);
    expect(echoed.payload.readUInt16BE(0)).toBe(1001);
    connection.socket.end();
    await expect(client.closed).resolves.toMatchObject({ code: 1001, reason: 'going away', wasClean: true });
    expect(client.socket.readyState).toBe(NodeWebSocket.CLOSED);
    expect(client.errors).toEqual([]);
  });

  it('sends a close frame on close() and reports the close once the server answers', async () => {
    const { client, connection } = await connect();
    client.socket.close(1000, 'done');
    expect(client.socket.readyState).toBe(NodeWebSocket.CLOSING);
    const sent = await connection.nextFrame(CLOSE);
    expect(sent.masked).toBe(true);
    expect(sent.payload.readUInt16BE(0)).toBe(1000);
    expect(sent.payload.subarray(2).toString()).toBe('done');
    connection.sendFrame(CLOSE, sent.payload);
    connection.socket.end();
    await expect(client.closed).resolves.toMatchObject({ code: 1000, reason: 'done', wasClean: true });
    client.socket.send('ignored after close');
  });

  it('reports an abnormal close when the connection ends without a close frame', async () => {
    const { client, connection } = await connect();
    connection.socket.destroy();
    await expect(client.closed).resolves.toMatchObject({ code: 1006, wasClean: false });
  });

  it('fails the connection on a frame the protocol forbids', async () => {
    const { client, connection } = await connect();
    connection.sendFrame(CONTINUATION, 'no message to continue');
    const failed = await connection.nextFrame(CLOSE);
    expect(failed.payload.readUInt16BE(0)).toBe(1002);
    await expect(client.closed).resolves.toMatchObject({ code: 1006, wasClean: false });
    expect(client.errors).toHaveLength(1);
  });

  it('rejects an upgrade answered with a wrong accept key', async () => {
    server = await startWebSocketTestServer({ acceptKey: () => 'not-the-key' });
    const client = record(server.url);
    const opened = vi.fn();
    client.socket.onopen = opened;
    await expect(client.closed).resolves.toMatchObject({ code: 1006, wasClean: false });
    expect(opened).not.toHaveBeenCalled();
    expect(client.errors[0]?.message).toContain('accept key');
  });

  it('rejects a server that does not upgrade, and a refused connection', async () => {
    server = await startWebSocketTestServer();
    server.httpServer.removeAllListeners('upgrade');
    const notUpgraded = record(server.url);
    await expect(notUpgraded.closed).resolves.toMatchObject({ code: 1006, wasClean: false });
    expect(notUpgraded.errors).toHaveLength(1);

    const url = server.url;
    await server.close();
    server = null;
    const refused = record(url);
    await expect(refused.closed).resolves.toMatchObject({ code: 1006, wasClean: false });
    expect(refused.errors[0]?.error).toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('closes before the connection opens without opening', async () => {
    server = await startWebSocketTestServer();
    const client = record(server.url);
    const opened = vi.fn();
    client.socket.onopen = opened;
    expect(() => client.socket.send('too early')).toThrow();
    client.socket.close();
    await expect(client.closed).resolves.toMatchObject({ code: 1006, wasClean: false });
    expect(opened).not.toHaveBeenCalled();
  });
});
