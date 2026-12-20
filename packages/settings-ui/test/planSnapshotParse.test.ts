import { describe, expect, it } from 'vitest';
import { parsePlanSnapshot } from '../src/ui/planSnapshotParse.ts';
import { uiDeviceFixture } from './helpers/deviceStatusFixture.ts';

const device = () => uiDeviceFixture({ currentState: 'off', plannedState: 'shed', reason: { code: 'capacity' } });

describe('parsePlanSnapshot resolved status boundary', () => {
  it('accepts a clean authoritative presentation without copying or resolving it', () => {
    const payload = { devices: [device()], rescuableDeviceIds: [] };
    expect(parsePlanSnapshot(payload)).toBe(payload);
  });

  it('accepts only planner-confirmed price job kinds', () => {
    expect(parsePlanSnapshot({ devices: [{ ...device(), priceOnlyJob: 'temperature' }] })).not.toBeNull();
    expect(parsePlanSnapshot({ devices: [{ ...device(), priceOnlyJob: 'task' }] })).not.toBeNull();
    const parsed = parsePlanSnapshot({ devices: [{ ...device(), priceOnlyJob: 'shared_current' }] });
    expect(parsed?.devices).toEqual([device()]);
  });

  it('rejects absent or malformed status rather than reconstructing it from old axes', () => {
    for (const status of [undefined, null, {}, { ...device().status, kind: 'unknown' },
      { ...device().status, reason: { text: 42 } },
      { ...device().status, rail: { labels: [42], activeIndex: 'low' } },
      { ...device().status, reason: { text: 'Wait', countdown: { endsAtMs: NaN } } },
      { ...device().status, reading: undefined },
      { ...device().status, reading: { kind: 'temperature', currentC: 20, targetC: '21' } },
      { ...device().status, reading: { kind: 'battery', percent: Number.NaN } }]) {
      expect(parsePlanSnapshot({ devices: [{ ...device(), status, currentState: 'off', plannedState: 'shed' }] }))
        .toBeNull();
    }
  });

  it('drops a malformed optional checklist and keeps the device reason', () => {
    const charger = { ...device(), isEvCharger: true };
    const reason = { text: 'Waiting for available power', chargingStartChecks: [{ label: 'Enough power', state: 'new_state' }] };
    const parsed = parsePlanSnapshot({ devices: [{ ...charger, status: { ...charger.status, reason } }] });
    expect(parsed?.devices?.[0]?.status.reason).toEqual({ text: 'Waiting for available power' });
  });

  it('carries the status reading as numbers beside the fact line', () => {
    const heater = uiDeviceFixture({
      currentState: 'on', plannedState: 'keep',
      temperature: { currentTemperature: 54, currentTarget: 65, plannedTarget: 65, thermalDirection: 'heating' },
    });
    expect(heater.status.reading).toEqual({ kind: 'temperature', currentC: 54, targetC: 65 });
    expect(parsePlanSnapshot({ devices: [heater] })?.devices?.[0]?.status.reading)
      .toEqual({ kind: 'temperature', currentC: 54, targetC: 65 });
    expect(uiDeviceFixture({ currentState: 'on', plannedState: 'keep', isEvCharger: true,
      stateOfCharge: { level: { kind: 'known', percent: 58, observedAtMs: 0 } } }).status.reading)
      .toEqual({ kind: 'battery', percent: 58 });
    // A plain on/off device's measure is its draw.
    expect(device().status.reading).toBeNull();
  });

  it('drops retired state inputs before inward consumers can use them', () => {
    const status = device().status;
    const parsed = parsePlanSnapshot({ devices: [{ ...device(), status,
      currentState: 'on', plannedState: 'keep', reason: { code: 'keep' },
      temperature: { plannedTarget: 21 }, steppedLoad: { targetStepId: 'max' },
      binaryCommandPending: true, execution: { desiredBinary: 'on' },
    }] });
    const accepted = parsed?.devices?.[0];
    expect(accepted?.status).toBe(status);
    for (const key of ['currentState', 'plannedState', 'reason', 'temperature', 'steppedLoad',
      'binaryCommandPending', 'execution']) expect(accepted).not.toHaveProperty(key);
  });

  it.each(['available', 'controllable', 'isEvCharger'])('requires a resolved %s boolean', (key) => {
    for (const value of [undefined, null, 1, 'true']) {
      expect(parsePlanSnapshot({ devices: [{ ...device(), [key]: value }] })).toBeNull();
    }
  });
});

