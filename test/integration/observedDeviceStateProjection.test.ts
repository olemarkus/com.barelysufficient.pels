import { buildBinaryObservation } from '../utils/binaryObservationTestUtils';
import { DeviceTransport } from '../../lib/device/deviceTransport';
import {
  createTestDeviceTransport,
  initWithLiveFeed,
} from '../helpers/deviceTransportHarness';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { ObservedStateEmitter } from '../../lib/observer/observedStateEvents';
import { ObservedHomePower } from '../../lib/observer/observedHomePower';
import { ObservedDeviceStateProjection } from '../../lib/observer/observedDeviceStateProjection';
import { projectObservedState } from '../../lib/device/observedStateProjection';
import { hasObservedStateOfCharge } from '../../packages/shared-domain/src/stateOfChargeObservedState';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import { transportSnapshotFixture } from '../utils/deviceSnapshotFixture';
import type { Logger } from '../../lib/utils/types';
import type {
    ObservedStateChangedEvent,
    ObservedStateRefreshEvent,
} from '../../lib/ports/observedStateEvents';
import {
    TARGETED_DEVICE_MISS_GRACE_MS,
    TARGETED_DEVICE_MISS_GRACE_READS,
} from '../../lib/device/transport/targetedSnapshotMerge';
import { mockHomeyInstance } from '../mocks/homey';
import Homey from 'homey';
import * as homeyApi from '../../lib/device/transport/managerHomeyApi';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import type {
    ObservedDeviceState,
    ReportedStepObservedProbe,
    StateOfChargeObservedProbe,
} from '../../packages/contracts/src/types';
import { hasObservedTemperature } from '../../packages/shared-domain/src/temperatureObservedState';
import { resolveThermalDirection } from '../../lib/observer/thermalDirection';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const mockApiGet = vi.fn();
const mockApiPut = vi.fn().mockResolvedValue(undefined);
const mockGetLiveReport = vi.fn();

type Harness = {
    transport: DeviceTransport;
    projection: ObservedDeviceStateProjection;
};

async function buildHarness(): Promise<Harness> {
    const loggerMock = {
        log: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
        structuredLog: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
    };
    const emitter = new ObservedStateEmitter();
    const projection = new ObservedDeviceStateProjection();
    // Subscribe the projection to the emitter exactly as app.ts wiring does.
    emitter.onObservedStateChanged((event) => projection.applyDelta(event));
    emitter.onObservedStateRefresh((event) => projection.applyRefresh(event));

    const transport = createTestDeviceTransport(
        mockHomeyInstance as unknown as Homey.App,
        loggerMock as unknown as Logger,
        undefined,
        undefined,
        {
            observedStateDispatcher: emitter.asDispatcher(new ObservedHomePower()),
        },
    );
    await initWithLiveFeed(transport);
    return { transport, projection };
}

// Homey dates every capability value it reports; a fixture without a
// `lastUpdated` is a read the device-read contract ignores.
const READ_AT = '2026-03-20T06:00:00.000Z';

const device = (id: string, overrides: Record<string, unknown> = {}) => ({ ...HOMEY_DEVICE_FIELDS,
    id,
    name: id,
    class: 'heater',
    capabilities: ['measure_power', 'onoff'],
    capabilitiesObj: {
        measure_power: { value: 1000, id: 'measure_power', lastUpdated: '2026-03-20T05:00:00.000Z' },
        onoff: { value: false, id: 'onoff', lastUpdated: '2026-03-20T05:00:00.000Z' },
        ...(overrides.capabilitiesObj as Record<string, unknown> ?? {}),
    },
    ...overrides,
});

function onoffDevice(id: string, value: boolean, lastUpdated: string) {
    return device(id, {
        capabilitiesObj: {
            measure_power: { value: 1000, id: 'measure_power', lastUpdated },
            onoff: { value, id: 'onoff', lastUpdated },
        },
    });
}

function temperatureDevice(id: string) {
    return device(id, {
        capabilities: ['measure_power', 'onoff', 'measure_temperature', 'target_temperature'],
        capabilitiesObj: {
            measure_power: { value: 1000, id: 'measure_power', lastUpdated: READ_AT },
            onoff: { value: true, id: 'onoff', lastUpdated: READ_AT },
            measure_temperature: { value: 19, id: 'measure_temperature', units: '°C', lastUpdated: READ_AT },
            target_temperature: { value: 21, id: 'target_temperature', units: '°C', lastUpdated: READ_AT },
        },
    });
}

/** A reversible unit, whose `thermostat_mode` says which way its setpoint moves demand. */
function heatPumpDevice(id: string, thermostatMode: string, modeLastUpdated: string = READ_AT) {
    return device(id, {
        capabilities: ['measure_power', 'onoff', 'measure_temperature', 'target_temperature', 'thermostat_mode'],
        capabilitiesObj: {
            measure_power: { value: 1000, id: 'measure_power', lastUpdated: READ_AT },
            onoff: { value: true, id: 'onoff', lastUpdated: READ_AT },
            measure_temperature: { value: 25, id: 'measure_temperature', units: '°C', lastUpdated: READ_AT },
            target_temperature: { value: 22, id: 'target_temperature', units: '°C', lastUpdated: READ_AT },
            thermostat_mode: { value: thermostatMode, id: 'thermostat_mode', lastUpdated: modeLastUpdated },
        },
    });
}

function assertShadowEquality(harness: Harness): void {
    for (const snapshot of harness.transport.getSnapshot()) {
        expect(harness.projection.getObservedState(snapshot.id)).toEqual(
            projectObservedState(harness.transport.getSnapshotByDeviceId(snapshot.id)!),
        );
    }
}

