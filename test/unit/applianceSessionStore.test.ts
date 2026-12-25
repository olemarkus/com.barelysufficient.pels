import { describe, expect, it } from 'vitest';
import { EMPTY_APPLIANCE_DEVICE_STATE, type ApplianceDeviceState } from '../../lib/appliance/applianceSession';
import { APPLIANCE_SESSIONS, ApplianceSessionStore } from '../../lib/appliance/applianceSessionStore';
import type { ApplianceStartChoice } from '../../lib/appliance/applianceStartChooser';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';

const settingsWith = (stored: unknown) => {
  const values = new Map<string, unknown>([[APPLIANCE_SESSIONS, stored]]);
  let writes = 0;
  const port: SettingsPort = {
    get: (key) => values.get(key),
    set: (key, value) => { writes += 1; values.set(key, value); },
    unset: (key) => { values.delete(key); },
    getKeys: () => [...values.keys()],
  };
  return { port, values, writes: () => writes };
};

const run = { startedAtMs: 3, start: { kind: 'sent', readyByMs: 9 }, pausedMinutes: 0 };
const record = (session: unknown, overrides: Record<string, unknown> = {}) => ({
  episodeConsumed: true, session, lastEnd: null, lastPauseHourMs: null, leftToOwner: false,
  longestProgramMinutes: null, ...overrides,
});
const armedPhase = { kind: 'armed', armedAtMs: 1, readyBy: '07:00', readyByMs: 9, mark: 'idle' } as const;
const armedWith = (plan: ApplianceStartChoice | null): ApplianceDeviceState => ({
  ...EMPTY_APPLIANCE_DEVICE_STATE, episodeConsumed: true,
  session: { programMinutes: 180, control: 'full', phase: { ...armedPhase, plan } },
});
const armed = armedWith({ kind: 'wait', plannedStartMs: 5, reason: 'cheaper_later' });

describe('appliance session store', () => {
  it('reads each phase as stored, and an armed run with its plan to choose again', () => {
    const { port } = settingsWith({ version: 1, devices: {
      dw: record({ programMinutes: 180, control: 'full', phase: { kind: 'running', run } }),
      hc: record({
        programMinutes: 150, control: 'observe',
        phase: { kind: 'pause_sent', run, atMs: 4, hourMs: 0, mark: 'm', confirmed: true, settled: false },
      }),
      aeg: record({ programMinutes: 180, control: 'full', phase: armedPhase }),
    } });
    const store = new ApplianceSessionStore(port);
    expect(store.read('dw')).toEqual({ kind: 'resolved', state: record({
      programMinutes: 180, control: 'full', phase: { kind: 'running', run },
    }) });
    expect(store.read('hc')).toMatchObject({ kind: 'resolved', state: { session: { phase: { kind: 'pause_sent' } } } });
    expect(store.read('aeg')).toMatchObject({ kind: 'resolved', state: { session: { phase: { kind: 'armed', plan: null } } } });
  });

  it('reads a record with a missing or malformed field as unavailable', () => {
    const session = { programMinutes: 180, control: 'full', phase: { kind: 'running', run } };
    const { port } = settingsWith({ version: 1, devices: {
      latch: record(session, { leftToOwner: 'yes' }),
      missing: { episodeConsumed: true, session, lastEnd: null },
      reason: record(null, { lastEnd: { atMs: 1, reason: 'not_a_reason' } }),
      phase: record({ ...session, phase: { kind: 'running' } }),
      start: record({ ...session, phase: { kind: 'running', run: { ...run, start: { kind: 'sent' } } } }),
      length: record(session, { longestProgramMinutes: 0 }),
    } });
    const store = new ApplianceSessionStore(port);
    for (const id of ['latch', 'missing', 'reason', 'phase', 'start', 'length']) {
      expect(store.read(id)).toEqual({ kind: 'unavailable' });
    }
  });

  it('never stores the plan of an armed run, and writes nothing when only the plan changed', () => {
    const settings = settingsWith(undefined);
    settings.values.delete(APPLIANCE_SESSIONS);
    const store = new ApplianceSessionStore(settings.port);
    store.write('dw', armed);
    expect(settings.values.get(APPLIANCE_SESSIONS)).toMatchObject({
      devices: { dw: { session: { phase: { kind: 'armed', plan: null } } } },
    });
    const replanned = armedWith(null);
    store.write('dw', replanned);
    expect(settings.writes()).toBe(1);
    expect(store.read('dw')).toEqual({ kind: 'resolved', state: replanned });
  });
});
