/** The retry state of a battery setpoint whose write failed. */
export type FailedSendRetry = {
  /**
   * When a setpoint whose write failed is sent again, however long the battery
   * stays silent; never while its last write went out.
   */
  retryAtMs: number;
  /** Writes of this setpoint that failed in a row, for the retry delay. */
  failedSends: number;
};

/** A setpoint whose last write went out. */
export const NO_FAILED_SEND: FailedSendRetry = { retryAtMs: Number.POSITIVE_INFINITY, failedSends: 0 };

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
  };
};

/** A sent setpoint's record as far as a landed write changes it. */
type SentRecord = FailedSendRetry & {
  setpointW: number; issuedAtMs: number; unansweredSinceMs: number; startSignedW: number;
};

/**
 * After a write that went out. A retry after failed writes is the first send
 * the battery got, so its answer wait and its starting power (`start`) are
 * taken now.
 */
export const afterLandedSend = <T extends SentRecord>(
  record: T, setpointW: number, sentAtMs: number, start: { signedW: number },
): T => (
  record.failedSends > 0
    ? {
      ...record, setpointW, issuedAtMs: sentAtMs, unansweredSinceMs: sentAtMs, startSignedW: start.signedW,
      ...NO_FAILED_SEND,
    }
    : { ...record, setpointW, ...NO_FAILED_SEND }
);
