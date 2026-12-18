import { describe, expect, it } from 'vitest';
import { LogThrottle } from '../../lib/logging/logDedupe';

describe('LogThrottle', () => {
  it('lets a key log once per window and keys throttle independently', () => {
    const throttle = new LogThrottle(1_000);
    expect(throttle.claim('a', 0)).toBe(true);
    expect(throttle.claim('a', 999)).toBe(false);
    expect(throttle.claim('b', 999)).toBe(true);
    expect(throttle.claim('a', 1_000)).toBe(true);
  });

  it('drops keys whose window has passed', () => {
    const throttle = new LogThrottle(1_000);
    throttle.claim('a', 0);
    throttle.claim('b', 500);
    throttle.claim('c', 1_200);
    expect([...throttle['lastAtMsByKey'].keys()]).toEqual(['b', 'c']);
  });

  it('forgets every key on clear', () => {
    const throttle = new LogThrottle(1_000);
    throttle.claim('a', 0);
    throttle.clear();
    expect(throttle.claim('a', 1)).toBe(true);
  });
});
