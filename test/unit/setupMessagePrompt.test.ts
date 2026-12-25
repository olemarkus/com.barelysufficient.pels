import { describe, expect, it, vi } from 'vitest';
import { markSetupMessagePending } from '../../lib/diagnostics/setupMessagePrompt';

describe('first-run message mark', () => {
  it('marks a new install once, and never an existing one', () => {
    const set = vi.fn();
    markSetupMessagePending('new', { set });
    expect(set).toHaveBeenCalledWith('setup_message_pending', true);

    set.mockClear();
    markSetupMessagePending('existing', { set });
    expect(set).not.toHaveBeenCalled();
  });
});
