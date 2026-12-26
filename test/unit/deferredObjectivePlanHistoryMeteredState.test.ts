// Unit tests for the persisted in-progress metered-delivery row (commitment, start
// progress, hour-start bookings): the boundary that resolves a saved row (including rows saved by an
// older build) into the state the plan-history recorder restores after a restart.
import {
  type MeteredRunCommitment,
  migrateMeteredDeliveryState,
  parsePersistedMeteredDeliveryState,
  type PersistedMeteredDeliveryState,
} from '../../lib/objectives/deferredObjectives/planHistoryMeteredState';

const HOUR_MS = 60 * 60 * 1000;

const state = (overrides: Partial<PersistedMeteredDeliveryState> = {}): PersistedMeteredDeliveryState => ({
  version: 1,
  deliveryEvidence: { explanation: { kind: 'legacy_unrecorded' }, nonDelivery: { kind: 'none' } },
  commitment: { kind: 'known', kwh: 5 },
  deviceId: 'dev',
  deadlineAtMs: 6 * HOUR_MS,
  startedAtMs: 0,
  startProgressValue: 50,
  deliveredKWh: 0,
  totalCost: 0,
  costDisplay: null,
  deliveryPriceComplete: true,
  hourlyContributions: [],
  hourStartBookings: [{ atMs: 0, endsAtMs: (0) + HOUR_MS, bookedKWh: 2 }, { atMs: HOUR_MS, endsAtMs: (HOUR_MS) + HOUR_MS, bookedKWh: 0 }],
  ...overrides,
});

it('canonicalizes preparation provenance at the restore boundary', () => {
  const preparation = { scheduleId: 'morning', occurrenceKey: '1970-01-01|06:00', atMs: 6 * HOUR_MS, mode: 'Home' };
  const raw = { ...state(), preparation: { ...preparation, mode: ' Home ', extra: 'discard' } };

  expect(parsePersistedMeteredDeliveryState(raw)?.preparation).toEqual(preparation);
  expect(parsePersistedMeteredDeliveryState({ ...raw, deadlineAtMs: 7 * HOUR_MS })).toBeUndefined();
});

describe('parsePersistedMeteredDeliveryState hour-start bookings', () => {
  it('accepts a row with hour-start bookings, zero bookings included', () => {
    expect(parsePersistedMeteredDeliveryState(state())).toBeDefined();
  });

  it('accepts a row with no hour recorded yet', () => {
    expect(parsePersistedMeteredDeliveryState(state({ hourStartBookings: [] }))).toBeDefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ['a negative booking', { hourStartBookings: [{ atMs: 0, endsAtMs: (0) + HOUR_MS, bookedKWh: -0.5 }] }],
    ['a non-finite booked hour', { hourStartBookings: [{ atMs: Number.NaN, endsAtMs: (Number.NaN) + HOUR_MS, bookedKWh: 1 }] }],
    // The same guard as the finalized entry's (`isHourStartBooking`).
    ['a negative booked hour', { hourStartBookings: [{ atMs: -HOUR_MS, endsAtMs: (-HOUR_MS) + HOUR_MS, bookedKWh: 1 }] }],
    ['hour-start bookings that are not a list', { hourStartBookings: {} }],
    ['missing hour-start bookings', { hourStartBookings: undefined }],
  ])('rejects %s', (_label, overrides) => {
    expect(parsePersistedMeteredDeliveryState({ ...state(), ...overrides })).toBeUndefined();
  });
});

describe('a run saved with the retired device idle evidence', () => {
  it('still loads, whatever the retired field holds', () => {
    expect(parsePersistedMeteredDeliveryState({
      ...state(),
      deviceIdleEvidence: {
        firstIdleAtMs: HOUR_MS, lastAcceptedAtMs: 2 * HOUR_MS, permittedIdleMs: -1, planningSpeedKw: 2,
      },
    })).toBeDefined();
  });
});

