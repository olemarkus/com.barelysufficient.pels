/**
 * @vitest-environment node
 */
import type { PelsHost } from '../../lib/app/pelsHost';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import type { SettingsUiPlanMetaSnapshot, SettingsUiPlanSnapshot } from '../../packages/contracts/src/settingsUi/plan';
import { uiDeviceFixture } from '../../packages/settings-ui/test/helpers/deviceStatusFixture';
import { buildPlanMeta, buildUnmeasuredPlanMeta } from '../../packages/settings-ui/test/helpers/planMetaFixture';
import { buildHeadroomWidgetPayload } from '../../widgets/headroom/src/headroomWidgetPayload';

// The widget's own part: which state the tile is in, and how the shared answer
// maps onto it. What the answer is for each limit is the Overview hero's spec
// (`packages/settings-ui/test/overviewHero.test.ts`).

const NOW = Date.UTC(2026, 2, 19, 10);

const heldHeater = uiDeviceFixture({
  id: 'heater', name: 'Heater', currentState: 'off', plannedState: 'shed', currentDrawKw: 0,
  reason: 'shed due to capacity',
});

type Home = {
  meta?: SettingsUiPlanMetaSnapshot;
  devices?: SettingsUiPlanSnapshot['devices'];
  phaseAmps?: number;
  measured?: boolean;
  priceLevel?: string;
  dryRun?: boolean;
};

const metaOf = (overrides: Parameters<typeof buildPlanMeta>[0] = {}) => (
  buildPlanMeta({ lastPowerUpdateMs: NOW - 5_000, ...overrides })
);

const payload = ({
  meta = metaOf(), devices = [], phaseAmps, measured = true, priceLevel = 'normal', dryRun = false,
}: Home = {}) => {
  const planStatuses = createPlanStatusRegistry();
  planStatuses.publish(MAIN_HOME_ID, { priceLevel } as never);
  return buildHeadroomWidgetPayload({
    planStatuses,
    getLatestPlanSnapshotForUi: () => ({ meta, devices }),
    mainTracker: { getState: () => (measured ? { lastPowerW: 4200, lastTimestamp: NOW } : {}) },
    capacityGuard: {
      phaseReadings: {
        current: () => (phaseAmps === undefined ? { kind: 'none' } : {
          kind: 'healthy', signed: false, acceptedAtMs: NOW, phases: [{ phase: 'L1', kw: 5, currentA: phaseAmps }],
        }),
        meterCapabilityIds: () => [],
      },
    },
    capacitySettingsStore: { mainFuse: () => ({ kind: 'on', supply: 'three_phase_neutral', amps: 25 }) },
    getCapacityScalars: () => ({ dryRun }),
  } as unknown as PelsHost, NOW);
};

describe('buildHeadroomWidgetPayload', () => {
  it('says how much room there is while no limit presses', () => {
    expect(payload()).toEqual({
      state: 'ready',
      figure: '4.2',
      unit: 'kW now',
      limit: 'Reduces near 9.5 kW',
      meter: expect.objectContaining({ critical: null }),
      line: '5.3 kW available',
      alarming: false,
      priceChip: null,
      stale: false,
    });
  });

  it('gives the shared answer and its gauge while a limit presses', () => {
    expect(payload({ devices: [heldHeater] })).toMatchObject({ line: 'Holding back 1 device', alarming: false });
    expect(payload({ devices: [heldHeater], dryRun: true })).toMatchObject({ line: 'Would hold back 1 device' });
    const fuse = { gridImportCeiling: { kind: 'on', limitKw: 17.25, source: 'main_fuse' } } as const;
    expect(payload({ meta: metaOf({ ...fuse, unrelievedPhase: 'L1' }), phaseAmps: 27 })).toMatchObject({
      figure: '27', unit: 'A on L1', limit: 'Main fuse 25 A', line: 'L1 is over your main fuse', alarming: true,
      meter: { critical: expect.any(String) },
    });
  });

  it('measures the room left to where PELS starts reducing, not to the fuse above it', () => {
    const meta = metaOf({
      totalKw: 12, softLimitKw: 16.4, softLimitSource: 'grid', gridImportTargetKw: 16.4, capacitySoftLimitKw: null,
      capacityPeriodProjection: { kind: 'none' }, gridImportCeiling: { kind: 'on', limitKw: 17.25, source: 'main_fuse' },
    });
    expect(payload({ meta })).toMatchObject({
      figure: '12.0', limit: 'Reduces near 16.4 kW', line: '4.4 kW available',
    });
  });

  it('draws no meter while the home exports', () => {
    expect(payload({ meta: metaOf({ totalKw: -2 }) })).toMatchObject({
      figure: '2.0', unit: 'kW exported now', limit: null, meter: null, line: '11.5 kW available',
    });
  });

  it('keeps the last figures of an old reading and withdraws every claim about now', () => {
    const old = payload({
      meta: metaOf({ totalKw: 20, unrelievedPhase: 'L1', lastPowerUpdateMs: NOW - 120_000 }),
      devices: [heldHeater], phaseAmps: 27,
    });
    expect(old).toMatchObject({
      figure: '20.0', unit: 'kW now', line: 'No recent power reading', alarming: false, stale: true,
      meter: { critical: null },
    });
  });

  it('marks a cheap and an expensive price, the latter never in the alarm\'s red', () => {
    expect(payload({ priceLevel: 'cheap' })).toMatchObject({ priceChip: { label: 'Price low', tone: 'ok' } });
    expect(payload({ priceLevel: 'expensive' })).toMatchObject({ priceChip: { label: 'Price high', tone: 'warn' } });
  });

  it('names why there is nothing to draw', () => {
    const empty = (subtitle: string) => ({ state: 'empty', subtitle });
    expect(payload({ measured: false })).toEqual(empty('No data yet'));
    expect(payload({ meta: buildUnmeasuredPlanMeta() })).toEqual(empty('No new power readings'));
    expect(payload({ meta: metaOf({ softLimitKw: null, softLimitSource: null }) }))
      .toEqual(empty('Power limits off'));
  });

  it('has no limit to show in a price-only home, which never has a reading', () => {
    const meta = { operatingMode: 'price_only', generation: 1, powerIsMeasured: false } as const;
    expect(payload({ meta, measured: false })).toEqual({ state: 'empty', subtitle: 'Power limits off' });
  });
});
