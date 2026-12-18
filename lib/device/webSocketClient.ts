/**
 * A minimal RFC 6455 WebSocket client over `node:http`/`node:https` upgrade,
 * for socket.io's standalone client (see `socketIoWebSocket.ts`). It offers
 * only the surface that client's websocket transport uses: the constructor,
 * `binaryType`, the four `on*` handlers, `send` and `close`. No extensions are
 * negotiated, so frames are never compressed.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

const ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
// How long a close handshake may wait for the server before the socket is dropped.
const CLOSE_TIMEOUT_MS = 5_000;

const OPCODE = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;
const CLOSE_CODE = { normal: 1000, protocolError: 1002, abnormal: 1006, invalidData: 1007 } as const;

type ReadyState = 0 | 1 | 2 | 3;
const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

export type WebSocketMessageEvent = { type: 'message'; data: string | ArrayBuffer };
export type WebSocketCloseEvent = { type: 'close'; code: number; reason: string; wasClean: boolean };
export type WebSocketErrorEvent = { type: 'error'; message: string; error: Error };

type Frame = { fin: boolean; opcode: number; payload: Buffer };

/** A protocol violation by the server, with the close code that answers it. */
type ProtocolError = Error & { closeCode: number };

const protocolError = (message: string, closeCode: number = CLOSE_CODE.protocolError): ProtocolError => (
  Object.assign(new Error(message), { closeCode })
);

const isProtocolError = (error: unknown): error is ProtocolError => (
  error instanceof Error && typeof (error as Partial<ProtocolError>).closeCode === 'number'
);

const acceptKeyFor = (key: string): string => createHash('sha1').update(key + ACCEPT_GUID).digest('base64');

/** Reads one frame from the front of `buffer`, or `null` until all of it has arrived. */
function readFrame(buffer: Buffer): { frame: Frame; size: number } | null {
  if (buffer.length < 2) return null;
  const first = buffer.readUInt8(0);
  const second = buffer.readUInt8(1);
  if ((first & 0x70) !== 0) throw protocolError('Reserved bits set without a negotiated extension');
  if ((second & 0x80) !== 0) throw protocolError('Server frames must not be masked');
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const long = buffer.readBigUInt64BE(2);
    if (long > BigInt(Number.MAX_SAFE_INTEGER)) throw protocolError('Frame too large');
    length = Number(long);
    offset = 10;
  }
  if (buffer.length < offset + length) return null;
  return {
    frame: { fin: (first & 0x80) !== 0, opcode: first & 0x0f, payload: buffer.subarray(offset, offset + length) },
    size: offset + length,
  };
}

/* eslint-disable functional/immutable-data -- The frame is assembled in place in its own buffer. */
/** A masked client frame. */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let headerLength = 2;
  if (length > 0xffff) headerLength = 10;
  else if (length > 125) headerLength = 4;
  const frame = Buffer.allocUnsafe(headerLength + 4 + length);
  frame[0] = 0x80 | opcode;
  if (headerLength === 2) {
    frame[1] = 0x80 | length;
  } else if (headerLength === 4) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
  }
  const mask = randomBytes(4);
  mask.copy(frame, headerLength);
  const start = headerLength + 4;
  for (let index = 0; index < length; index += 1) {
    frame[start + index] = payload.readUInt8(index) ^ mask.readUInt8(index & 3);
  }
  return frame;
}
/* eslint-enable functional/immutable-data */

const toPayload = (data: string | ArrayBuffer | ArrayBufferView): Buffer => {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(data);
};

/** The `WebSocket` socket.io's standalone client constructs; see the module header. */
export class NodeWebSocket {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;

  readyState: ReadyState = CONNECTING;
  /** Binary messages arrive as an `ArrayBuffer` whatever is set here; socket.io sets `arraybuffer`. */
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((event: WebSocketMessageEvent) => void) | null = null;
  onclose: ((event: WebSocketCloseEvent) => void) | null = null;
  onerror: ((event: WebSocketErrorEvent) => void) | null = null;

  private readonly request: http.ClientRequest;
  private socket: Duplex | null = null;
  private received: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode: number | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private serverClose: { code: number; reason: string } | null = null;
  private readonly textDecoder = new TextDecoder('utf-8', { fatal: true });

