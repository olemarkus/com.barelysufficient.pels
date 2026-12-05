import { describe, expect, it, vi } from 'vitest';
import { markSetupMessagePending } from '../../lib/diagnostics/setupMessagePrompt';
import { readSetupMessagePending } from '../../packages/shared-domain/src/settings/setupMessagePending';

describe('first-run message mark', () => {
  it('marks a new install once, and never an existing one', () => {
    const set = vi.fn();
    markSetupMessagePending('new', { set });
    expect(set).toHaveBeenCalledWith('setup_message_pending', true);

    set.mockClear();
    markSetupMessagePending('existing', { set });
    expect(set).not.toHaveBeenCalled();
  });

  it('reads only an explicit true as pending', () => {
    expect(readSetupMessagePending(true)).toBe(true);
    for (const raw of [false, undefined, null, 'true', 1]) expect(readSetupMessagePending(raw)).toBe(false);
  });
});
