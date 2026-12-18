/**
 * A local RFC 6455 server over `node:http` upgrade for the WebSocket client's
 * tests. It sends unmasked frames, unmasks the client's, and records whether
 * each client frame was masked, as a server must require.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

export type ClientFrame = { fin: boolean; opcode: number; masked: boolean; payload: Buffer };

export type TestConnection = {
  socket: Duplex;
  frames: ClientFrame[];
  /** Resolves with the next client frame of `opcode`, including any already received. */
  nextFrame: (opcode: number) => Promise<ClientFrame>;
  sendFrame: (opcode: number, payload: Buffer | string, fin?: boolean) => void;
};

export type TestServer = { url: string; httpServer: http.Server; close: () => Promise<void> };

export type TestServerBehaviour = {
  /** The accept key the server answers with; the correct one by default. */
  acceptKey?: (key: string) => string;
  onConnection?: (connection: TestConnection) => void;
};

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const acceptKeyFor = (key: string): string => createHash('sha1').update(key + ACCEPT_GUID).digest('base64');

export const serverFrame = (opcode: number, payload: Buffer | string, fin = true): Buffer => {
  const body = typeof payload === 'string' ? Buffer.from(payload) : payload;
  let header: Buffer;
  if (body.length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, body.length]);
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4);
    header.writeUInt8((fin ? 0x80 : 0) | opcode, 0);
    header.writeUInt8(126, 1);
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header.writeUInt8((fin ? 0x80 : 0) | opcode, 0);
    header.writeUInt8(127, 1);
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, body]);
};

const readClientFrame = (buffer: Buffer): { frame: ClientFrame; size: number } | null => {
  if (buffer.length < 2) return null;
  const first = buffer.readUInt8(0);
  const second = buffer.readUInt8(1);
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLength = masked ? 4 : 0;
  if (buffer.length < offset + maskLength + length) return null;
  const mask = buffer.subarray(offset, offset + maskLength);
  const payload = Buffer.from(buffer.subarray(offset + maskLength, offset + maskLength + length));
  if (masked) payload.forEach((byte, index) => { payload.writeUInt8(byte ^ mask.readUInt8(index & 3), index); });
  return {
    frame: { fin: (first & 0x80) !== 0, opcode: first & 0x0f, masked, payload },
    size: offset + maskLength + length,
  };
};

const createConnection = (socket: Duplex): TestConnection => {
  const frames: ClientFrame[] = [];
  const waiters: Array<{ opcode: number; resolve: (frame: ClientFrame) => void }> = [];
  let received = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    for (let read = readClientFrame(received); read; read = readClientFrame(received)) {
      received = received.subarray(read.size);
      const { frame } = read;
      frames.push(frame);
      const waiter = waiters.findIndex((entry) => entry.opcode === frame.opcode);
      if (waiter >= 0) waiters.splice(waiter, 1)[0]?.resolve(frame);
    }
  });
  socket.on('error', () => undefined);
  return {
    socket,
    frames,
    nextFrame: (opcode) => {
      const seen = frames.find((frame) => frame.opcode === opcode);
      if (seen) {
        frames.splice(frames.indexOf(seen), 1);
        return Promise.resolve(seen);
      }
      return new Promise((resolve) => waiters.push({ opcode, resolve }));
    },
    sendFrame: (opcode, payload, fin = true) => { socket.write(serverFrame(opcode, payload, fin)); },
  };
};

export const startWebSocketTestServer = async (behaviour: TestServerBehaviour = {}): Promise<TestServer> => {
  const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const sockets = new Set<Duplex>();
  httpServer.on('upgrade', (req, socket) => {
    sockets.add(socket);
    const key = String(req.headers['sec-websocket-key']);
    const accept = (behaviour.acceptKey ?? acceptKeyFor)(key);
    socket.write([
      'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`, '', '',
    ].join('\r\n'));
    behaviour.onConnection?.(createConnection(socket));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    httpServer,
    close: async () => {
      sockets.forEach((socket) => socket.destroy());
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
};
