/**
 * Puts PELS's own WebSocket in place of Node's before socket.io's standalone
 * client loads, because that client reads `globalThis.WebSocket` once, at load.
 * Node's global is a lazy property: its first touch loads Node's bundled HTTP
 * client, about 5 MB that stay resident for the life of the process. Only
 * socket.io reads the global, and lint keeps app code off it.
 *
 * Delete before any read: even inspecting or redefining the property loads the
 * client. `socketIoClient.ts` imports this module ahead of socket.io.
 */
import { NodeWebSocket } from './webSocketClient';

/* eslint-disable no-restricted-globals, n/no-unsupported-features/node-builtins, functional/immutable-data --
   The one sanctioned touch: replace the global before socket.io reads it. */
delete (globalThis as { WebSocket?: unknown }).WebSocket;
globalThis.WebSocket = NodeWebSocket as unknown as typeof globalThis.WebSocket;
/* eslint-enable no-restricted-globals, n/no-unsupported-features/node-builtins, functional/immutable-data */
