import { describe, expect, it } from 'vitest';
import type { MeterPhasesRead, PhaseTriple } from '../../lib/ports/homeMeterReadings';
import { PhaseReadingTracker, projectPhaseLoadForUi, type PhaseReading } from '../../lib/power/phaseReading';
import { resolveMeterPhases } from '../../lib/device/meterPhases';

const METER = { powerSource: 'homey_energy', meterDeviceId: 'meter-main', capabilities: null } as const;

const power = (powerW: PhaseTriple): MeterPhasesRead => ({ state: 'read', capabilityIds: [], powerW });
const caps = (entries: Record<string, unknown>) => ({
  capabilitiesObj: Object.fromEntries(Object.entries(entries).map(([id, value]) => [id, { value }])),
});

describe('resolveMeterPhases', () => {
  it.each(['l', 'L', 'p', 'phase', 'phase_'])('recognises measure_power.%s1-3', (prefix) => {
    const read = resolveMeterPhases(caps({
      [`measure_power.${prefix}1`]: 100, [`measure_power.${prefix}2`]: -50, [`measure_power.${prefix}3`]: 0,
    }), null);
    expect(read).toMatchObject({ state: 'read', powerW: [100, -50, 0] });
  });

  it.each(['phase_', 'phase'])('recognises lettered measure_current.%sa-c with their voltages', (prefix) => {
    const read = resolveMeterPhases(caps({
      [`measure_current.${prefix}a`]: 4.2, [`measure_voltage.${prefix}a`]: 231,
      [`measure_current.${prefix}B`]: 1.1, [`measure_voltage.${prefix}B`]: 229,
      [`measure_current.${prefix}c`]: 0, [`measure_voltage.${prefix}c`]: 230,
      measure_power: 1250,
    }), null);
    expect(read).toMatchObject({ state: 'read', currentA: [4.2, 1.1, 0], voltageV: [231, 229, 230] });
  });

  it('keeps a valid phase when another name for the same phase is broken', () => {
    const read = resolveMeterPhases(caps({
      'measure_current.l1': 3, 'measure_current.phase1': null,
      'measure_current.phase_b': 2, 'measure_current.l2': 'n/a',
      'measure_current.l3': 1,
    }), null);
    expect(read).toMatchObject({ state: 'read', currentA: [3, 2, 1] });
  });

  it('nets split import and export per phase', () => {
    const read = resolveMeterPhases(caps({
      'measure_power.l1i': 500, 'measure_power.l1e': 0,
      'measure_power.l2i': 0, 'measure_power.l2e': 300,
      'measure_power.l3i': 100, 'measure_power.l3e': 100,
    }), null);
    expect(read).toMatchObject({ state: 'read', powerW: [500, -300, 0] });
  });

  it('treats a facet with a missing phase as absent', () => {
    const read = resolveMeterPhases(caps({ 'measure_power.l1': 1, 'measure_power.l2': 2, measure_power: 3 }), null);
    expect(read).toEqual({ state: 'none', capabilityIds: ['measure_power.l1', 'measure_power.l2', 'measure_power'] });
  });

  it('treats a non-finite value as absent', () => {
    expect(resolveMeterPhases(caps({
      'measure_current.l1': 1, 'measure_current.l2': null, 'measure_current.l3': 3,
    }), null).state).toBe('none');
  });
});

describe('PhaseReadingTracker', () => {
  it('accepts phases that agree with net, even when import and export cancel', () => {
    const tracker = new PhaseReadingTracker();
    tracker.admit(METER, power([6000, -3000, -3000]), 0, 1);
    expect(tracker.current()).toMatchObject({ kind: 'healthy', basis: 'active_power' });
  });

  it('keeps the last accepted set through a rejection, then degrades', () => {
    const tracker = new PhaseReadingTracker();
    tracker.admit(METER, power([1000, 1000, 1000]), 3000, 1);
    for (let i = 0; i < 5; i += 1) tracker.admit(METER, power([9000, 9000, 9000 + i]), 3000, 2);
    expect(tracker.current()).toMatchObject({ kind: 'healthy', acceptedAtMs: 1 });
    tracker.admit(METER, power([9000, 9000, 9100]), 3000, 3);
    expect(tracker.current()).toEqual({ kind: 'degraded' });
  });

  it('rejects a frozen set while net moves', () => {
    const tracker = new PhaseReadingTracker();
    tracker.admit(METER, power([1000, 1000, 1000]), 3000, 1);
    tracker.admit(METER, power([1000, 1000, 1000]), 3300, 2);
    expect(tracker.current()).toMatchObject({ acceptedAtMs: 1 });
  });

  it('leaves the picture alone on a failed read', () => {
    const tracker = new PhaseReadingTracker();
    tracker.admit(METER, power([1000, 1000, 1000]), 3000, 1);
    tracker.admit(METER, { state: 'unavailable' }, 3000, 2);
    expect(tracker.current()).toMatchObject({ kind: 'healthy', acceptedAtMs: 1 });
  });

  it('stops trusting the picture when reads keep failing, and clears it when no meter feeds it', () => {
    const tracker = new PhaseReadingTracker();
    tracker.admit(METER, power([1000, 1000, 1000]), 3000, 1);
    for (let index = 0; index < 5; index += 1) tracker.admit(METER, { state: 'unavailable' }, 3000, 2 + index);
    expect(tracker.current().kind).toBe('healthy');
    tracker.admit(METER, { state: 'unavailable' }, 3000, 10);
    expect(tracker.current().kind).toBe('degraded');
    tracker.reset();
    expect(tracker.current()).toEqual({ kind: 'none' });
  });

  it('reads the owner\'s chosen capabilities like recognised ones, and goes back to none for a gap', () => {
    const device = { capabilitiesObj: { 'measure_power.a': { value: 1000 }, 'measure_power.b': { value: 1000 }, 'measure_power.c': { value: 500 } } };
    const choice = { facet: 'power', L1: 'measure_power.a', L2: 'measure_power.b', L3: 'measure_power.c' } as const;
    expect(resolveMeterPhases(device, choice)).toMatchObject({ state: 'read', powerW: [1000, 1000, 500] });
    expect(resolveMeterPhases({ capabilitiesObj: { 'measure_power.a': { value: 1 } } }, choice)).toMatchObject({ state: 'none' });
    const current = { facet: 'current', L1: 'measure_current.a', L2: 'measure_current.b', L3: 'measure_current.c' } as const;
    const amps = { capabilitiesObj: { 'measure_current.a': { value: 4 }, 'measure_current.b': { value: 5 }, 'measure_current.c': { value: 6 } } };
    expect(resolveMeterPhases(amps, current)).toMatchObject({ state: 'read', currentA: [4, 5, 6] });
  });

  it('checks a current-only meter one-sidedly and marks it unsigned', () => {
    const tracker = new PhaseReadingTracker();
    tracker.admit(METER, { state: 'read', capabilityIds: [], currentA: [10, 5, 5] }, 2000, 1);
    expect(tracker.current()).toMatchObject({ kind: 'healthy', basis: 'current' });
    const impossible = new PhaseReadingTracker();
    impossible.admit(METER, { state: 'read', capabilityIds: [], currentA: [1, 1, 1] }, 9000, 1);
    expect(impossible.current()).toEqual({ kind: 'degraded' });
  });
});