describe('a run capture and the retired initialEnergyNeededKWh', () => {
  const capture = {
    objectiveKind: 'temperature', targetValue: 65, finalProgressValue: 55, finalProgressDirection: 'increasing',
    usedDeadlineReserve: false, observedIntervals: [], originalPlan: null, finalPlan: null,
    revisionCount: 0, revisions: [], progressSamples: [], hasDeliveryContribution: true,
  };

  it('keeps a capture an older build saved with it, and drops it', () => {
    const parsed = parsePersistedMeteredDeliveryState({ ...state(), capture: { ...capture, initialEnergyNeededKWh: 4 } });
    expect(parsed?.capture).toEqual(capture);
  });

  it('keeps a capture saved without it', () => {
    expect(parsePersistedMeteredDeliveryState({ ...state(), capture })?.capture).toEqual(capture);
  });
});

describe('migrateMeteredDeliveryState hour-start bookings', () => {
  it('resolves a row saved before hour-start bookings existed to none captured', () => {
    const { version: _version, hourStartBookings: _bookings, ...legacy } = state();
    const migrated = migrateMeteredDeliveryState(legacy);
    expect(migrated).toEqual({ ...legacy, version: 1, hourStartBookings: [] });
    expect(parsePersistedMeteredDeliveryState(migrated)).toBeDefined();
  });

  it('keeps saved bookings as written and leaves a malformed list for the validator', () => {
    expect((migrateMeteredDeliveryState(state()) as PersistedMeteredDeliveryState).hourStartBookings)
      .toEqual(state().hourStartBookings);
    const malformed = migrateMeteredDeliveryState({ ...state(), hourStartBookings: 'none' });
    expect(parsePersistedMeteredDeliveryState(malformed)).toBeUndefined();
  });
});

describe('parsePersistedMeteredDeliveryState commitment and start progress', () => {
  it.each<[string, MeteredRunCommitment]>([
    ['learning', { kind: 'learning', startProgressValue: 50 }],
    ['known', { kind: 'known', kwh: 3 }],
    ['unknown', { kind: 'unknown' }],
  ])('accepts a %s commitment', (_label, commitment) => {
    expect(parsePersistedMeteredDeliveryState(state({ commitment }))).toBeDefined();
  });

  it('accepts a run saved before any trusted progress reading', () => {
    expect(parsePersistedMeteredDeliveryState(state({ startProgressValue: null }))).toBeDefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ['an unknown commitment kind', { commitment: { kind: 'guessing' } }],
    // A learning row is saved only with its start anchor.
    ['a learning commitment with no anchor', { commitment: { kind: 'learning' } }],
    ['a learning commitment with a null anchor', { commitment: { kind: 'learning', startProgressValue: null } }],
    ['a negative known commitment', { commitment: { kind: 'known', kwh: -1 } }],
    ['a non-finite start progress', { startProgressValue: Number.NaN }],
    ['a missing start progress', { startProgressValue: undefined }],
    ['a non-numeric start progress', { startProgressValue: 'fifty' }],
  ])('rejects %s', (_label, overrides) => {
    expect(parsePersistedMeteredDeliveryState({ ...state(), ...overrides })).toBeUndefined();
  });
});

describe('migrateMeteredDeliveryState commitment and start progress', () => {
  it('resolves a row saved before start progress existed to an untrusted start', () => {
    const { version: _version, startProgressValue: _start, ...legacy } = state();
    const migrated = migrateMeteredDeliveryState(legacy);
    expect(migrated).toEqual({ ...legacy, version: 1, startProgressValue: null });
    expect(parsePersistedMeteredDeliveryState(migrated)).toBeDefined();
  });

  it('keeps a saved unknown commitment unknown and a saved learning one learning', () => {
    const asState = (raw: unknown) => raw as PersistedMeteredDeliveryState;
    expect(asState(migrateMeteredDeliveryState(state({ commitment: { kind: 'unknown' } }))).commitment)
      .toEqual({ kind: 'unknown' });
    expect(asState(migrateMeteredDeliveryState(state({ commitment: { kind: 'learning', startProgressValue: 50 } })))
      .commitment).toEqual({ kind: 'learning', startProgressValue: 50 });
  });
});

