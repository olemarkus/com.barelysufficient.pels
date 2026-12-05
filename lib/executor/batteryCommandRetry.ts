/** The retry state of a battery setpoint whose write failed. */
export type FailedSendRetry = {
  /**
   * When a setpoint whose write failed is sent again, however long the battery
   * stays silent; never while its last write went out.
   */
  retryAtMs: number;
  /** Writes of this setpoint that failed in a row, for the retry delay. */
  failedSends: number;
  /**
   * Whether a write of this setpoint ever went out. Until one does, a retry is
   * the battery's first send: it is recorded as a new send, its answer wait
   * and starting point taken when it goes out.
   */
  landed: boolean;
};

/** A setpoint whose last write went out. */
export const NO_FAILED_SEND: FailedSendRetry = { retryAtMs: Number.POSITIVE_INFINITY, failedSends: 0, landed: true };

/**
 * The retry state a new write of `setpointW` starts with: a retry of the same
 * setpoint that never went out keeps its failures, for the doubling delay.
 */
export const sendRetry = (
  previous: (FailedSendRetry & { setpointW: number }) | undefined,
  setpointW: number,
): FailedSendRetry => (
  previous !== undefined && !previous.landed && previous.setpointW === setpointW
    ? { retryAtMs: previous.retryAtMs, failedSends: previous.failedSends, landed: false }
    : { retryAtMs: Number.POSITIVE_INFINITY, failedSends: 0, landed: false }
);

/** A re-send of the setpoint in force, which went out before: a keep-alive, not a new send. */
export const isKeepAlive = (
  previous: (FailedSendRetry & { setpointW: number }) | undefined,
  setpointW: number,
): boolean => previous?.setpointW === setpointW && previous.landed;

/** The first wait before a failed setpoint is sent again, ms; it doubles with each failure after it. */
const FIRST_RETRY_DELAY_MS = 20_000;
/** The longest wait before a failed setpoint is sent again, ms. */
const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;

/** After another failed write: when the same setpoint is sent again. */
export const afterFailedSend = (retry: FailedSendRetry, nowMs: number): FailedSendRetry => {
  const failedSends = retry.failedSends + 1;
  return {
    failedSends,
    retryAtMs: nowMs + Math.min(FIRST_RETRY_DELAY_MS * 2 ** (failedSends - 1), MAX_RETRY_DELAY_MS),
    landed: retry.landed,
  };
};