describe('projectPhaseLoadForUi', () => {
  const fuse = { kind: 'on', supply: 'three_phase_neutral', amps: 25 } as const;
  const healthy = (): PhaseReading => {
    const tracker = new PhaseReadingTracker();
    tracker.admit(METER, { state: 'read', capabilityIds: [], powerW: [4600, -2300, 0], currentA: [20, 10, 0] }, 2300, 1);
    return tracker.current();
  };

  it('shows measured amps against the fuse', () => {
    expect(projectPhaseLoadForUi(healthy(), fuse, [])).toEqual({
      state: 'phases',
      fuseAmps: 25,
      phases: [{ phase: 'L1', amps: 20 }, { phase: 'L2', amps: 10, exporting: true }, { phase: 'L3', amps: 0 }],
    });
  });

  it('marks exporting phases on signed meters and says when there is no current', () => {
    const tracker = new PhaseReadingTracker();
    tracker.admit(METER, { state: 'read', capabilityIds: [], powerW: [3000, -1000, 0] }, 2000, 1);
    expect(projectPhaseLoadForUi(tracker.current(), fuse, [])).toMatchObject({
      powerOnly: true, phases: [{ phase: 'L1' }, { phase: 'L2', exporting: true }, { phase: 'L3' }],
    });
  });

  it('carries capability ids with the fuse off, and whether the phases are already recognised', () => {
    expect(projectPhaseLoadForUi({ kind: 'none' }, { kind: 'off' }, ['measure_power.a'])).toEqual({
      state: 'none', meterCapabilityIds: ['measure_power.a'],
    });
    expect(projectPhaseLoadForUi(healthy(), { kind: 'off' }, ['measure_power.a'])).toMatchObject({ phasesRecognised: true });
    const powerOnly = new PhaseReadingTracker();
    powerOnly.admit(METER, { state: 'read', capabilityIds: [], powerW: [1000, 500, 500] }, 2000, 1);
    expect(projectPhaseLoadForUi(powerOnly.current(), { kind: 'off' }, ['measure_power.a'])).toMatchObject({ powerOnly: true });
  });

  it('shows the highest current from an accepted sample even before a fuse is set', () => {
    const tracker = new PhaseReadingTracker();
    const capabilityIds = ['measure_current.l1', 'measure_current.l2', 'measure_current.l3'];
    tracker.admit(METER, { state: 'read', capabilityIds, currentA: [4, 9.1, 2] }, 2200, 1234);
    expect(projectPhaseLoadForUi(tracker.current(), { kind: 'off' }, capabilityIds)).toMatchObject({
      measuredCurrent: { phase: 'L2', amps: 9.1, atMs: 1234 },
    });

    tracker.admit(METER, { state: 'read', capabilityIds, powerW: [1800, 400, 0] }, 2200, 1240);
    expect(projectPhaseLoadForUi(tracker.current(), { kind: 'off' }, capabilityIds))
      .not.toHaveProperty('measuredCurrent');
  });

  it('shows nothing without a fuse, on other supplies, or without trusted phases', () => {
    expect(projectPhaseLoadForUi(healthy(), { kind: 'off' }, [])).toEqual({ state: 'none' });
    expect(projectPhaseLoadForUi(healthy(), { ...fuse, supply: 'three_phase_no_neutral' }, [])).toEqual({ state: 'none' });
    expect(projectPhaseLoadForUi({ kind: 'degraded' }, fuse, ['measure_power.a'])).toEqual({
      state: 'none', meterCapabilityIds: ['measure_power.a'],
    });
  });
});
