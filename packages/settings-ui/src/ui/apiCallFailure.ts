import type { SettingsUiCallFailure } from '../../../contracts/src/types.ts';

// The page facts a failed Homey API call is logged with. A phone that puts
// the WebView in the background, drops its network or resumes from sleep
// fails calls in ways that look like the app not answering; these facts let a
// report tell the two apart.

const pageLoadedAt = Date.now();
let lastBecameVisibleAt: number | undefined;
let lastApiSuccessAt: number | undefined;

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') lastBecameVisibleAt = Date.now();
  });
}

export const noteApiCallSucceeded = (): void => {
  lastApiSuccessAt = Date.now();
};

type ApiCallTiming = {
  method: string;
  uri: string;
  attempts: number;
  startedAt: number;
  lastAttemptStartedAt: number;
};

const readOnline = (): boolean | undefined => (
  typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : undefined
);

const readVisibility = (): SettingsUiCallFailure['visibility'] => (
  typeof document !== 'undefined' && document.visibilityState === 'hidden' ? 'hidden' : 'visible'
);

const describeCallFailure = (timing: ApiCallTiming): SettingsUiCallFailure => {
  const now = Date.now();
  const online = readOnline();
  return {
    method: timing.method,
    uri: timing.uri,
    attempts: timing.attempts,
    elapsedMs: now - timing.startedAt,
    lastAttemptMs: now - timing.lastAttemptStartedAt,
    failedAt: now,
    pageAgeMs: now - pageLoadedAt,
    visibility: readVisibility(),
    ...(lastBecameVisibleAt !== undefined ? { sinceVisibleMs: now - lastBecameVisibleAt } : {}),
    ...(online !== undefined ? { online } : {}),
    ...(lastApiSuccessAt !== undefined ? { sinceApiSuccessMs: now - lastApiSuccessAt } : {}),
  };
};

/** A Homey API call that failed after its retries, with what the page saw. */
export class HomeyApiCallError extends Error {
  readonly failure: SettingsUiCallFailure;

  constructor(cause: Error, timing: ApiCallTiming) {
    super(cause.message);
    this.name = 'HomeyApiCallError';
    this.stack = cause.stack;
    this.failure = describeCallFailure(timing);
  }
}

export const readCallFailure = (error: unknown): SettingsUiCallFailure | undefined => (
  error instanceof HomeyApiCallError ? error.failure : undefined
);