  constructor(url: string, protocols?: string | string[]) {
    const target = new URL(url);
    const secure = target.protocol === 'wss:';
    if (!secure && target.protocol !== 'ws:') throw new SyntaxError(`Unsupported WebSocket URL ${url}`);
    target.protocol = secure ? 'https:' : 'http:';
    const requested = protocols === undefined ? [] : [protocols].flat();
    const key = randomBytes(16).toString('base64');
    this.request = (secure ? https : http).request(target, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...(requested.length > 0 ? { 'Sec-WebSocket-Protocol': requested.join(', ') } : {}),
      },
    });
    this.request.on('upgrade', (res, socket, head) => this.onUpgrade(res, socket, head, key, requested));
    this.request.on('response', (res) => {
      res.resume();
      this.fail(new Error(`Unexpected response to the WebSocket upgrade (HTTP ${res.statusCode})`));
    });
    this.request.on('error', (error) => this.fail(error));
    this.request.end();
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState === CONNECTING) throw new Error('WebSocket is not open yet');
    if (this.readyState !== OPEN) return;
    this.write(encodeFrame(typeof data === 'string' ? OPCODE.text : OPCODE.binary, toPayload(data)));
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === CLOSING || this.readyState === CLOSED) return;
    if (this.readyState === CONNECTING) {
      this.fail(new Error('WebSocket closed before the connection was established'));
      return;
    }
    this.readyState = CLOSING;
    this.sendClose(code, reason);
    this.closeTimer = setTimeout(() => this.socket?.destroy(), CLOSE_TIMEOUT_MS).unref();
  }

  private onUpgrade(res: http.IncomingMessage, socket: Duplex, head: Buffer, key: string, requested: string[]): void {
    this.socket = socket;
    socket.on('error', (error: Error) => this.fail(error));
    socket.on('close', () => this.onSocketClose());
    if (this.readyState !== CONNECTING) {
      socket.destroy();
      return;
    }
    const protocol = res.headers['sec-websocket-protocol'];
    if (res.headers['sec-websocket-accept'] !== acceptKeyFor(key)) {
      this.fail(new Error('WebSocket upgrade answered with a wrong accept key'));
      return;
    }
    if (String(res.headers.upgrade).toLowerCase() !== 'websocket'
      || res.headers['sec-websocket-extensions'] !== undefined
      || (protocol !== undefined && !requested.includes(protocol))) {
      this.fail(new Error('WebSocket upgrade answered with an unexpected header'));
      return;
    }
    (socket as Partial<Socket>).setNoDelay?.(true);
    this.readyState = OPEN;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    this.onopen?.();
    if (head.length > 0) this.onData(head);
  }

  private onData(chunk: Buffer): void {
    this.received = this.received.length === 0 ? chunk : Buffer.concat([this.received, chunk]);
    try {
      for (let read = readFrame(this.received); read; read = readFrame(this.received)) {
        this.received = this.received.subarray(read.size);
        this.onFrame(read.frame);
      }
    } catch (error) {
      const failure = isProtocolError(error) ? error : protocolError(String(error));
      this.received = Buffer.alloc(0);
      this.failConnection(failure);
    }
  }

  private onFrame(frame: Frame): void {
    if (frame.opcode >= OPCODE.close) {
      this.onControlFrame(frame);
      return;
    }
    if (this.readyState !== OPEN) return;
    if (frame.opcode === OPCODE.continuation) {
      if (this.fragmentOpcode === null) throw protocolError('Continuation frame without a message');
    } else if (frame.opcode === OPCODE.text || frame.opcode === OPCODE.binary) {
      if (this.fragmentOpcode !== null) throw protocolError('New message inside a fragmented one');
      this.fragmentOpcode = frame.opcode;
    } else {
      throw protocolError(`Unknown opcode ${frame.opcode}`);
    }
    this.fragments.push(frame.payload);
    if (!frame.fin) return;
    const opcode = this.fragmentOpcode;
    const payload = Buffer.concat(this.fragments);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.deliver(opcode, payload);
  }

  private deliver(opcode: number, payload: Buffer): void {
    if (opcode === OPCODE.text) {
      let text: string;
      try {
        text = this.textDecoder.decode(payload);
      } catch {
        throw protocolError('Text message is not valid UTF-8', CLOSE_CODE.invalidData);
      }
      this.onmessage?.({ type: 'message', data: text });
      return;
    }
    // A copy: the payload is a view into a shared receive buffer.
    const data = new ArrayBuffer(payload.length);
    new Uint8Array(data).set(payload);
    this.onmessage?.({ type: 'message', data });
  }

  private onControlFrame(frame: Frame): void {
    if (!frame.fin || frame.payload.length > 125) throw protocolError('Invalid control frame');
    if (frame.opcode === OPCODE.ping) {
      if (this.readyState === OPEN) this.write(encodeFrame(OPCODE.pong, frame.payload));
      return;
    }
    if (frame.opcode === OPCODE.pong) return;
    if (frame.opcode !== OPCODE.close) throw protocolError(`Unknown opcode ${frame.opcode}`);
    const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005;
    const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
    this.serverClose = { code, reason };
    if (this.readyState === OPEN) {
      this.readyState = CLOSING;
      this.sendClose(code === 1005 ? undefined : code);
    }
    this.socket?.end();
    this.closeTimer ??= setTimeout(() => this.socket?.destroy(), CLOSE_TIMEOUT_MS).unref();
  }

  private sendClose(code?: number, reason?: string): void {
    const reasonBytes = Buffer.from(reason ?? '', 'utf8');
    const payload = code === undefined ? Buffer.alloc(0) : Buffer.allocUnsafe(2 + reasonBytes.length);
    if (code !== undefined) {
      payload.writeUInt16BE(code, 0);
      reasonBytes.copy(payload, 2);
    }
    this.write(encodeFrame(OPCODE.close, payload));
  }

  private write(frame: Buffer): void {
    if (this.socket && !this.socket.destroyed) this.socket.write(frame);
  }

  /** Fails the connection on a protocol error: close with its code, then drop the socket. */
  private failConnection(error: ProtocolError): void {
    if (this.readyState === OPEN) {
      this.readyState = CLOSING;
      this.sendClose(error.closeCode);
    }
    this.emitError(error);
    this.socket?.destroy();
  }

  /** Fails before or during the connection: an error, then an abnormal close. */
  private fail(error: Error): void {
    if (this.readyState === CLOSED) return;
    this.emitError(error);
    this.request.destroy();
    this.socket?.destroy();
    if (!this.socket) this.finish({ code: CLOSE_CODE.abnormal, reason: '' }, false);
  }

  private onSocketClose(): void {
    const clean = this.serverClose !== null && this.readyState === CLOSING;
    this.finish(this.serverClose ?? { code: CLOSE_CODE.abnormal, reason: '' }, clean);
  }

  private emitError(error: Error): void {
    if (this.readyState === CLOSED) return;
    this.onerror?.({ type: 'error', message: error.message, error });
  }

  private finish(close: { code: number; reason: string }, wasClean: boolean): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    // Like a browser, report the close from a later task, never from inside close().
    setImmediate(() => this.onclose?.({ type: 'close', code: close.code, reason: close.reason, wasClean }));
  }
}
