import type { Socket } from './socketIoClient';

export const RECONNECT_DELAY_MS = 5_000;
export const RECONNECT_DELAY_MAX_MS = 60_000;

/** Socket.IO retries transport failures itself, but a server disconnect deactivates the socket. */
export class LiveFeedRecovery {
  private timer?: ReturnType<typeof setTimeout>;
  private delay = RECONNECT_DELAY_MS;
  private stopped = false;

  constructor(private readonly root: Socket, private readonly restore: () => void) {
    root.io.on('reconnect', this.awaitRoot);
    root.on('disconnect', (reason) => {
      this.cancel();
      if (reason === 'io server disconnect') this.schedule();
    });
  }

  async connect(timeoutMs: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`root connect timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      this.root.once('connect', () => { clearTimeout(timer); resolve(); });
      this.root.once('connect_error', (err: Error) => { clearTimeout(timer); reject(err); });
      this.root.connect();
    });
  }

  private readonly onConnect = (): void => {
    this.cancel();
    if (!this.stopped) this.restore();
  };

  // A manager reconnect only opens the transport. Wait for the root CONNECT
  // acknowledgement before handshaking, including after an explicit open.
  private readonly awaitRoot = (): void => {
    this.cancel();
    if (this.stopped) return;
    this.root.once('connect', this.onConnect);
    this.root.once('connect_error', this.onError);
  };

  private readonly onError = (): void => {
    if (!this.root.active) this.schedule();
  };

  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.root.off('connect', this.onConnect);
    this.root.off('connect_error', this.onError);
  }

  schedule(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.delay = Math.min(this.delay * 2, RECONNECT_DELAY_MAX_MS);
      if (this.root.connected) {
        this.restore();
      } else if (!this.root.active) {
        this.awaitRoot();
        this.root.connect();
      }
    }, this.delay);
  }

  subscribed(): void {
    this.cancel();
    this.delay = RECONNECT_DELAY_MS;
  }

  stop(): void {
    this.stopped = true;
    this.cancel();
  }
}