describe('metered delivery completion snapshot', () => {
  const completion = {
    objectiveKind: 'temperature' as const, targetValue: 65,
    metAtMs: HOUR_MS, metReason: 'stalled' as const, finalProgressValue: 62,
    finalProgressDirection: 'increasing' as const,
  };

  it('accepts legacy rows and round-trips a valid completion', () => {
    expect(parsePersistedMeteredDeliveryState(state())).toBeDefined();
    const current = state({ completion });
    expect(parsePersistedMeteredDeliveryState(current)).toBeDefined();
    expect(migrateMeteredDeliveryState(current)).toEqual(current);
  });

  it.each([Number.NaN, -1, 7 * HOUR_MS])('drops invalid completion time %s without losing delivery', (metAtMs) => {
    const current = state({ deliveredKWh: 4, completion: { ...completion, metAtMs } });
    expect(parsePersistedMeteredDeliveryState(current)).toBeUndefined();
    const migrated = migrateMeteredDeliveryState(current);
    expect(parsePersistedMeteredDeliveryState(migrated)).toBeDefined();
    expect(migrated).toEqual(state({ deliveredKWh: 4 }));
  });

  // A car stopped at its limit short of the target no longer meets the task, so
  // a run saved as met there resumes unmet with its delivery kept.
  it('drops a completion saved as met at the car\'s own limit without losing delivery', () => {
    const atLimit = {
      ...completion, objectiveKind: 'ev_soc' as const, targetValue: 80,
      metReason: 'observed_limit' as const, finalProgressValue: 70,
    };
    const migrated = migrateMeteredDeliveryState(state({ deliveredKWh: 4, completion: atLimit }));
    expect(parsePersistedMeteredDeliveryState(migrated)).toBeDefined();
    expect(migrated).toEqual(state({ deliveredKWh: 4 }));
  });

  it('keeps a saved stop at the device\'s own limit, and reads anything else as no stop', () => {
    expect(parsePersistedMeteredDeliveryState(state({ deviceStopped: true }))?.deviceStopped).toBe(true);
    for (const deviceStopped of [false, 'yes', 1]) {
      const parsed = parsePersistedMeteredDeliveryState({ ...state({ deliveredKWh: 4 }), deviceStopped });
      expect(parsed).toEqual(state({ deliveredKWh: 4 }));
    }
  });
});

describe('metered delivery interval migration', () => {
  it('upgrades an unversioned hourly row without changing its energy or paid cost', () => {
    const { version: _version, ...current } = state();
    const legacy = {
      ...current,
      deliveredKWh: 1.25,
      totalCost: -0.75,
      hourlyContributions: [{ atMs: HOUR_MS, deliveredKWh: 1.25, priceValue: -0.6, tone: 'cheap' }],
      hourStartBookings: [{ atMs: HOUR_MS, bookedKWh: 2 }],
    };
    const migrated = migrateMeteredDeliveryState(legacy);
    expect(parsePersistedMeteredDeliveryState(migrated)).toBeDefined();
    expect(migrated).toMatchObject({
      version: 1, deliveredKWh: 1.25, totalCost: -0.75,
      hourlyContributions: [{ atMs: HOUR_MS, endsAtMs: 2 * HOUR_MS }],
      hourStartBookings: [{ atMs: HOUR_MS, endsAtMs: 2 * HOUR_MS }],
    });
  });

  it('keeps native quarter bounds and rejects missing current endpoints or an unknown version', () => {
    const current = state({
      hourlyContributions: [{
        atMs: HOUR_MS, endsAtMs: HOUR_MS * 1.25, deliveredKWh: 0.5, priceValue: 1, tone: 'normal',
      }],
      hourStartBookings: [{ atMs: HOUR_MS, endsAtMs: HOUR_MS * 1.25, bookedKWh: 0.5 }],
    });
    expect(migrateMeteredDeliveryState(current)).toEqual(current);
    expect(parsePersistedMeteredDeliveryState(current)).toBeDefined();
    expect(parsePersistedMeteredDeliveryState(migrateMeteredDeliveryState({ ...current, version: 2 }))).toBeUndefined();
    expect(parsePersistedMeteredDeliveryState(migrateMeteredDeliveryState({
      ...current, hourStartBookings: [{ atMs: HOUR_MS, bookedKWh: 0.5 }],
    }))).toBeUndefined();
  });
});
