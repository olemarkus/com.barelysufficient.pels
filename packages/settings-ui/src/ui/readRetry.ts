const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;

/** Backoff for one page's failed read. A successful read clears its own retry. */
export class ReadRetry {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delayMs = 0;

  get pending(): boolean {
    return this.timer !== undefined;
  }

  afterFailure(retry: () => void): void {
    if (this.pending) return;
    this.delayMs = Math.min(this.delayMs * 2 || FIRST_RETRY_MS, MAX_RETRY_MS);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      retry();
    }, this.delayMs);
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  reset(): void {
    this.cancel();
    this.delayMs = 0;
  }
}
