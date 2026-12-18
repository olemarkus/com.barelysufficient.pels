export type LogDedupeEntry = {
  signature: string;
  emittedAt: number;
};

export function roundLogValue(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function shouldEmitOnChange(params: {
  state: Map<string, LogDedupeEntry>;
  key: string;
  signature: string;
  now: number;
  repeatAfterMs?: number;
  pruneOlderThanMs?: number;
}): boolean {
  const {
    state,
    key,
    signature,
    now,
    repeatAfterMs,
    pruneOlderThanMs,
  } = params;
  pruneWindowedEntries(state, now, pruneOlderThanMs);
  const previous = state.get(key);
  if (!previous || previous.signature !== signature) {
    state.set(key, { signature, emittedAt: now });
    return true;
  }
  if (typeof repeatAfterMs === 'number' && now - previous.emittedAt >= repeatAfterMs) {
    state.set(key, { signature, emittedAt: now });
    return true;
  }
  return false;
}

function pruneWindowedEntries<T extends number | LogDedupeEntry>(
  state: Map<string, T>,
  now: number,
  pruneOlderThanMs = 10 * 60 * 1000,
): void {
  for (const [key, value] of state.entries()) {
    const ts = typeof value === 'number' ? value : value.emittedAt;
    if (now - ts <= pruneOlderThanMs) continue;
    state.delete(key);
  }
}

/**
 * A per-key log rate limit: each key logs at most once per window. Keys whose
 * window has passed are dropped, so the map holds only keys still throttled.
 */
export class LogThrottle {
  private readonly lastAtMsByKey = new Map<string, number>();

  constructor(private readonly windowMs: number) {}

  /** Whether `key` may log at `nowMs`, claiming the slot when it may. */
  claim(key: string, nowMs: number): boolean {
    for (const [storedKey, atMs] of this.lastAtMsByKey) {
      if (nowMs - atMs >= this.windowMs) this.lastAtMsByKey.delete(storedKey);
    }
    if (this.lastAtMsByKey.has(key)) return false;
    this.lastAtMsByKey.set(key, nowMs);
    return true;
  }

  clear(): void {
    this.lastAtMsByKey.clear();
  }
}
