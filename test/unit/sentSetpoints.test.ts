import { describe, expect, it } from 'vitest';
import { SentSetpoints } from '../../lib/battery/sentSetpoints';

describe('the setpoints sent to each battery', () => {
  it('keeps the first send time for a re-send within the setpoint tolerance', () => {
    const sent = new SentSetpoints();
    sent.note('battery', -541, 1_000);
    // A cover drifting with the house is the same request: the battery's time to answer runs from the first.
    sent.note('battery', -580, 31_000);
    expect(sent.read('battery')).toEqual({ kind: 'sent', setpointW: -580, sentAtMs: 1_000 });
  });

  it('starts the time again for a new request', () => {
    const sent = new SentSetpoints();
    sent.note('battery', -500, 1_000);
    sent.note('battery', -2500, 31_000);
    expect(sent.read('battery')).toEqual({ kind: 'sent', setpointW: -2500, sentAtMs: 31_000 });
  });
});
