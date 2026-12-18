/**
 * The socket.io client the app ships: the package's standalone build, which has
 * no dependencies and uses the global `WebSocket`, here PELS's own
 * (`socketIoWebSocket.ts`, imported first so the build captures it as it loads).
 * The package's default entry loads `ws` and `xmlhttprequest-ssl`, which are
 * pruned from the app (`scripts/homeybuild-pruned-modules.mjs`), so runtime code
 * imports this module.
 */
import './socketIoWebSocket';
import type { io as SocketIoConnect } from 'socket.io-client';
// @ts-expect-error -- the package publishes no types for its standalone build
import { io as standaloneIo } from 'socket.io-client/dist/socket.io.js';

export type { Manager, Socket } from 'socket.io-client';
export const io = standaloneIo as typeof SocketIoConnect;
