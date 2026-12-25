import { describe, expect, it } from 'vitest';
import { readSetupMessagePending } from '../src/ui/setupMessagePending.ts';

describe('first-run message read', () => {
  it('reads only an explicit true as pending', () => {
    expect(readSetupMessagePending(true)).toBe(true);
    for (const raw of [false, undefined, null, 'true', 1]) expect(readSetupMessagePending(raw)).toBe(false);
  });
});