describe('ObservedDeviceStateProjection (stage 4a shadow)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mockGetLiveReport.mockResolvedValue({ items: [] });
        vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(mockApiGet);
        vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(mockApiPut);
        vi.spyOn(homeyApi, 'getEnergyLiveReport').mockImplementation(() => mockGetLiveReport());
    });

    it('projects the complete exact-step observation cluster', () => {
        const snapshot: TransportDeviceSnapshot = transportSnapshotFixture({ available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
            id: 'ev-1',
            name: 'Charger',
            targets: [],
            reportedStepId: '25a',
            reportedStepPowerW: 5_750,
            reportedStepObservedAtMs: 2_000,
        });
        const projected: ObservedDeviceState & ReportedStepObservedProbe = projectObservedState(snapshot);

        expect(projected).toMatchObject({
            reportedStepId: '25a',
            reportedStepPowerW: 5_750,
            reportedStepObservedAtMs: 2_000,
        });
    });

    it('cold-start: serves nothing until the first refresh, then seeds the merged value', async () => {
        const h = await buildHarness();
        expect(h.projection.getObservedState('dev1')).toBeUndefined();

        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', true, '2026-03-20T06:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        const seeded = h.projection.getObservedState('dev1');
        expect(seeded).toBeDefined();
        expect(seeded?.binaryControl?.on).toBe(true);
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('publishes temperature only as a complete pair and removes only that facet on malformed input', async () => {
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: temperatureDevice('dev1') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        const admitted = h.projection.getObservedRecord('dev1');
        if (!admitted || !hasObservedTemperature(admitted)) {
            throw new Error('expected complete temperature observation');
        }
        expect(admitted.temperature).toEqual({
            currentTemperature: 19,
            target: expect.objectContaining({ id: 'target_temperature', value: 21 }),
            // The fixture declares no `thermostat_mode`, so the producer resolves
            // the direction every mode-less device has.
        });

        await emitCapability('dev1', 'measure_temperature', Number.NaN);

        const demoted = h.projection.getObservedRecord('dev1');
        expect(demoted).toBeDefined();
        expect(demoted?.binaryControl).toEqual({ on: true });
        expect(hasObservedTemperature(demoted!)).toBe(false);
        h.transport.destroy();
    });

    it('publishes a heating/cooling mode flip, so the plan does not read the old one', async () => {
        // The plan reads the OBSERVER's record in preference to the transport
        // snapshot (`readDeviceSurfaces`) and resolves the direction from the
        // mode it finds there. A `device.update` that changes only
        // `thermostat_mode` moves no measurement, no target and no availability —
        // so without the mode counting as a control-relevant change nothing
        // dispatches, and every meter-triggered plan until the next full refresh
        // shifts that device the wrong way.
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: heatPumpDevice('dev1', 'cooling') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        expect(h.projection.getObservedRecord('dev1')?.thermostatMode).toBe('cooling');
        expect(resolveThermalDirection({
            thermostatMode: h.projection.getObservedRecord('dev1')?.thermostatMode,
        })).toBe('cooling');

        // Only the mode moves. Every other capability reports its held value.
        emitDeviceUpdate(heatPumpDevice('dev1', 'heat', '2026-03-20T06:05:00.000Z'));

        expect(h.projection.getObservedRecord('dev1')?.thermostatMode).toBe('heat');
        expect(resolveThermalDirection({
            thermostatMode: h.projection.getObservedRecord('dev1')?.thermostatMode,
        })).toBe('heating');
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('shadow-equals the snapshot after an arbitrary refresh + realtime sequence', async () => {
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({
            dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z'),
            dev2: onoffDevice('dev2', true, '2026-03-20T06:00:00.000Z'),
        });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        // Realtime deltas through the real merge.
        await emitCapability('dev1', 'onoff', true);
        await emitCapability('dev2', 'measure_power', 2500);
        emitDeviceUpdate({ ...HOMEY_DEVICE_FIELDS,
            id: 'dev1',
            name: 'dev1',
            class: 'heater',
            capabilities: ['measure_power', 'onoff'],
            capabilitiesObj: { measure_power: { value: 1750, id: 'measure_power' } },
        });

        // A second refresh on top.
        mockApiGet.mockResolvedValue({
            dev1: onoffDevice('dev1', true, '2026-03-20T07:00:00.000Z'),
            dev2: onoffDevice('dev2', false, '2026-03-20T07:00:00.000Z'),
        });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('reflects a device.update immediately, with no trailing refresh (no one-cycle lag)', async () => {
        // Regression for the PR-4a Codex P2: the device.update path used to emit
        // the observed-state event BEFORE syncRealtimeDeviceUpdateSnapshot
        // committed, so the projection lagged one device.update until the next
        // refresh re-seeded it. With the emission deferred past the commit, the
        // post-update value is visible without any trailing refresh.
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(false);

        emitDeviceUpdate(onoffDevice('dev1', true, '2026-03-20T06:05:00.000Z'));

        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(true);
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it.each([
        ['measure_power', true],
        // Homey Energy's live figure is the same measurement, reached another way.
        ['homey_energy', true],
        // A rate from a cumulative counter trails by the device app's report interval.
        ['meter_power', false],
    ] as const)('tells consumers whether a %s reading is a live figure of the draw', (source, isDirect) => {
        const snapshot = {
            id: 'dev1', name: 'dev1', available: true, targets: [],
            measuredPowerKw: 2, measuredPowerSource: source,
        } as unknown as TransportDeviceSnapshot;
        expect(projectObservedState(snapshot).measuredPowerIsDirectMeasurement).toBe(isDirect);
    });

    it('copies every declared observed key — the projection is hand-written and drifts silently', () => {
        // `evChargingStateObservedAtMs` was declared on the observed surface, carried
        // in `PlanDeviceCarriedKey`, and never copied here: the type-level key-set
        // gate could not see it, because the omission is in the FUNCTION, not the
        // type. The descriptor projection is gated by an exhaustive
        // `Record<keyof DeviceDescriptorRead, true>`; this is the equivalent for the
        // observed half, and it is why a new observed field cannot be added to the
        // contract without being copied here.
        const everyObservedField: TransportDeviceSnapshot = {
            id: 'dev1', name: 'dev1', available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
            targets: [{ id: 'target_temperature', value: 21 }],
            binaryControl: { on: true },
            binaryControlObservation: { capabilityId: 'onoff', observedAtMs: 1, observedCapabilityIds: ['onoff'] },
            evCharging: true,
            evChargingObservedAtMs: 2,
            evChargingState: 'plugged_in_charging',
            evChargingStateObservedAtMs: 3,
            temperature: { currentTemperature: 19, target: { id: 'target_temperature', value: 21 } },
            stateOfCharge: stateOfChargeFixture({ percent: 55, observedAtMs: 4 }),
            measuredPowerKw: 1.5,
            measuredPowerObservedAtMs: 5,
            measuredPowerSource: 'measure_power',
            reportedStepId: 'low',
            reportedStepPowerW: 500,
            reportedStepObservedAtMs: 6,
            lastFreshDataMs: 7,
            lastUpdated: 9,
        } as unknown as TransportDeviceSnapshot;
        // The two the fixture carries only to satisfy the snapshot type: they are
        // DESCRIPTOR fields, and the observed projection is right not to copy them.
        const descriptorOnly = new Set(['expectedPowerKw', 'expectedPowerSource']);
        const projected = projectObservedState(everyObservedField);
        // The one field the projection exchanges rather than copies: where the
        // reading came from stays in the device layer, and consumers get what it
        // means instead.
        expect(projected.measuredPowerIsDirectMeasurement).toBe(true);
        expect(Object.keys(projected).sort()).toEqual([
            ...Object.keys(everyObservedField).filter((key) => !descriptorOnly.has(key) && key !== 'measuredPowerSource'),
            'measuredPowerIsDirectMeasurement',
        ].sort());
    });

    it('retains the receipt of each native sample and distinguishes callbacks from dated device reads', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const now = Date.parse(READ_AT);
        vi.setSystemTime(now);
        const h = await buildHarness();
        try {
            const dev = onoffDevice('dev1', false, READ_AT);
            mockApiGet.mockResolvedValue({ dev1: { ...dev, capabilities: [...dev.capabilities, 'meter_power'],
                capabilitiesObj: { ...dev.capabilitiesObj, meter_power: { value: 24, lastUpdated: READ_AT } } } });
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });
            const prior = h.projection.getRelayShedObservation('dev1');
            expect(prior).toMatchObject({ on: false, watts: { value: 1000, atMs: now, receivedAtMs: now,
                sourceDated: true }, energy: { kwh: 24, atMs: now, receivedAtMs: now } });
            vi.setSystemTime(now + 95_000);
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });
            expect(h.projection.getRelayShedObservation('dev1')).toEqual(prior);
            await emitCapability('dev1', 'measure_power', 0);
            expect(h.projection.getRelayShedObservation('dev1')?.watts).toEqual({
                value: 0, atMs: now + 95_000, receivedAtMs: now + 95_000, sourceDated: false,
            });
            await emitCapability('dev1', 'onoff', true);
            vi.setSystemTime(now + 96_000);
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });
            expect(h.projection.getRelayShedObservation('dev1')).toMatchObject({
                on: true, binaryAtMs: now + 95_000, lastOpposingOnAtMs: now + 95_000,
            });
        } finally {
            h.transport.destroy();
            vi.useRealTimers();
        }
    });

    it('can date a native power callback when the device clock precedes receipt', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const now = Date.parse(READ_AT);
        vi.setSystemTime(now);
        const h = await buildHarness();
        try {
            mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', false, READ_AT) });
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });
            vi.setSystemTime(now + 101_000);
            await emitCapability('dev1', 'measure_power', 800);
            const freshAt = now + 100_000;
            const dev = onoffDevice('dev1', false, READ_AT);
            mockApiGet.mockResolvedValue({ dev1: { ...dev, capabilitiesObj: { ...dev.capabilitiesObj,
                measure_power: { id: 'measure_power', value: 800, lastUpdated: new Date(freshAt).toISOString() },
            } } });
            vi.setSystemTime(now + 105_000);
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });
            const watts = { value: 800, atMs: freshAt, receivedAtMs: now + 105_000, sourceDated: true };
            expect(h.projection.getRelayShedObservation('dev1')).toMatchObject({ watts, datedWatts: watts });
            vi.setSystemTime(now + 110_000);
            await emitCapability('dev1', 'measure_power', 0);
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });
            expect(h.projection.getRelayShedObservation('dev1')).toMatchObject({
                watts: { value: 0, sourceDated: false }, datedWatts: watts,
            });
        } finally {
            h.transport.destroy();
            vi.useRealTimers();
        }
    });

    it('advances the measured-power observation stamp on a REPEATED identical reading', async () => {
        // `applyFreshnessOnlyCapabilityUpdate` stamps `measuredPowerObservedAtMs`
        // BEFORE its change check, deliberately: a repeated identical reading is
        // still a fresh observation. The realtime handler used to return on
        // `!changed` before dispatching, so the projection kept the stamp from the
        // last time the VALUE moved. Since stage 6 the plan input reads that stamp
        // off the projection, and `resolveConfirmedNotDrawing` answers from a
        // 60-second window — so a charger sitting at a steady 0 W would have read
        // "still drawing" for four minutes in five and never released its boost.
        // Date only: the transport's awaits must still resolve.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.UTC(2026, 2, 20, 6, 0, 0));
        try {
            const h = await buildHarness();
            mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', true, '2026-03-20T06:00:00.000Z') });
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });

            await emitCapability('dev1', 'measure_power', 0);
            const afterFirst = h.projection.getObservedRecord('dev1')?.measuredPowerObservedAtMs;
            expect(afterFirst).toBe(Date.UTC(2026, 2, 20, 6, 0, 0));

            vi.setSystemTime(Date.UTC(2026, 2, 20, 6, 1, 30));
            // Same value again: `changed` is false, and the stamp must still travel.
            await emitCapability('dev1', 'measure_power', 0);
            expect(h.projection.getObservedRecord('dev1')?.measuredPowerObservedAtMs)
                .toBe(Date.UTC(2026, 2, 20, 6, 1, 30));
            assertShadowEquality(h);
            h.transport.destroy();
        } finally {
            vi.useRealTimers();
        }
    });

    it('holds direct draw until contrary evidence and starts a new covered interval on recovery', () => {
        const projection = new ObservedDeviceStateProjection();
        const initial = { id: 'heater', name: 'Heater', targets: [], available: true, measuredPowerKw: 1,
            measuredPowerIsDirectMeasurement: true, measuredPowerObservedAtMs: 500 };
        const report = (atMs: number, overrides: Partial<TransportDeviceSnapshot> = {}) => {
            const observed = { ...initial, ...overrides };
            projection.applyDelta({ source: 'device_update', deviceId: 'heater', observedAtMs: atMs, observed });
        };
        const coverage = () => projection.getDeviceDrawCoveredSince('heater');
        report(1000);
        report(130_000);
        expect(coverage()).toBe(1000);
        report(140_000, { available: false });
        expect(coverage()).toBeUndefined();
        report(150_000);
        expect(coverage()).toBe(150_000);
        report(180_000, { binaryControl: { on: false }, binaryControlObservation:
            buildBinaryObservation('onoff', false, { observedAtMs: 180_000, source: 'device_update' }) });
        expect(coverage()).toBeUndefined();
        report(190_000, { measuredPowerKw: 0, measuredPowerObservedAtMs: 190_000 });
        expect(coverage()).toBe(190_000);
        report(200_000, { evChargingState: 'plugged_out', evChargingStateObservedAtMs: 199_000 });
        expect(coverage()).toBeUndefined();
    });

    it('keeps pre-switch-off power distinct from a fresh positive reading', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.parse(READ_AT));
        const h = await buildHarness();
        try {
            mockApiGet.mockResolvedValue({ dev1: device('dev1', {
                capabilitiesObj: {
                    measure_power: { value: 2817, id: 'measure_power', lastUpdated: '2026-03-20T05:59:00.000Z' },
                    onoff: { value: false, id: 'onoff', lastUpdated: READ_AT },
                },
            }) });
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });
            expect(h.projection.getPowerBeforeSwitchOffKw('dev1')).toBe(2.817);

            // A read taken at switch-off or later is current, even if it still
            // reports the same consumption as the earlier reading.
            await emitCapability('dev1', 'measure_power', 2817);
            expect(h.projection.getPowerBeforeSwitchOffKw('dev1')).toBeUndefined();

            vi.setSystemTime(Date.parse(READ_AT) + 60_000);
            await emitCapability('dev1', 'onoff', false);
            // An unrelated accepted observation carries the re-dated off
            // value. It must not turn the newer draw into pre-off draw.
            emitDeviceUpdate(device('dev1', {
                capabilitiesObj: {
                    measure_power: { value: 2818, id: 'measure_power', lastUpdated: '2026-03-20T06:00:30.000Z' },
                    onoff: { value: false, id: 'onoff', lastUpdated: READ_AT },
                },
            }));
            expect(h.projection.getPowerBeforeSwitchOffKw('dev1')).toBeUndefined();

            vi.setSystemTime(Date.parse(READ_AT) + 120_000);
            await emitCapability('dev1', 'onoff', true);
            vi.setSystemTime(Date.parse(READ_AT) + 121_000);
            await emitCapability('dev1', 'onoff', false);
            expect(h.projection.getPowerBeforeSwitchOffKw('dev1')).toBe(2.818);

            await emitCapability('dev1', 'onoff', null);
            expect(h.projection.getPowerBeforeSwitchOffKw('dev1')).toBeUndefined();
        } finally {
            h.transport.destroy();
            vi.useRealTimers();
        }
    });

    it('drops the binary observation from the projection when the driver sends an invalid control payload', async () => {
        // A driver reporting `onoff: null` (or a string) makes the transport discard
        // the binary observation it held. The projection must lose it too: the
        // external-off hold reads its capability id off the projection, and a kept
        // observation would still name one.
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', true, '2026-03-20T06:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        await emitCapability('dev1', 'onoff', true);
        expect(h.projection.getObservedRecord('dev1')?.binaryControlObservation).toBeDefined();

        await emitCapability('dev1', 'onoff', null);

        expect(h.transport.getSnapshotByDeviceId('dev1')?.binaryControlObservation).toBeUndefined();
        expect(h.projection.getObservedRecord('dev1')?.binaryControlObservation).toBeUndefined();
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('does NOT dispatch a REJECTED freshness reading', async () => {
        // A junk `measure_power` (NaN / infinite / negative) is validated out at the
        // boundary: nothing is written. Dispatching it anyway would bump the
        // projection's accepted-write revision for an observation that never
        // happened, and `hasExecutionWorkOutstanding` reads that revision to decide
        // whether the world it planned against still holds — so a spurious bump can
        // suppress a reconciliation. "A transient external failure is a no-op, not
        // an event."
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', true, '2026-03-20T06:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        const revisionBefore = h.projection.getRevision();

        await emitCapability('dev1', 'measure_power', Number.NaN);
        await emitCapability('dev1', 'measure_power', -5);

        expect(h.projection.getRevision()).toBe(revisionBefore);
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('reflects an availability flip carried by a device.update with no other change', async () => {
        // Availability is not a capability, so it has no per-capability event: it
        // arrives only on the re-parsed device.update that replaces the entry, and
        // that path emitted an observation event only for a control-state change
        // or a temperature / state-of-charge facet. The executor reads `available`
        // from the projection (stage 5), so an un-dispatched flip would have it
        // writing to an unreachable device, or skipping one that came back, until
        // the next full refresh.
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(h.projection.getObservedState('dev1')?.available).toBe(true);

        // Same onoff value and stamp: nothing but availability moves.
        emitDeviceUpdate({
            ...onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z'),
            available: false,
        });
        expect(h.transport.getSnapshotByDeviceId('dev1')?.available).toBe(false);
        expect(h.projection.getObservedState('dev1')?.available).toBe(false);

        emitDeviceUpdate({
            ...onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z'),
            available: true,
        });
        expect(h.projection.getObservedState('dev1')?.available).toBe(true);
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('realtime delta survives between two refreshes', async () => {
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(false);

        await emitCapability('dev1', 'onoff', true);
        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(true);
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('refresh-then-realtime interleave: an older refresh read never rolls back a fresher realtime on-state', async () => {
        const h = await buildHarness();
        // Seed currentOn=false.
        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(false);

        // Realtime turns it on.
        await emitCapability('dev1', 'onoff', true);
        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(true);

        // A refresh whose SDK read is OLDER than the realtime event. Transport's
        // fresher-wins keeps currentOn=true, so Event A carries true and the
        // projection stays true (no rollback).
        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', false, '2026-03-20T05:30:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        expect(h.transport.getSnapshotByDeviceId('dev1')?.binaryControl?.on).toBe(true);
        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(true);
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('accepted shed write does not fabricate an observed binary state', async () => {
        const h = await buildHarness();
        homeyApi.setRestClient({
            get: (path) => mockHomeyInstance.api.get(path),
            post: (path, body) => mockHomeyInstance.api.post(path, body),
            put: (path, body) => mockHomeyInstance.api.put(path, body),
        });
        try {
            mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', true, '2026-03-20T06:00:00.000Z') });
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });
            expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(true);

            // Force every Date.now() to strictly increase, so a stamp written
            // before the dispatch can never equal one written after it by
            // coincidence: the dispatch must follow the last write to the
            // snapshot, or the shadow-equality assertion below catches the
            // divergence deterministically.
            let nowTick = Date.parse('2026-03-20T06:10:00.000Z');
            vi.spyOn(Date, 'now').mockImplementation(() => { nowTick += 1; return nowTick; });

            // PELS sheds the device. The transport keeps the turn-off optimistic
            // (mutates binaryControl in place without a realtime event), so the
            // projection must receive the dispatched delta to stay faithful.
            await h.transport.setCapability('dev1', 'onoff', false);

            expect(h.transport.getSnapshotByDeviceId('dev1')?.binaryControl?.on).toBe(true);
            expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(true);
            assertShadowEquality(h);
        } finally {
            h.transport.destroy();
        }
    });

    it('abandon-grace: a transient empty read defers commit, fires no refresh event, and retains prior values', async () => {
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', true, '2026-03-20T06:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(true);

        // Empty raw read within the grace window → commit deferred → no Event A.
        mockApiGet.mockResolvedValue({});
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        expect(h.transport.getSnapshot()).toHaveLength(1);
        expect(h.projection.getObservedState('dev1')?.binaryControl?.on).toBe(true);
        h.transport.destroy();
    });

    it('vanished-device prune: a device absent from a later refresh stops being served', async () => {
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({
            dev1: onoffDevice('dev1', true, '2026-03-20T06:00:00.000Z'),
            dev2: onoffDevice('dev2', true, '2026-03-20T06:00:00.000Z'),
        });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(h.projection.getObservedState('dev2')).toBeDefined();

        mockApiGet.mockResolvedValue({ dev1: onoffDevice('dev1', true, '2026-03-20T07:00:00.000Z') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        expect(h.projection.getObservedState('dev1')).toBeDefined();
        expect(h.projection.getObservedState('dev2')).toBeUndefined();
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('shares transport state by reference: an earlier read keeps its value, a later read sees the change', async () => {
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({
            dev1: device('dev1', {
                class: 'thermostat',
                capabilities: ['measure_temperature', 'target_temperature', 'onoff'],
                capabilitiesObj: {
                    onoff: { value: true, id: 'onoff', lastUpdated: READ_AT },
                    measure_temperature: { value: 20, id: 'measure_temperature', units: '°C', lastUpdated: READ_AT },
                    target_temperature: { value: 21, id: 'target_temperature', units: '°C', lastUpdated: READ_AT },
                },
            }),
        });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });

        const earlier = h.projection.getObservedState('dev1')!;
        const published = h.transport.getSnapshotByDeviceId('dev1')!;
        // No copy: the record holds transport's own nested objects.
        expect(earlier.targets).toBe(published.targets);
        // Published nested state is frozen, so transport cannot write into it.
        expect(() => { published.targets[0]!.value = 99; }).toThrow(TypeError);

        await emitCapability('dev1', 'target_temperature', 23);
        await emitCapability('dev1', 'onoff', false);

        const targetOf = (state: ObservedDeviceState) => state.targets.find((t) => t.id === 'target_temperature')?.value;
        expect(targetOf(earlier)).toBe(21);
        expect(earlier.binaryControl?.on).toBe(true);
        const later = h.projection.getObservedState('dev1')!;
        expect(targetOf(later)).toBe(23);
        expect(later.binaryControl?.on).toBe(false);
        expect(later.targets).toBe(h.transport.getSnapshotByDeviceId('dev1')!.targets);
        assertShadowEquality(h);
        h.transport.destroy();
    });

    it('an earlier read keeps its value when transport replaces the whole snapshot entry', async () => {
        const h = await buildHarness();
        mockApiGet.mockResolvedValue({ dev1: temperatureDevice('dev1') });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        const targetOf = (state: ObservedDeviceState) => state.targets.find((t) => t.id === 'target_temperature')?.value;

        const seeded = h.projection.getObservedState('dev1')!;
        expect(targetOf(seeded)).toBe(21);
        expect(Object.isFrozen(h.transport.getSnapshotByDeviceId('dev1')!.targets)).toBe(true);

        // A whole-device update parses a new entry for the device.
        const updatedAt = '2026-03-20T06:05:00.000Z';
        emitDeviceUpdate(device('dev1', {
            capabilities: ['measure_power', 'onoff', 'measure_temperature', 'target_temperature'],
            capabilitiesObj: {
                measure_power: { value: 1000, id: 'measure_power', lastUpdated: updatedAt },
                onoff: { value: false, id: 'onoff', lastUpdated: updatedAt },
                measure_temperature: { value: 19, id: 'measure_temperature', units: '°C', lastUpdated: updatedAt },
                target_temperature: { value: 18, id: 'target_temperature', units: '°C', lastUpdated: updatedAt },
            },
        }));
        const afterUpdate = h.projection.getObservedState('dev1')!;
        expect(targetOf(seeded)).toBe(21);
        expect(seeded.binaryControl?.on).toBe(true);
        expect(targetOf(afterUpdate)).toBe(18);
        expect(afterUpdate.binaryControl?.on).toBe(false);
        assertShadowEquality(h);

        // A full refresh parses another.
        const refreshedAt = '2026-03-20T07:00:00.000Z';
        mockApiGet.mockResolvedValue({ dev1: device('dev1', {
            capabilities: ['measure_power', 'onoff', 'measure_temperature', 'target_temperature'],
            capabilitiesObj: {
                measure_power: { value: 1000, id: 'measure_power', lastUpdated: refreshedAt },
                onoff: { value: true, id: 'onoff', lastUpdated: refreshedAt },
                measure_temperature: { value: 19, id: 'measure_temperature', units: '°C', lastUpdated: refreshedAt },
                target_temperature: { value: 22, id: 'target_temperature', units: '°C', lastUpdated: refreshedAt },
            },
        }) });
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        const afterRefresh = h.projection.getObservedState('dev1')!;
        expect(targetOf(seeded)).toBe(21);
        expect(targetOf(afterUpdate)).toBe(18);
        expect(afterUpdate.binaryControl?.on).toBe(false);
        expect(targetOf(afterRefresh)).toBe(22);
        expect(afterRefresh.binaryControl?.on).toBe(true);
        assertShadowEquality(h);
        h.transport.destroy();
    });
});

// Unit-level guard tests for the sequenced idempotent apply. These exercise the
// projection's ordering contract directly (the guard is pure logic), feeding it
// hand-shaped events — no transport needed for ordering/dedup semantics.
describe('ObservedDeviceStateProjection apply guard', () => {
    const baseObserved = (id: string, currentOn: boolean) => ({
        available: true,
        id,
        name: id,
        targets: [],
        binaryControl: { on: currentOn },
    });

    const delta = (seq: number, currentOn: boolean, observedAtMs?: number): ObservedStateChangedEvent => ({
        source: 'realtime_capability',
        deviceId: 'dev1',
        observationSeq: seq,
        observedAtMs,
        observed: baseObserved('dev1', currentOn),
    });

    it('drops a defensive delta with no decided value attached', () => {
        const p = new ObservedDeviceStateProjection();
        p.applyDelta({ source: 'device_update', deviceId: 'dev1' });
        expect(p.getObservedState('dev1')).toBeUndefined();
    });

    it('freezes the stored value so a reader cannot mutate the projection by reference', () => {
        const p = new ObservedDeviceStateProjection();
        p.applyDelta(delta(1, true));
        const stored = p.getObservedState('dev1')!;
        expect(Object.isFrozen(stored)).toBe(true);
        expect(Object.isFrozen(stored.targets)).toBe(true);
        expect(Object.isFrozen(stored.binaryControl)).toBe(true);
        expect(() => { (stored as { name: string }).name = 'mutated'; }).toThrow();
        // Nested observation bag must be frozen too — getters return the stored
        // object by reference, so a shallow freeze would leave this mutable.
        expect(() => { stored.binaryControl!.on = false; }).toThrow();
        expect(p.getObservedState('dev1')?.binaryControl?.on).toBe(true);
    });

    // `stateOfCharge` holds three nested objects of its own, so the freeze has to
    // name them: `report.percent` and `source.carId` were flat scalars covered by
    // the outer freeze until the raw report and the provenance grew their own
    // objects, and a shallow freeze silently left both assignable through a getter.
    it('freezes the nested state-of-charge objects, not just the bag', () => {
        const p = new ObservedDeviceStateProjection();
        // Widened via a typed local rather than inline: `observed` is declared as
        // `ObservedDeviceState`, which omits `stateOfCharge`, so a fresh literal
        // trips the excess-property check the producers dodge with the probe.
        const observed: ObservedDeviceState & StateOfChargeObservedProbe = {
            ...baseObserved('dev1', true),
            stateOfCharge: stateOfChargeFixture({
                percent: 63, observedAtMs: 1_500, carId: 'car-1',
            }),
        };
        p.applyDelta({
            source: 'realtime_capability', deviceId: 'dev1', observationSeq: 1, observed,
        });
        const stored = p.getObservedRecord('dev1');
        if (!stored || !hasObservedStateOfCharge(stored)) throw new Error('expected a state-of-charge bag');
        const soc = stored.stateOfCharge;
        expect(Object.isFrozen(soc)).toBe(true);
        expect(Object.isFrozen(soc.level)).toBe(true);
        expect(Object.isFrozen(soc.report)).toBe(true);
        expect(Object.isFrozen(soc.source)).toBe(true);
        expect(() => { soc.report.percent = 1; }).toThrow();
        expect(() => { (soc.source as { kind: string }).kind = 'charger'; }).toThrow();
        expect(soc.report.percent).toBe(63);
    });

    it('replay-out-of-order: 1,3,2 settles on seq 3 and a later seq-2 replay is dropped', () => {
        const p = new ObservedDeviceStateProjection();
        p.applyDelta(delta(1, false));
        p.applyDelta(delta(3, true));
        p.applyDelta(delta(2, false)); // out of order → dropped
        expect(p.getObservedState('dev1')?.binaryControl?.on).toBe(true);

        p.applyDelta(delta(2, false)); // duplicate replay of an earlier seq → still dropped
        expect(p.getObservedState('dev1')?.binaryControl?.on).toBe(true);
    });

    it('dedup: applying the identical seq twice is a no-op', () => {
        const p = new ObservedDeviceStateProjection();
        p.applyDelta(delta(5, true));
        const first = p.getObservedState('dev1');
        p.applyDelta(delta(5, false)); // same seq → dropped, value unchanged
        expect(p.getObservedState('dev1')).toBe(first);
        expect(p.getObservedState('dev1')?.binaryControl?.on).toBe(true);
    });

    it('observedAtMs fallback applies only when a seq is absent on either side', () => {
        const p = new ObservedDeviceStateProjection();
        // First with no seq, older timestamp.
        p.applyDelta({ source: 'device_update', deviceId: 'dev1', observedAtMs: 200, observed: baseObserved('dev1', true) });
        // Newer timestamp, still no seq → accepted.
        p.applyDelta({ source: 'device_update', deviceId: 'dev1', observedAtMs: 300, observed: baseObserved('dev1', false) });
        expect(p.getObservedState('dev1')?.binaryControl?.on).toBe(false);
        // Older timestamp, no seq → dropped.
        p.applyDelta({ source: 'device_update', deviceId: 'dev1', observedAtMs: 100, observed: baseObserved('dev1', true) });
        expect(p.getObservedState('dev1')?.binaryControl?.on).toBe(false);
    });

    const refreshEvent = (ids: string[]): ObservedStateRefreshEvent => ({
        entries: ids.map((id, index) => ({
            observationSeq: index + 1,
            observedAtMs: 1000 + index,
            observed: baseObserved(id, true),
        })),
    });

    // The committed snapshot is always complete truth (a targeted refresh is
    // overlaid with the per-device grace before commit), so the projection prunes
    // to the batch unconditionally. Retain-vs-drop for a transient targeted miss
    // is exercised through the real refresh path below.
    it('a refresh prunes devices absent from the batch', () => {
        const p = new ObservedDeviceStateProjection();
        p.applyRefresh(refreshEvent(['dev1', 'dev2']));
        expect(p.getObservedState('dev1')).toBeDefined();
        expect(p.getObservedState('dev2')).toBeDefined();
        p.applyRefresh(refreshEvent(['dev1']));
        expect(p.getObservedState('dev2')).toBeUndefined();
        expect(p.getObservedState('dev1')).toBeDefined();
    });
});

// Targeted (by-id) refresh merge-overlay + per-device miss grace, driven through
// the real DeviceTransport over the SDK seam (the by-id GET path), observed via
// `getSnapshot()` and the projection. A targeted refresh is UPDATE-ONLY: a
// device whose single by-id read fails is RETAINED (within grace), kept in the
// snapshot, and retried; only after the grace is it dropped + pruned.
describe('targeted refresh merge-overlay and per-device miss grace', () => {
    const TARGETED_PATH = (id: string) => `manager/devices/device/${id}`;

    afterEach(() => {
        vi.restoreAllMocks();
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mockGetLiveReport.mockResolvedValue({ items: [] });
        vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(mockApiPut);
        vi.spyOn(homeyApi, 'getEnergyLiveReport').mockImplementation(() => mockGetLiveReport());
    });

    // Serve the full-fetch path from `full`, and each by-id path from `present`
    // (a device id absent from `present` rejects, simulating a 404).
    type DeviceMap = Record<string, Record<string, unknown>>;
    const serveDevices = (full: DeviceMap, present: DeviceMap) => {
        vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string): Promise<Record<string, unknown>> => {
            if (path === 'manager/devices/device') return full;
            for (const [id, dev] of Object.entries(present)) {
                if (path === TARGETED_PATH(id)) return dev;
            }
            throw new Error(`404 ${path}`);
        });
    };

    const ids = (h: Harness) => h.transport.getSnapshot().map((d) => d.id).sort();

    it('retains a missed device (present updated, absent retained) and prunes nothing within grace', async () => {
        const h = await buildHarness();
        const full = {
            dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z'),
            dev2: onoffDevice('dev2', false, '2026-03-20T06:00:00.000Z'),
        };
        serveDevices(full, full);
        await h.transport.refreshSnapshot({ meterDeviceIds: [] }); // full refresh primes both devices
        expect(ids(h)).toEqual(['dev1', 'dev2']);

        // Targeted refresh: dev1 reads (updated to on:true), dev2's by-id read 404s.
        serveDevices(full, { dev1: onoffDevice('dev1', true, '2026-03-20T07:00:00.000Z') });
        await h.transport.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });

        // Both retained: dev1 updated, dev2 retained with its prior entry.
        expect(ids(h)).toEqual(['dev1', 'dev2']);
        expect(h.transport.getSnapshotByDeviceId('dev1')?.binaryControl?.on).toBe(true);
        expect(h.projection.getObservedState('dev2')).toBeDefined();
        h.transport.destroy();
    });

    it('drops + prunes a device only after GRACE misses AND the wall-clock floor, and resets on a successful read', async () => {
        // The per-device grace gates on BOTH a read count and a wall-clock floor,
        // so the drop path must advance the faked clock past the floor.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.UTC(2026, 2, 20, 6, 0, 0));
        try {
            const h = await buildHarness();
            const full = {
                dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z'),
                dev2: onoffDevice('dev2', false, '2026-03-20T06:00:00.000Z'),
            };
            serveDevices(full, full);
            await h.transport.refreshSnapshot({ meterDeviceIds: [] });

            // dev2's by-id read fails; dev1 keeps reading.
            serveDevices(full, { dev1: onoffDevice('dev1', false, '2026-03-20T07:00:00.000Z') });

            // Several rapid misses (count met) but still inside the wall-clock floor:
            // retained.
            for (let i = 0; i < TARGETED_DEVICE_MISS_GRACE_READS + 1; i += 1) {
                vi.advanceTimersByTime(1_000); // 1s apart
                await h.transport.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });
            }
            expect(ids(h)).toEqual(['dev1', 'dev2']);

            // Reset-on-success: dev2 reads again → counter + first-miss cleared.
            serveDevices(full, full);
            await h.transport.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });
            expect(ids(h)).toEqual(['dev1', 'dev2']);

            // Now miss it again, spread past the wall-clock floor → dropped + pruned.
            serveDevices(full, { dev1: onoffDevice('dev1', false, '2026-03-20T08:00:00.000Z') });
            for (let i = 0; i < TARGETED_DEVICE_MISS_GRACE_READS; i += 1) {
                await h.transport.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });
                vi.advanceTimersByTime(TARGETED_DEVICE_MISS_GRACE_MS);
            }
            expect(ids(h)).toEqual(['dev1']);
            expect(h.projection.getObservedState('dev2')).toBeUndefined();
            h.transport.destroy();
        } finally {
            vi.useRealTimers();
        }
    });

    it('a full refresh stays authoritative — a genuinely-absent device drops immediately', async () => {
        const h = await buildHarness();
        serveDevices({
            dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z'),
            dev2: onoffDevice('dev2', false, '2026-03-20T06:00:00.000Z'),
        }, {});
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(ids(h)).toEqual(['dev1', 'dev2']);

        // Full refresh now returns only dev1 → dev2 is genuinely gone, dropped now.
        serveDevices({ dev1: onoffDevice('dev1', false, '2026-03-20T07:00:00.000Z') }, {});
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(ids(h)).toEqual(['dev1']);
        expect(h.projection.getObservedState('dev2')).toBeUndefined();
        h.transport.destroy();
    });

    it('a fetched-but-parsed-out device drops IMMEDIATELY (no 5-min grace)', async () => {
        const h = await buildHarness();
        const full = {
            dev1: onoffDevice('dev1', false, '2026-03-20T06:00:00.000Z'),
            dev2: onoffDevice('dev2', false, '2026-03-20T06:00:00.000Z'),
        };
        serveDevices(full, full);
        await h.transport.refreshSnapshot({ meterDeviceIds: [] });
        expect(ids(h)).toEqual(['dev1', 'dev2']);

        // Targeted refresh: dev1 reads fine; dev2's by-id read SUCCEEDS but returns
        // a payload with no usable capabilities — parsing drops it. It is NOT a
        // network miss, so it must drop immediately, not be retained for grace.
        const parsedOutDev2 = { ...HOMEY_DEVICE_FIELDS, id: 'dev2', name: 'dev2', class: 'sensor', capabilities: [], capabilitiesObj: {} };
        serveDevices(full, {
            dev1: onoffDevice('dev1', false, '2026-03-20T07:00:00.000Z'),
            dev2: parsedOutDev2,
        });
        await h.transport.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });

        expect(ids(h)).toEqual(['dev1']);
        expect(h.transport.getSnapshotByDeviceId('dev2')).toBeUndefined();
        expect(h.projection.getObservedState('dev2')).toBeUndefined();
        h.transport.destroy();
    });

});
