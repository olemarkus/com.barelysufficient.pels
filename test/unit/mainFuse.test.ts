import { describe, expect, it } from 'vitest';
import {
  mainFuseTotalKw,
  resolveMainFuseSetting,
} from '../../packages/shared-domain/src/settings/mainFuse';

describe('main fuse setting', () => {
  it('resolves off whatever size is stored', () => {
    expect(resolveMainFuseSetting('off', 'junk')).toEqual({ state: 'resolved', value: { kind: 'off' } });
  });

  it('needs a known supply with a valid size', () => {
    expect(resolveMainFuseSetting('three_phase_neutral', 25)).toEqual({
      state: 'resolved', value: { kind: 'on', supply: 'three_phase_neutral', amps: 25 },
    });
    expect(resolveMainFuseSetting('three_phase_neutral', 2).state).toBe('malformed');
    expect(resolveMainFuseSetting('three_phase_neutral', undefined).state).toBe('malformed');
    expect(resolveMainFuseSetting('delta', 25).state).toBe('malformed');
  });

  it.each([
    ['one_phase', 40, 9.2],
    ['three_phase_neutral', 25, 17.25],
    ['three_phase_no_neutral', 25, 9.959],
  ] as const)('%s at %d A carries %d kW', (supply, amps, kw) => {
    expect(mainFuseTotalKw({ kind: 'on', supply, amps })).toBeCloseTo(kw, 2);
  });
});
