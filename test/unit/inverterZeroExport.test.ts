import { describe, expect, it } from 'vitest';
import { InverterCurtailmentPlanner } from '../../lib/plan/inverterCurtailment';
import type { ExportCost } from '../../lib/ports/exportCost';
import type { InverterControllableInput, InverterPlanInput, InverterZeroExportInput } from '../../lib/ports/inverterControl';

const NOW = 1_800_000_000_000;
const HOLD = [{ kind: 'zero_export', deviceId: 'pv' }];
const RELEASE = [{ kind: 'release', deviceId: 'pv' }];

const setup = (state: InverterZeroExportInput['state'] = 'free') => {
  const pv: InverterZeroExportInput = { kind: 'zero_export', deviceId: 'pv', enabled: true, state };
  const h = { pv, others: [] as InverterPlanInput[], cost: 'costly' as ExportCost };
  const planner = new InverterCurtailmentPlanner({ inputs: () => [h.pv, ...h.others], exportCost: () => h.cost });
  return { h, planner, decide: (netW: number, excessW = 0, nowMs = NOW) => planner.decide(netW, nowMs, excessW, null) };
};

describe('inverters that hold export at zero themselves', () => {
  it('starts only when export costs money and the home really exports', () => {
    const { h, decide } = setup();
    expect(decide(-100)).toEqual([]);
    expect(decide(500)).toEqual([]);
    expect(decide(-101)).toEqual(HOLD);
    h.cost = 'not_costly';
    expect(decide(-3000)).toEqual([]);
  });

  it('holds through every meter movement until the price is no longer costly', () => {
    const { h, decide } = setup('held');
    for (const netW of [-3000, 0, 4000, -50, 9000]) expect(decide(netW)).toEqual(HOLD);
    h.cost = 'not_costly';
    expect(decide(-3000)).toEqual(RELEASE);
  });

  it('releases when the owner turns it off, and leaves an ineligible one alone', () => {
    const { h, decide } = setup('held');
    h.pv.enabled = false;
    expect(decide(-3000)).toEqual(RELEASE);
    h.pv = { ...h.pv, enabled: true, state: 'blocked' };
    expect(decide(-3000)).toEqual([]);
  });

  it('starts again in the same costly stretch when the owner turns it off and on', () => {
    const { h, decide } = setup('held');
    h.pv.enabled = false;
    expect(decide(-3000)).toEqual(RELEASE);
    h.pv = { ...h.pv, enabled: true, state: 'free' };
    expect(decide(-3000)).toEqual(HOLD);
  });

  it('hands back for a silent meter and does not start again in the same costly stretch', () => {
    const { h, planner, decide } = setup('held');
    expect(planner.releaseAll()).toEqual(RELEASE);
    // The hand-back is still being confirmed when the meter returns.
    expect(decide(-3000)).toEqual(RELEASE);
    h.pv.state = 'free';
    expect(decide(-3000)).toEqual([]);
    h.cost = 'not_costly';
    expect(decide(-3000)).toEqual([]);
    h.cost = 'costly';
    expect(decide(-3000)).toEqual(HOLD);
  });

  it('waits for the first prices after a restart, but not for prices that never come', () => {
    const { h, decide } = setup('held');
    h.cost = 'unavailable';
    expect(decide(-3000)).toEqual(HOLD);
    expect(decide(-3000, 0, NOW + 9 * 60_000)).toEqual(HOLD);
    expect(decide(-3000, 0, NOW + 10 * 60_000)).toEqual(RELEASE);
  });

  it('releases when a price it had goes missing, and does not start again in the same stretch', () => {
    const { h, decide } = setup('held');
    expect(decide(-3000)).toEqual(HOLD);
    h.cost = 'unavailable';
    expect(decide(-3000)).toEqual(RELEASE);
    h.cost = 'costly';
    h.pv.state = 'free';
    expect(decide(-3000)).toEqual([]);
  });

  it('takes no part in the watt limits or phase protection', () => {
    const { h, decide } = setup('held');
    h.cost = 'not_costly';
    h.pv.state = 'free';
    expect(decide(-9000, 2000)).toEqual([]);
    const watts: InverterControllableInput = {
      kind: 'controllable', deviceId: 'other', enabled: true, notBeforeMs: 0, ownership: { kind: 'free' },
      surface: { kind: 'watts', maxW: 6000, stepW: 1, mode: 'direct', authority: 'limit_and_release' },
      observation: { kind: 'watts', production: { value: 5000, observedAtMs: NOW },
        limit: { value: 6000, observedAtMs: NOW }, mode: { kind: 'direct' } },
    };
    const alone = new InverterCurtailmentPlanner({ inputs: () => [watts], exportCost: () => 'costly' })
      .decide(-3000, NOW, 0, null);
    h.cost = 'costly';
    h.pv.state = 'held';
    h.others = [watts];
    expect(alone).toHaveLength(1);
    expect(decide(-3000)).toEqual([...alone, ...HOLD]);
  });
});