describe('parsePlanSnapshot meta guard', () => {
  // The fields both variants carry; `validMeta` is the measured variant on top.
  const baseMeta = {
    gridImportCeiling: { kind: 'off' },
    gridImportTargetKw: null,
    totalKw: 4.2,
    softLimitKw: 9.5,
    capacitySoftLimitKw: 9.5,
    budgetPaceKw: null,
    projectedExemptKw: null,
    softLimitSource: 'capacity',
    hardCapLimitKw: 12,
    hardCapSource: 'configured',
    configuredHardCapLimitKw: 12,
    capacityPeriodMinutes: 60,
    capacityPeriodCoverageComplete: true,
    usedKWh: 1.2,
    hourBudgetKWh: 9.5,
    minutesRemaining: 30,
    lastPowerUpdateMs: 1_700_000_000_000,
  };
  const validMeta = {
    ...baseMeta,
    powerIsMeasured: true,
    controlledKw: 2,
    uncontrolledKw: 2.2,
  };

  it('accepts genuine absence of both control axes and a grid-only snapshot', () => {
    const disabled = {
      meta: { ...validMeta, softLimitKw: null, capacitySoftLimitKw: null, softLimitSource: null },
      devices: [],
      rescuableDeviceIds: [],
    };
    expect(parsePlanSnapshot(disabled)).toBe(disabled);
    const grid = {
      meta: {
        ...validMeta,
        capacitySoftLimitKw: null,
        gridImportCeiling: { kind: 'on', limitKw: 3.3, source: 'grid_import_limit' },
        gridImportTargetKw: 3.135,
        softLimitKw: 3.135,
        softLimitSource: 'grid',
      },
      devices: [],
      rescuableDeviceIds: [],
    };
    expect(parsePlanSnapshot(grid)).toBe(grid);
    const fuse = {
      ...grid,
      meta: { ...grid.meta, gridImportCeiling: { kind: 'on', limitKw: 13.8, source: 'main_fuse' } },
    };
    expect(parsePlanSnapshot(fuse)).toBe(fuse);
  });

  it.each([
    ['missing', undefined],
    ['the old bare number', 3.3],
    ['an unknown source', { kind: 'on', limitKw: 3.3, source: 'meter' }],
    ['a non-finite limit', { kind: 'on', limitKw: Number.NaN, source: 'main_fuse' }],
    ['an unknown kind', { kind: 'maybe' }],
  ])('rejects a meta whose grid import ceiling is %s', (_label, gridImportCeiling) => {
    const meta: Record<string, unknown> = { ...validMeta, gridImportCeiling };
    if (gridImportCeiling === undefined) delete meta.gridImportCeiling;
    expect(parsePlanSnapshot({ meta, devices: [], rescuableDeviceIds: [] })).toBeNull();
  });

  it('passes a complete meta through identity-preserving', () => {
    const payload = { meta: validMeta, devices: [], rescuableDeviceIds: [] };
    expect(parsePlanSnapshot(payload)).toBe(payload);
  });

  it('keeps the nullable pace pair as null, and rejects a null meter pair — a reading always exists', () => {
    // The pace pair's null = no daily-budget axis (a real state). The meter
    // pair is always numbers now: a snapshot exists only behind the
    // measurement gate, so "no reading" is not a plan-meta state any more.
    const paceNull = {
      meta: { ...validMeta, budgetPaceKw: null, projectedExemptKw: null },
      devices: [],
      rescuableDeviceIds: [],
    };
    expect(parsePlanSnapshot(paceNull)).toBe(paceNull);
    expect(parsePlanSnapshot({
      meta: { ...validMeta, totalKw: null, uncontrolledKw: null },
      devices: [],
    })).toBeNull();
  });

  it.each([
    ['a missing required number', { hardCapLimitKw: undefined }],
    ['a null where null is not a value', { softLimitKw: null }],
    ['NaN', { controlledKw: Number.NaN }],
    ['Infinity', { usedKWh: Number.POSITIVE_INFINITY }],
    ['a non-number', { minutesRemaining: '30' }],
    ['a non-member softLimitSource', { softLimitSource: 'both' }],
    ['a missing hardCapSource', { hardCapSource: undefined }],
    ['a missing configured hard cap', { configuredHardCapLimitKw: undefined }],
    ['a non-member hardCapSource', { hardCapSource: 'meter' }],
    ['a missing capacity period', { capacityPeriodMinutes: undefined }],
    ['an unsupported capacity period', { capacityPeriodMinutes: 30 }],
    ['a missing capacity-period coverage verdict', { capacityPeriodCoverageComplete: undefined }],
  ])('rejects the whole payload for %s', (_label, patch) => {
    // Rejecting rather than repairing: there is no useful hero to draw from a
    // partial meta, and the hero reads these numbers without hedging — before
    // this guard, a missing `hardCapLimitKw` reached `.toFixed()` and threw.
    expect(parsePlanSnapshot({ meta: { ...validMeta, ...patch }, devices: [] })).toBeNull();
  });

  it.each([
    ['a reading but no background split', { totalKw: 4.2, uncontrolledKw: null }],
    ['a background split but no reading', { totalKw: null, uncontrolledKw: 2.2 }],
  ])('rejects %s — the meter pair is one fact', (_label, patch) => {
    // Accepting a mismatched pair is worse than a wrong number: the hero needs
    // both to build its input, so it would fall to the loading skeleton while
    // the accepted payload had already replaced the last good plan.
    expect(parsePlanSnapshot({ meta: { ...validMeta, ...patch }, devices: [] })).toBeNull();
  });

  it('accepts the unmeasured variant with no derived figures, and requires them on the measured one', () => {
    // The wire meta is a union on `powerIsMeasured`. Unmeasured carries the
    // bare signal and what the silent-meter pass did — the hero draws nothing
    // from it, so there is no headroom or managed/background split to require.
    // Measured requires all three.
    for (const silentMeterDirective of ['shed', 'hold']) {
      const unmeasured = {
        meta: { ...baseMeta, powerIsMeasured: false, silentMeterDirective }, devices: [], rescuableDeviceIds: [],
      };
      expect(parsePlanSnapshot(unmeasured)).toBe(unmeasured);
    }
    expect(parsePlanSnapshot({ meta: { ...baseMeta, powerIsMeasured: false }, devices: [] })).toBeNull();
    expect(parsePlanSnapshot({ meta: { ...baseMeta, powerIsMeasured: true }, devices: [] })).toBeNull();
    expect(parsePlanSnapshot({ meta: { ...validMeta, uncontrolledKw: undefined }, devices: [] })).toBeNull();
  });

  it('rejects a meta that does not say whether it was measured', () => {
    expect(parsePlanSnapshot({ meta: { ...validMeta, powerIsMeasured: undefined }, devices: [] })).toBeNull();
    expect(parsePlanSnapshot({ meta: { ...validMeta, powerIsMeasured: 'yes' }, devices: [] })).toBeNull();
  });

  it('leaves a payload with no meta alone', () => {
    const payload = { devices: [], rescuableDeviceIds: [] };
    expect(parsePlanSnapshot(payload)).toBe(payload);
  });
});

describe('parsePlanSnapshot rescue gate', () => {
  it('keeps a well-formed list on the identical payload', () => {
    const payload = { devices: [], rescuableDeviceIds: ['heater-1'] };
    expect(parsePlanSnapshot(payload)).toBe(payload);
  });

  it.each([
    ['missing', undefined],
    ['not a list', 'heater-1'],
    ['holding a non-id', ['heater-1', 7]],
  ])('offers no rescue for a %s list, and keeps the plan', (_label, rescuableDeviceIds) => {
    const parsed = parsePlanSnapshot({ devices: [device()], rescuableDeviceIds });
    expect(parsed?.rescuableDeviceIds).toEqual([]);
    expect(parsed?.devices).toHaveLength(1);
  });
});

it('requires a generation and an unmeasured price-only plan', () => {
  const meta = { operatingMode: 'price_only', generation: 1, powerIsMeasured: false };
  expect(parsePlanSnapshot({ meta })?.meta).toEqual(meta);
  for (const generation of [null, -1, 1.2, '1']) expect(parsePlanSnapshot({ meta: { ...meta, generation } })).toBeNull();
  expect(parsePlanSnapshot({ meta: { ...meta, powerIsMeasured: true } })).toBeNull();
});
