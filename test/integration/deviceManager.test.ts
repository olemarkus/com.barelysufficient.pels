import { resolveEvTargetPowerConfirmedProfile } from '../../lib/device/targetPowerReachability';
import type { Mock } from 'vitest';
import {
  createTestDeviceTransport,
  createTestObservedStateDispatcher,
  onObservedControlState,
  onObservedState,
  onObservedStateRefresh,
  seedTransportDevices,
} from '../helpers/deviceTransportHarness';
import { connectLiveFeed, emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { DeviceTransport } from '../../lib/device/deviceTransport';
import { RouteViewReadFailedError } from '../../lib/device/transport/snapshotRouteRefresh';
import { hasObservedTemperature } from '../../packages/shared-domain/src/temperatureObservedState';
import {
    createObservationState,
    mergeFresherCapabilityObservations,
} from '../../lib/device/transport/managerObservation';
import type { ObservedStateRefreshEvent } from '../../lib/ports/observedStateEvents';
import type { MeasuredPowerObservedProbe, StateOfChargeObservedProbe, TargetDeviceSnapshot, TemperatureObservedProbe, ThermostatModeObservedProbe } from '../../packages/contracts/src/types';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { getPerfSnapshot } from '../../lib/utils/perfCounters';
import {
    mockHomeyInstance,
} from '../mocks/homey';
import Homey from 'homey';
import * as homeyApi from '../../lib/device/transport/managerHomeyApi';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import { transportSnapshotFixtures } from '../utils/deviceSnapshotFixture';
import { capabilityReadings, celsius, homeyDevice, setable, HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { ownWriteTransactionId, pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { runWithContext } from '../../lib/logging/alsContext';
import { HomeyRequestTimeoutError } from '../../lib/utils/errorUtils';

const mockApiGet = vi.fn();
const mockApiPut = vi.fn().mockResolvedValue(undefined);
const mockGetLiveReport = vi.fn();

const findSnapshotDevice = <T extends { id: string }>(
    snapshot: T[],
    deviceId: string,
): T | undefined => {
    for (const device of snapshot) {
        if (device.id === deviceId) return device;
    }
    return undefined;
};

// Homey dates every capability value it reports (`lastUpdated`), and PELS
// withholds a model value without one, retaining valid siblings. A fixture with no
// time of its own reads as observed when the payload is built. A read only
// supersedes an earlier one when its stamp is newer, so a test whose reads
// follow each other within the same millisecond orders them by offset:
// a baseline read a minute back, a later push a second ahead.
const stampedNow = (offsetMs = 0): string => new Date(Date.now() + offsetMs).toISOString();
// A stamp `offsetMs` before the evidence a push produced: older than the push
// however long the test takes to get there.
const stampedBefore = (evidence: { observedAtMs: number } | undefined, offsetMs: number): string => {
    if (!evidence) throw new Error('expected binary settle evidence');
    return new Date(evidence.observedAtMs - offsetMs).toISOString();
};
const BASELINE_OFFSET_MS = -60_000;

const buildRealtimeDevices = () => ({
    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
        measure_power: 1000,
        onoff: true,
    }, stampedNow(BASELINE_OFFSET_MS)),
});

// Shared fixtures for the transient-empty-read abandon-grace tests. Kept at
// module scope so the assertions stay flat (no extra describe/callback nesting).
const GRACE_POPULATED_PAYLOAD = {
    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
        measure_power: 1000,
        onoff: true,
    }, stampedNow()),
};

const snapshotDeviceId = (device: { id: string }): string => device.id;

async function populateSnapshotForGrace(transport: DeviceTransport): Promise<void> {
    await transport.init();
    mockApiGet.mockResolvedValue(GRACE_POPULATED_PAYLOAD);
    await transport.refreshSnapshot({ meterDeviceIds: [] });
    expect(transport.getSnapshot()).toHaveLength(1);
}

describe('DeviceTransport', () => {
    let deviceManager: DeviceTransport;
    let homeyMock: Homey.App;
    let loggerMock: Logger & {
        log: Mock;
        debug: Mock;
        error: Mock;
        structuredLog: Logger['structuredLog'] & { info: Mock; error: Mock; debug: Mock; warn: Mock };
    };
    let logCapture: LoggerCapture;

    afterEach(() => {
        vi.restoreAllMocks();
        logCapture.restore();
    });

    beforeEach(() => {
        vi.clearAllMocks();
        // Every transport here starts its live feed against the test socket, so
        // realtime frames reach it the way Homey's do.
        connectLiveFeed();
        logCapture = captureLogger();
        mockGetLiveReport.mockResolvedValue({ items: [] });
        homeyMock = mockHomeyInstance as unknown as Homey.App;

        // Wire mock API functions via spyOn so restoreAllMocks cleans up.
        const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
        mockApiGet.mockImplementation(async (path: string) => originalGet(path));
        vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(mockApiGet);
        vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(mockApiPut);
        vi.spyOn(homeyApi, 'getEnergyLiveReport').mockImplementation(() => mockGetLiveReport());

        loggerMock = {
            log: vi.fn(),
            debug: vi.fn(),
            error: vi.fn(),
            structuredLog: {
                info: vi.fn(),
                error: vi.fn(),
                debug: vi.fn(),
                warn: vi.fn(),
            } as unknown as Logger['structuredLog'] & { info: Mock; error: Mock; debug: Mock; warn: Mock },
        };
        deviceManager = createTestDeviceTransport(
            homeyMock,
            loggerMock,
            undefined,
            undefined,
        );
    });

    it.each([false, true])('attributes a metering-only socket through realtime and refresh (Homey Energy estimate: %s)', async (
        hasHomeyEnergy,
    ) => {
        deviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
            settings: { isManaged: (id) => id === 'appliance', isControllable: (id) => id === 'appliance' },
        }, undefined, {
            externalPower: {
                settings: {
                    devicePowerSources: { appliance: 'socket' },
                    managedDevices: { appliance: true },
                    isMeteringSocketReserved: () => false,
                    isMainFusePhaseMeter: () => false,
                },
                resolveHome: () => 'main',
            },
        });
        const rawDevices = {
            appliance: homeyDevice({
                id: 'appliance', name: 'Appliance', class: 'other', ...(hasHomeyEnergy ? { energyObj: { W: 900 } } : {}),
            }, {
                onoff: setable(true),
                measure_power: 5,
                measure_temperature: 19,
                target_temperature: setable(21),
            }, stampedNow(BASELINE_OFFSET_MS)),
            socket: homeyDevice({ id: 'socket', name: 'Metering socket', class: 'socket' }, {
                onoff: setable(true),
                measure_power: 1800,
            }, stampedNow(BASELINE_OFFSET_MS)),
        };
        await deviceManager.init();
        mockApiGet.mockResolvedValue(rawDevices);
        await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
        const appliance = () => deviceManager.getSnapshotByDeviceId('appliance');
        expect(appliance()).toMatchObject({
            measuredPowerKw: 1.8,
            measuredPowerSource: 'measure_power',
            externalPowerSocket: { kind: 'eligible', id: 'socket', name: 'Metering socket' },
        });
        const powerSetup = () => deviceManager.deviceConfigurationStore.get('appliance')?.powerSetupRequirement;
        expect(powerSetup()).toBeNull();
        expect(deviceManager.getSnapshot().map(({ id }) => id)).toEqual(['appliance']);

        const originalPowerTimestamp = appliance()?.measuredPowerObservedAtMs;
        await emitCapability('socket', 'measure_power', -100);
        expect(appliance()).toMatchObject({ measuredPowerKw: 1.8, measuredPowerObservedAtMs: originalPowerTimestamp });

        emitDeviceUpdate({ ...rawDevices.appliance, capabilitiesObj: {
            ...rawDevices.appliance.capabilitiesObj, measure_power: { value: null },
        } });
        expect(appliance()).toMatchObject({ measuredPowerKw: 1.8, measuredPowerObservedAtMs: originalPowerTimestamp });

        await emitCapability('socket', 'onoff', false);
        expect(appliance()).toMatchObject({ measuredPowerKw: 1.8, measuredPowerObservedAtMs: originalPowerTimestamp });

        await emitCapability('socket', 'measure_power', 0);
        expect(appliance()).toMatchObject({ measuredPowerKw: 0 });
        const zeroPowerTimestamp = appliance()?.measuredPowerObservedAtMs;
        expect(powerSetup()).toBeNull();
        await emitCapability('appliance', 'measure_power', 300);
        expect(appliance()).toMatchObject({ measuredPowerKw: 0 });
        await emitCapability('socket', 'onoff', true);
        await emitCapability('socket', 'onoff', false);
        expect(appliance()).toMatchObject({ measuredPowerKw: 0, measuredPowerObservedAtMs: zeroPowerTimestamp });
        await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
        expect(appliance()).toMatchObject({ measuredPowerKw: 0, measuredPowerObservedAtMs: zeroPowerTimestamp });

        mockApiGet.mockResolvedValue({ ...rawDevices, socket: { ...rawDevices.socket, available: false } });
        const missingPowerSetup = hasHomeyEnergy ? null : { kind: 'metering_socket', socketName: 'Metering socket' };
        await deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
        expect(appliance()?.measuredPowerKw).toBeUndefined();
        expect(appliance()?.capabilities).not.toContain('measure_power');
        expect(powerSetup()).toEqual(missingPowerSetup);
        await deviceManager.setCapability('appliance', 'target_temperature', 16);
        expect(mockApiPut).toHaveBeenCalledWith(
            'manager/devices/device/appliance/capability/target_temperature',
            expect.objectContaining({ value: 16 }),
        );
        await expect(deviceManager.requestBinaryControl('socket', false, async () => {})).rejects.toThrow(
            'Device control is unavailable for the configured power source',
        );
    });

    it('learns running power from the newly assigned meter without carrying over the old meter peak', async () => {
        const devicePowerSources: Record<string, string | null> = { appliance: 'socket-a' };
        const lastKnownPowerKw = {};
        deviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
            settings: { isManaged: (id) => id === 'appliance', isControllable: (id) => id === 'appliance' },
        }, { lastKnownPowerKw }, {
            externalPower: {
                settings: {
                    devicePowerSources,
                    managedDevices: { appliance: true },
                    isMeteringSocketReserved: () => false,
                    isMainFusePhaseMeter: () => false,
                },
                resolveHome: () => 'main',
            },
        });
        const stamp = stampedNow(BASELINE_OFFSET_MS);
        const initialDevices = {
            appliance: homeyDevice(
                { id: 'appliance', name: 'Appliance', class: 'other' },
                { onoff: setable(true), measure_power: 400 },
                stamp,
            ),
            'socket-a': homeyDevice(
                { id: 'socket-a', name: 'Original meter', class: 'socket' },
                { onoff: setable(true), measure_power: 6598 },
                stamp,
            ),
        };
        const refresh = () => deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
        const appliance = () => deviceManager.getSnapshotByDeviceId('appliance');
        await deviceManager.init();
        mockApiGet.mockResolvedValue(initialDevices);
        await refresh();
        await emitCapability('socket-a', 'measure_power', 6599);
        await emitCapability('socket-a', 'measure_power', 6600);
        expect(appliance()).toMatchObject({ expectedPowerKw: 6.598, expectedPowerSource: 'measured-peak' });

        devicePowerSources.appliance = 'socket-b';
        await refresh();
        expect(appliance()?.measuredPowerKw).toBeUndefined();
        expect(appliance()?.expectedPowerSource).not.toBe('measured-peak');
        expect(lastKnownPowerKw).not.toHaveProperty('appliance');

        mockApiGet.mockResolvedValue({
            ...initialDevices,
            'socket-b': homeyDevice(
                { id: 'socket-b', name: 'Replacement meter', class: 'socket' },
                { onoff: setable(true), measure_power: 2874 },
                stamp,
            ),
        });
        await refresh();
        expect(appliance()).toMatchObject({ measuredPowerKw: 2.874, externalPowerSocket: { id: 'socket-b' } });
        expect(appliance()?.expectedPowerSource).not.toBe('measured-peak');
        await emitCapability('socket-b', 'measure_power', 2875);
        expect(appliance()?.expectedPowerSource).not.toBe('measured-peak');
        await emitCapability('socket-b', 'measure_power', 2876);
        expect(appliance()).toMatchObject({ expectedPowerKw: 2.874, expectedPowerSource: 'measured-peak' });
        expect(lastKnownPowerKw).toMatchObject({ appliance: { kw: 2.874, sourceDeviceId: 'socket-b' } });

        devicePowerSources.appliance = null;
        await refresh();
        expect(appliance()).toMatchObject({ measuredPowerKw: 0.4 });
        expect(appliance()?.expectedPowerSource).not.toBe('measured-peak');
    });

    it('learns the running power of a device only its live reports see running', async () => {
        const lastKnownPowerKw = {};
        deviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
            settings: { isManaged: (id) => id === 'charger', isControllable: (id) => id === 'charger' },
        }, { lastKnownPowerKw });
        mockApiGet.mockResolvedValue({
            charger: homeyDevice(
                { id: 'charger', name: 'Charger', class: 'socket' },
                { onoff: setable(false), measure_power: 0 },
                stampedNow(BASELINE_OFFSET_MS),
            ),
        });
        const refresh = () => deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
        const charger = () => deviceManager.getSnapshotByDeviceId('charger');
        await deviceManager.init();
        await refresh();
        // Each run is seen only between two full reads, which both find it off.
        const run = async () => {
            await emitCapability('charger', 'measure_power', 11000);
            await emitCapability('charger', 'measure_power', 0);
            await refresh();
        };
        await run();
        await run();
        expect(charger()?.expectedPowerSource).not.toBe('measured-peak');
        await run();
        expect(charger()).toMatchObject({ measuredPowerKw: 0, expectedPowerKw: 11, expectedPowerSource: 'measured-peak' });
        expect(lastKnownPowerKw).toMatchObject({ charger: { kw: 11, sourceDeviceId: 'charger' } });
    });

    it('does not count a full read older than a live report as a new reading', async () => {
        const lastKnownPowerKw = {};
        deviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
            settings: { isManaged: (id) => id === 'heater', isControllable: (id) => id === 'heater' },
        }, { lastKnownPowerKw });
        // One 20 kW spike, dated a minute ago; every full read returns it.
        mockApiGet.mockResolvedValue({
            heater: homeyDevice(
                { id: 'heater', name: 'Heater', class: 'heater' },
                { onoff: setable(true), measure_power: 20000 },
                stampedNow(BASELINE_OFFSET_MS),
            ),
        });
        const refresh = () => deviceManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });
        await deviceManager.init();
        await refresh();
        // Newer live reports of the real draw, each followed by a read that was sent before it.
        for (const watts of [2000, 2100, 2000, 2100]) {
            await emitCapability('heater', 'measure_power', watts);
            await refresh();
        }
        expect(deviceManager.getSnapshotByDeviceId('heater')?.expectedPowerKw).not.toBe(20);
        expect(lastKnownPowerKw).not.toMatchObject({ heater: { kw: 20 } });
    });

    describe('init', () => {
        it('marks SDK ready and logs initialization when checks pass', async () => {
            await deviceManager.init();
            expect(loggerMock.structuredLog.info).toHaveBeenCalledWith(expect.objectContaining({
                component: 'devices',
                event: 'device_api_initialized',
            }));
        });

        it('skips initialization if api is missing', async () => {
            const savedApi = (homeyMock as { api?: unknown }).api;
            (homeyMock as { api?: unknown }).api = undefined;
            try {
                deviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await deviceManager.init();
                expect(loggerMock.log).not.toHaveBeenCalledWith(expect.stringContaining('initialized'));
                expect(loggerMock.structuredLog.info).toHaveBeenCalledTimes(1);
                expect(loggerMock.structuredLog.info).toHaveBeenCalledWith(expect.objectContaining({
                    component: 'devices',
                    event: 'device_api_init_skipped',
                    reasonCode: 'sdk_api_missing',
                    realtimeListenerAttached: false,
                }));
            } finally {
                (homeyMock as { api?: unknown }).api = savedApi;
            }
        });
    });

    describe('device list parse', () => {
        it('materializes the representative thermostat snapshot shape unchanged', async () => {
            const parsingDeviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: {
                isControllable: (deviceId) => deviceId === 'thermo-1',
                isManaged: (deviceId) => deviceId === 'thermo-1',
                isBudgetExempt: (deviceId) => deviceId === 'thermo-1',
              },
            });

            const [parsed] = await seedTransportDevices(parsingDeviceManager, [homeyDevice(
                {
                    id: 'thermo-1',
                    name: 'Hall Thermostat',
                    class: 'thermostat',
                    zone: 'Hallway',
                    settings: { load: 900 },
                    available: false,
                },
                {
                    onoff: setable(false),
                    measure_temperature: { value: 19.5, units: '°C', lastUpdated: '2026-04-01T11:52:00.000Z' },
                    target_temperature: { value: 21, units: '°C', min: 5, max: 30, step: 0.5, lastUpdated: '2026-04-01T11:51:00.000Z' },
                    measure_power: { value: 730, lastUpdated: '2026-04-01T11:53:00.000Z' },
                },
                '2026-04-01T11:50:00.000Z',
            )]);

            expect(parsed).toEqual(expect.objectContaining({
                id: 'thermo-1',
                name: 'Hall Thermostat',
                zone: 'Hallway',
                deviceClass: 'thermostat',
                deviceType: 'temperature',
                controllable: true,
                managed: true,
                budgetExempt: true,
                binaryCapabilityId: 'onoff',
                binaryControl: { on: false },
                binaryControlObservation: {
                    valid: true,
                    capabilityId: 'onoff',
                    observedValue: false,
                    observedCapabilityIds: ['onoff'],
                    observedAtMs: new Date('2026-04-01T11:50:00.000Z').getTime(),
                    source: 'snapshot_refresh',
                },
                temperature: {
                    currentTemperature: 19.5,
                    target: {
                        id: 'target_temperature',
                        value: 21,
                        unit: '°C',
                        min: 5,
                        max: 30,
                        step: 0.5,
                    },
                },
                canSetControl: true,
                available: false,
                powerCapable: true,
                expectedPowerKw: 0.9,
                measuredPowerKw: 0.73,
                expectedPowerSource: 'load-setting',
                lastFreshDataMs: new Date('2026-04-01T11:53:00.000Z').getTime(),
                lastUpdated: new Date('2026-04-01T11:53:00.000Z').getTime(),
            }));
            expect(parsed.targets).toEqual([{
                id: 'target_temperature',
                value: 21,
                unit: '°C',
                min: 5,
                max: 30,
                step: 0.5,
            }]);
            expect(parsed.capabilities).toEqual([
                'onoff',
                'measure_temperature',
                'target_temperature',
                'measure_power',
            ]);
        });

        it.each([
            { mode: 'cooling', reported: 'cooling' },
            { mode: 'Cool', reported: 'cool' },
            { mode: '  heating ', reported: 'heating' },
            { mode: 'auto', reported: 'auto' },
        ])('reports a thermostat_mode of $mode as the raw observation $reported', async ({ mode, reported }) => {
            // The parse REPORTS the mode and does not interpret it: the
            // vocabulary that turns it into a direction is the observer's
            // (`resolveThermalDirection`). Normalized only — trimmed, lowercased.
            const [parsed] = await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'heatpump-1', name: 'Living Room Heat Pump', class: 'heatpump' },
                {
                    onoff: true,
                    measure_temperature: celsius(25),
                    target_temperature: celsius(22),
                    thermostat_mode: mode,
                },
                stampedNow(),
            )]);

            expect(parsed.thermostatMode).toBe(reported);
        });

        // Owner ruling 2026-10-16: a `null` model capability is withheld, not
        // the whole read. Shape of the Stiebel Eltron Heat Pumps app: no
        // `onoff`, and a `measure_power` it adds but leaves `null` without
        // its community registers.
        it('keeps a heat pump whose measure_power was never reported, on its temperature pair', async () => {
            const [parsed] = await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'heatpump-1', name: 'Stiebel Heat Pump', class: 'heatpump' },
                {
                    thermostat_mode: 'heat',
                    target_temperature: celsius(21),
                    measure_temperature: celsius(20.5),
                    meter_power: 1234.5,
                    measure_power: null,
                },
                stampedNow(),
            )]);

            expect(parsed).toMatchObject({ id: 'heatpump-1', thermostatMode: 'heat' });
            expect(hasObservedTemperature(parsed)).toBe(true);
            expect(loggerMock.structuredLog.info).toHaveBeenCalledWith(expect.objectContaining({
                event: 'device_capabilities_withheld',
                deviceId: 'heatpump-1',
                capabilityIds: ['measure_power'],
            }));
        });

        it.each(['device_fetch', 'device_update'] as const)(
            'discovers Toshiba control and cumulative-power support and preserves it through a warm %s',
            async (source) => {
                const cold = homeyDevice(
                    {
                        id: 'toshiba-ac', name: 'Toshiba heat pump', class: 'airconditioning',
                        ownerUri: 'homey:app:com.toshiba', driverId: 'ac', available: true,
                    },
                    {
                        onoff: setable(true), measure_temperature: celsius(20),
                        target_temperature: { ...celsius(22), setable: true, min: 5, max: 35 },
                        meter_power: { value: 1000, units: 'kWh' },
                        target_power_mode: { value: 'Power 100%', setable: true },
                    },
                    '2026-04-01T11:00:00.000Z',
                );
                await deviceManager.init();
                await seedTransportDevices(deviceManager, [cold]);
                expect(deviceManager.getSnapshot()[0]).toMatchObject({
                    id: 'toshiba-ac', deviceType: 'temperature', powerCapable: true,
                    binaryControl: { on: true }, temperature: { currentTemperature: 20, target: { value: 22 } },
                });

                const warm = {
                    ...cold,
                    capabilitiesObj: {
                        ...cold.capabilitiesObj,
                        ...capabilityReadings({
                            onoff: setable(false), measure_temperature: celsius(21),
                            target_temperature: { ...celsius(23), setable: true, min: 5, max: 35 },
                            meter_power: { value: 1000.1, units: 'kWh' },
                        }, '2026-04-01T11:10:00.000Z'),
                    },
                };
                if (source === 'device_fetch') {
                    mockApiGet.mockResolvedValue({ 'toshiba-ac': warm });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                } else {
                    emitDeviceUpdate(warm);
                }

                expect(deviceManager.getSnapshot()[0]).toMatchObject({
                    id: 'toshiba-ac', powerCapable: true, binaryControl: { on: false },
                    temperature: { currentTemperature: 21, target: { value: 23 } },
                    measuredPowerKw: expect.closeTo(0.6),
                });
                if (source === 'device_fetch') {
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(Date.parse('2026-04-01T11:10:00.000Z'));
                }
            },
        );

        it('reads a device with a null meter_power as metered by its measure_power', async () => {
            const [parsed] = await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'heater-1', name: 'Heater', class: 'heater' },
                { onoff: true, measure_power: 730, meter_power: null },
                stampedNow(),
            )]);

            expect((parsed as TransportDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBe(0.73);
        });

        // A malformed field cannot hide independently usable temperature or binary control.
        it.each([
            {
                label: 'a non-boolean onoff',
                entries: { onoff: { value: 'unexpected' as unknown as boolean, id: 'onoff', lastUpdated: stampedNow() } },
                violation: { reason: 'unexpected_value', capabilityId: 'onoff', valueKind: 'string' },
            },
            {
                label: 'an onoff stamped with an invalid Date',
                entries: { onoff: { value: false, id: 'onoff', lastUpdated: new Date('bad timestamp') } },
                violation: { reason: 'missing_stamp', capabilityId: 'onoff' },
            },
            {
                label: 'a malformed target beside a valid onoff',
                entries: {
                    target_temperature: {
                        value: '21' as unknown as number, id: 'target_temperature', units: '°C', lastUpdated: stampedNow(),
                    },
                },
                violation: { reason: 'unexpected_value', capabilityId: 'target_temperature', valueKind: 'string' },
            },
        ])('keeps independent controls on a cold read carrying $label', async ({ entries, violation }) => {
            const parsed = await seedTransportDevices(deviceManager, [{ ...HOMEY_DEVICE_FIELDS,
                id: 'thermo-2',
                name: 'Bedroom Thermostat',
                class: 'thermostat',
                capabilities: ['onoff', 'measure_temperature', 'target_temperature', 'measure_power'],
                capabilitiesObj: {
                    onoff: { value: true, id: 'onoff', lastUpdated: stampedNow() },
                    measure_temperature: { value: 20, id: 'measure_temperature', units: '°C', lastUpdated: stampedNow() },
                    target_temperature: { value: 22, id: 'target_temperature', units: '°C', lastUpdated: stampedNow() },
                    measure_power: { value: 1000, id: 'measure_power', lastUpdated: stampedNow() },
                    ...entries,
                },
            }]);

            expect(parsed).toHaveLength(1);
            expect(parsed[0]?.id).toBe('thermo-2');
            if (violation.capabilityId === 'onoff') {
                expect(hasObservedTemperature(parsed[0])).toBe(true);
                expect(parsed[0]?.capabilities).not.toContain('onoff');
                expect(parsed[0]?.binaryCapabilityId).toBeUndefined();
                expect(parsed[0]?.binaryControl).toBeUndefined();
                expect(parsed[0]?.binaryControllable).toBe(false);
                expect(parsed[0]?.binaryControlObservation).toBeUndefined();
                expect(deviceManager.canTurnOnDevice('thermo-2')).toBe(false);
            } else {
                expect(parsed[0]?.binaryControl?.on).toBe(true);
                expect(hasObservedTemperature(parsed[0])).toBe(false);
            }
            expect(loggerMock.structuredLog.info).toHaveBeenCalledWith(expect.objectContaining({
                event: 'device_capabilities_withheld', deviceId: 'thermo-2', source: 'device_fetch',
                violations: [violation], withheldCapabilityIds: [violation.capabilityId],
            }));
        });

        it('reads the plain power capability and ignores dotted sub-capabilities', async () => {
            // Modelled on a real device: the Hoiax Connected 300 ships
            // `measure_power` AND `measure_power.leak` / `meter_power.in_tank`,
            // and the Easee charger and Frient HAN do the same. The dotted ones
            // are separate channels (a leak sensor, an export register) and must
            // never be mistaken for the device's own draw.
            //
            // Previously this fixture had ONLY the dotted capability plus a
            // `settings.load`, to exercise the `loadKw` branch of the gate. No
            // such device exists: across a 124-device fleet every device with a
            // dotted power sub-capability also exposes the plain one, and every
            // device with `settings.load` exposes `measure_power` and
            // `meter_power`. The invented shape was the sole evidence for a gate
            // term that admitted nobody.
            const [parsed] = await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'socket-subcap', name: 'Socket With Internal Power', class: 'socket', settings: { load: 900 } },
                { onoff: true, measure_power: 730, 'measure_power.leak': 4200 },
                '2026-04-01T11:53:00.000Z',
            )]);

            expect(parsed).toEqual(expect.objectContaining({
                id: 'socket-subcap',
                powerCapable: true,
                // 0.73 kW from `measure_power`, NOT 4.2 kW from the leak channel.
                measuredPowerKw: 0.73,
                expectedPowerSource: 'load-setting',
                expectedPowerKw: 0.9,
            }));
        });

        it('keeps the binary facet when exact temperature measurement support is missing', async () => {
            const [parsed] = await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'bad-thermo', name: 'Broken Thermostat', class: 'thermostat' },
                { onoff: true, target_temperature: celsius(21) },
                stampedNow(),
            )]);

            expect(parsed).toEqual(expect.objectContaining({
                id: 'bad-thermo',
                deviceType: 'onoff',
                targets: [],
                binaryControl: { on: true },
            }));
            expect(hasObservedTemperature(parsed)).toBe(false);
        });

        it('omits a temperature-only device when its temperature facet is rejected', async () => {
            const parsed = await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'temp-only-broken', name: 'Broken Tank', class: 'thermostat' },
                { measure_temperature: Number.NaN, target_temperature: celsius(60) },
            )]);

            expect(parsed).toEqual([]);
            expect(deviceManager.canTurnOnDevice('temp-only-broken')).toBe(false);
        });
    });

    describe('runtime managed filter', () => {
        const buildDevice = (id: string, capValue: unknown) => homeyDevice({ id, name: id, class: 'heater' }, {
            measure_power: 1000,
            onoff: { value: capValue },
        }, stampedNow());

        it('drops unmanaged devices from the runtime snapshot when at least one device is explicitly managed', async () => {
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { isManaged: (deviceId) => deviceId === 'dev1' },
            });
            await dm.init();
            mockApiGet.mockResolvedValue({
                dev1: buildDevice('dev1', true),
                dev2: buildDevice('dev2', true),
            });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            const ids = dm.getSnapshot().map((d) => d.id);
            expect(ids).toEqual(['dev1']);
            dm.destroy();
        });

        it('keeps unmanaged devices in the runtime snapshot when no device is explicitly managed (fresh-install)', async () => {
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { isManaged: () => false, isManagedFilterActive: () => false },
            });
            await dm.init();
            mockApiGet.mockResolvedValue({
                dev1: buildDevice('dev1', true),
                dev2: buildDevice('dev2', true),
            });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            const ids = dm.getSnapshot().map((d) => d.id);
            expect(ids.sort()).toEqual(['dev1', 'dev2']);
            dm.destroy();
        });

        it('does not emit device_snapshot_control_state_dropped errors for unmanaged devices with malformed onoff', async () => {
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { isManaged: (deviceId) => deviceId === 'dev1' },
            });
            await dm.init();
            mockApiGet.mockResolvedValue({
                dev1: buildDevice('dev1', true),
                badDev: buildDevice('badDev', null),
            });
            loggerMock.structuredLog.error.mockClear();
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            const dropEvents = loggerMock.structuredLog.error.mock.calls
                .filter((call: unknown[]) => (call[0] as { event?: string })?.event === 'device_snapshot_control_state_dropped');
            expect(dropEvents).toEqual([]);
            dm.destroy();
        });
    });

    describe('getUiPickerDevices', () => {
        const buildDevice = (id: string, capValue: unknown) => homeyDevice({ id, name: id, class: 'heater' }, {
            measure_power: 1000,
            onoff: { value: capValue },
        }, stampedNow());

        it('omits managed and picker devices when their only control facet is unreadable', async () => {
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: {
                isManaged: (deviceId) => deviceId === 'dev1' || deviceId === 'neverConformingManaged',
              },
            });
            await dm.init();
            mockApiGet.mockResolvedValue({
                dev1: buildDevice('dev1', true),
                dev2: buildDevice('dev2', true),
                neverConformingManaged: buildDevice('neverConformingManaged', null),
                neverConformingUnmanaged: {
                    ...buildDevice('neverConformingUnmanaged', true),
                    capabilitiesObj: {
                        measure_power: { value: 1000, id: 'measure_power', lastUpdated: stampedNow() },
                        onoff: { id: 'onoff' },
                    },
                },
            });
            loggerMock.structuredLog.error.mockClear();
            const refreshes: ObservedStateRefreshEvent[] = [];
            onObservedStateRefresh(dm, (event) => refreshes.push(event));
            await dm.refreshSnapshot({ meterDeviceIds: [] });

            // Power telemetry alone cannot supply the rejected binary control facet.
            expect(dm.getSnapshot().map((d) => d.id)).toEqual(['dev1']);
            expect(dm.getUiPickerDevices().map((d) => d.id)).toEqual(['dev2']);
            expect(dm.canTurnOnDevice('neverConformingManaged')).toBe(false);
            expect(dm.getSnapshotByDeviceId('neverConformingManaged')?.binaryControlObservation).toBeUndefined();
            // Field rejection does not classify the whole device read as ignored.
            expect(refreshes.at(-1)?.entries.map((entry) => entry.observed.id)).toEqual(['dev1']);
            // Every device Homey listed is still Homey's, read or not: nothing
            // learned about one is pruned because PELS could not read it.
            expect([...dm.getHomeyDeviceIds()].sort())
                .toEqual(['dev1', 'dev2', 'neverConformingManaged', 'neverConformingUnmanaged']);
            expect(loggerMock.structuredLog.error).not.toHaveBeenCalledWith(expect.objectContaining({
                event: 'device_snapshot_control_state_dropped',
            }));
            expect(loggerMock.structuredLog.info).toHaveBeenCalledWith(expect.objectContaining({
                event: 'device_capabilities_withheld',
                deviceId: 'neverConformingManaged',
                source: 'device_fetch',
                capabilityIds: ['onoff'],
            }));
            expect(loggerMock.structuredLog.info).toHaveBeenCalledWith(expect.objectContaining({
                event: 'device_capabilities_withheld', deviceId: 'neverConformingUnmanaged', source: 'device_fetch',
                violations: [{ reason: 'unexpected_value', capabilityId: 'onoff', valueKind: 'absent' }],
                withheldCapabilityIds: ['onoff'],
            }));
            dm.destroy();
        });

        it('keeps unmanaged-eligible devices visible after a targeted refresh that fetches managed-only ids', async () => {
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { isManaged: (deviceId) => deviceId === 'dev1' },
            });
            await dm.init();
            mockApiGet.mockResolvedValue({
                dev1: buildDevice('dev1', true),
                dev2: buildDevice('dev2', true),
            });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            expect(dm.getUiPickerDevices().map((d) => d.id)).toEqual(['dev2']);

            // A genuine targeted refresh re-reads only the managed id (dev1) via the
            // by-id path; it does NOT touch the raw-device cache, so the
            // unmanaged-eligible dev2 stays visible in the picker.
            const byIdPath = 'manager/devices/device/dev1';
            mockApiGet.mockImplementation(async (path: string) => {
                if (path === byIdPath) return buildDevice('dev1', false);
                throw new Error(`unexpected full fetch: ${path}`);
            });
            await dm.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });

            expect(dm.getUiPickerDevices().map((d) => d.id)).toEqual(['dev2']);
            dm.destroy();
        });

        it('refreshes the raw-device cache when a targeted refresh falls back to full (UI picker not stale)', async () => {
            // Regression: when every by-id read fails, the targeted refresh falls
            // back to a FULL read. `latestRawDevices` (the UI-picker source) must be
            // refreshed from that full read, keyed off the resolved fetchSource —
            // not gated on the originally-requested targeted flag.
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { isManaged: (deviceId) => deviceId === 'dev1' },
            });
            await dm.init();
            const fullPath = 'manager/devices/device';
            // Initial full read: only dev1 (managed) + dev2 (unmanaged-eligible).
            mockApiGet.mockImplementation(async (path: string) => {
                if (path === fullPath) {
                    return { dev1: buildDevice('dev1', true), dev2: buildDevice('dev2', true) };
                }
                throw new Error(`404 ${path}`); // by-id reads fail
            });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            expect(dm.getUiPickerDevices().map((d) => d.id)).toEqual(['dev2']);

            // The full read now GROWS to include dev3 (also unmanaged-eligible). A
            // targeted refresh whose by-id reads all fail → full fallback. The
            // picker must reflect the grown set, not the pre-failure list.
            mockApiGet.mockImplementation(async (path: string) => {
                if (path === fullPath) {
                    return {
                        dev1: buildDevice('dev1', true),
                        dev2: buildDevice('dev2', true),
                        dev3: buildDevice('dev3', true),
                    };
                }
                throw new Error(`404 ${path}`);
            });
            await dm.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });

            expect(dm.getUiPickerDevices().map((d) => d.id).sort()).toEqual(['dev2', 'dev3']);
            dm.destroy();
        });

        it('does not empty the picker on a single transient empty SDK read', async () => {
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { isManaged: (deviceId) => deviceId === 'dev1' },
            });
            await dm.init();
            mockApiGet.mockResolvedValue({
                dev1: buildDevice('dev1', true),
                dev2: buildDevice('dev2', true),
            });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            expect(dm.getUiPickerDevices().map((d) => d.id)).toEqual(['dev2']);

            // A transient empty read is deferred by abandon-grace: the raw-device
            // cache backing the picker must survive the blip, not collapse to [].
            mockApiGet.mockResolvedValue({});
            await dm.refreshSnapshot({ meterDeviceIds: [] });

            expect(dm.getUiPickerDevices().map((d) => d.id)).toEqual(['dev2']);
            dm.destroy();
        });

        it('treats an all-false managedDevices map as filter-inactive so implicit-managed devices stay visible', async () => {
            // Explicit opt-outs must not activate the filter on their own;
            // implicitly-managed devices with no key remain in the runtime set.
            const explicitDecisions: Record<string, boolean> = { dev1: false, dev2: false };
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: {
                isManaged: (deviceId) => explicitDecisions[deviceId] === true,
                // Opt-outs alone leave the filter off (`DeviceControlSettings.isManagedFilterActive`).
                isManagedFilterActive: () => false,
              },
            });
            await dm.init();
            mockApiGet.mockResolvedValue({
                dev1: buildDevice('dev1', true),
                dev2: buildDevice('dev2', true),
            });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            // Filter inactive → both devices remain in the runtime snapshot
            // (with `managed === false`). The settings UI shows them in the
            // managed list with the toggle off so the user can re-enable.
            expect(dm.getSnapshot().map((d) => d.id).sort()).toEqual(['dev1', 'dev2']);
            expect(dm.getUiPickerDevices()).toEqual([]);
            dm.destroy();
        });

        it('omits a known managed device through a rejected sole control facet and restores it on a valid read', async () => {
            const dm = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { isManaged: (deviceId) => deviceId === 'dev1' },
            });
            await dm.init();
            mockApiGet.mockResolvedValue({ dev1: buildDevice('dev1', true) });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            expect(dm.getSnapshot().map((d) => d.id)).toEqual(['dev1']);
            expect(dm.getUiPickerDevices().map((d) => d.id)).toEqual([]);

            // A previous switch report cannot keep a currently rejected binary facet usable.
            mockApiGet.mockResolvedValue({ dev1: buildDevice('dev1', null) });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            expect(dm.getSnapshot()).toEqual([]);
            expect(dm.canTurnOnDevice('dev1')).toBe(false);
            expect(dm.getUiPickerDevices().map((d) => d.id)).toEqual([]);
            expect([...dm.getHomeyDeviceIds()]).toEqual(['dev1']);
            expect(dm.isDeviceConfirmedRemoved('dev1')).toBe(false);

            mockApiGet.mockResolvedValue({ dev1: buildDevice('dev1', true) });
            await dm.refreshSnapshot({ meterDeviceIds: [] });
            expect(dm.getSnapshot().map((d) => d.id)).toEqual(['dev1']);
            dm.destroy();
        });
    });

    describe('refreshSnapshot', () => {
        it('confirms removal only from a warm accepted full inventory', async () => {
            expect(deviceManager.isDeviceConfirmedRemoved('dev1')).toBe(false);
            await deviceManager.init();
            mockApiGet.mockResolvedValue({});
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.isDeviceConfirmedRemoved('dev1')).toBe(false);
            mockApiGet.mockResolvedValue(buildRealtimeDevices());
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.isDeviceConfirmedRemoved('dev1')).toBe(false);
            mockApiGet.mockResolvedValue({});
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.isDeviceConfirmedRemoved('dev1')).toBe(false);
            mockApiGet.mockResolvedValue({
                dev2: homeyDevice({ id: 'dev2', name: 'Other heater', class: 'heater' }, {
                    measure_power: 1000, onoff: true,
                }, stampedNow()),
            });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.isDeviceConfirmedRemoved('dev1')).toBe(true);
        });

        describe('reported thermostat mode across device.update', () => {
            const HEAT_PUMP_CAPABILITIES = ['onoff', 'measure_temperature', 'target_temperature', 'thermostat_mode'];
            const heatPump = (
                capabilitiesObj: Record<string, { value: unknown; id: string; units?: string; lastUpdated: string }>,
            ) => ({ ...HOMEY_DEVICE_FIELDS,
                id: 'dev1',
                name: 'Living Room Heat Pump',
                class: 'heatpump',
                capabilities: HEAT_PUMP_CAPABILITIES,
                capabilitiesObj,
            });
            const fullRead = (thermostatMode: string) => heatPump({
                onoff: { value: true, id: 'onoff', lastUpdated: stampedNow() },
                measure_temperature: { value: 25, id: 'measure_temperature', units: '°C', lastUpdated: stampedNow() },
                target_temperature: { value: 22, id: 'target_temperature', units: '°C', lastUpdated: stampedNow() },
                thermostat_mode: { value: thermostatMode, id: 'thermostat_mode', lastUpdated: stampedNow() },
            });
            // `getSnapshot()` is base-typed; the probe is what carries the raw mode.
            const observedMode = (): string | undefined => (
                (deviceManager.getSnapshot() as (TargetDeviceSnapshot & ThermostatModeObservedProbe)[])[0]?.thermostatMode
            );

            const seedCooling = async (): Promise<void> => {
                await deviceManager.init();
                mockApiGet.mockResolvedValue({ dev1: fullRead('cooling') });
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(observedMode()).toBe('cooling');
            };

            it.each(['device_update', 'capability event'])('recovers temperature control through a valid %s', async (source) => {
                await seedCooling();

                emitDeviceUpdate(heatPump({
                    ...fullRead('cooling').capabilitiesObj,
                    thermostat_mode: { value: null, id: 'thermostat_mode', lastUpdated: stampedNow(1_000) },
                }));

                expect(observedMode()).toBeUndefined();
                const current = deviceManager.getSnapshot()[0] as TransportDeviceSnapshot;
                expect(hasObservedTemperature(current)).toBe(false);

                if (source === 'device_update') emitDeviceUpdate(fullRead('cooling'));
                else await emitCapability('dev1', 'thermostat_mode', 'cooling');
                expect(observedMode()).toBe('cooling');
                expect(hasObservedTemperature(deviceManager.getSnapshotByDeviceId('dev1')!)).toBe(true);
            });

            it('still lets an update that DOES carry the mode replace it', async () => {
                await seedCooling();

                // A later valid mode still supersedes the retained value.
                emitDeviceUpdate(fullRead('heat'));

                expect(observedMode()).toBe('heat');
            });

            it('withholds null binary control while retaining a valid thermostat mode', async () => {
                await deviceManager.init();
                const unreported = heatPump({
                    onoff: { value: null, id: 'onoff', lastUpdated: stampedNow() },
                    measure_temperature: { value: 25, id: 'measure_temperature', units: '°C', lastUpdated: stampedNow() },
                    target_temperature: { value: 22, id: 'target_temperature', units: '°C', lastUpdated: stampedNow() },
                    thermostat_mode: { value: 'heat', id: 'thermostat_mode', lastUpdated: stampedNow() },
                });
                mockApiGet.mockResolvedValue({ dev1: unreported });
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshot()[0]?.capabilities).not.toContain('onoff');
                expect(deviceManager.getSnapshot()[0]?.binaryControl).toBeUndefined();
                expect(deviceManager.getSnapshot()[0]?.binaryControlObservation).toBeUndefined();
                expect(deviceManager.canTurnOnDevice('dev1')).toBe(false);
                expect(observedMode()).toBe('heat');

                emitDeviceUpdate(fullRead('cooling'));
                expect(deviceManager.getSnapshot()[0]?.capabilities).toContain('onoff');
                expect(observedMode()).toBe('cooling');

                mockApiGet.mockResolvedValue({ dev1: heatPump({
                    ...fullRead('cooling').capabilitiesObj,
                    onoff: unreported.capabilitiesObj.onoff,
                }) });
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshot()[0]?.capabilities).not.toContain('onoff');
                expect(deviceManager.getSnapshot()[0]?.binaryControl).toBeUndefined();
                expect(observedMode()).toBe('cooling');
            });

            it('takes a live mode event, publishes the change, and counts it as no freshness', async () => {
                vi.useFakeTimers();
                try {
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    await seedCooling();
                    const freshnessAtRefresh = deviceManager.getSnapshot()[0]?.lastFreshDataMs;
                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    const liveStateListener = vi.fn();
                    const controlListener = vi.fn();
                    onObservedState(deviceManager, liveStateListener);
                    onObservedControlState(deviceManager, controlListener);

                    await emitCapability('dev1', 'thermostat_mode', ' Heat ');

                    expect(observedMode()).toBe('heat');
                    expect(deviceManager.getSnapshot()[0]?.lastFreshDataMs).toBe(freshnessAtRefresh);
                    expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                        source: 'realtime_capability', deviceId: 'dev1', capabilityId: 'thermostat_mode',
                    }));
                    expect(controlListener).toHaveBeenCalledWith(expect.objectContaining({
                        deviceId: 'dev1',
                        changes: [{ capabilityId: 'thermostat_mode', previousValue: 'cooling', nextValue: 'heat' }],
                    }));
                } finally {
                    vi.useRealTimers();
                }
            });

            it('ignores a live mode event that repeats the mode or says nothing', async () => {
                await seedCooling();
                const controlListener = vi.fn();
                onObservedControlState(deviceManager, controlListener);

                await emitCapability('dev1', 'thermostat_mode', 'cooling');
                await emitCapability('dev1', 'thermostat_mode', '  ');
                await emitCapability('dev1', 'thermostat_mode', 42);

                expect(observedMode()).toBe('cooling');
                expect(controlListener).not.toHaveBeenCalled();
            });
        });

        it('populates snapshot with controllable devices', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice(
                    {
                        id: 'dev1',
                        name: 'Heater',
                        class: 'heater',
                        capabilities: ['measure_power', 'measure_temperature', 'target_temperature'],
                    },
                    {
                        measure_power: 1000,
                        measure_temperature: celsius(21),
                        target_temperature: celsius(20),
                        onoff: true,
                    },
                    stampedNow(),
                ),
                dev2: homeyDevice({ id: 'dev2', name: 'Light', class: 'socket' }, {
                    measure_power: 120,
                    onoff: true,
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(2);
            const heater = findSnapshotDevice(snapshot, 'dev1');
            const light = findSnapshotDevice(snapshot, 'dev2');
            expect(heater?.deviceType).toBe('temperature');
            expect(heater?.expectedPowerKw).toBe(1);
            // Heater exposes `onoff` only in capabilitiesObj, not the capabilities
            // list, so it is not a binary-controlled device: `binaryControl` is
            // absent (the old fabricated `currentOn: true`).
            expect(heater?.binaryControl).toBeUndefined();
            expect(light?.deviceType).toBe('onoff');
            expect(light?.targets).toEqual([]);
        });

        it('abandon-grace: does not clobber a populated snapshot on a single transient empty read', async () => {
            await populateSnapshotForGrace(deviceManager);

            mockApiGet.mockResolvedValue({});
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const ids = deviceManager.getSnapshot().map(snapshotDeviceId);
            expect(ids).toEqual(['dev1']);
            expect(logCapture.findEvent('device_snapshot_empty_deferred')).toMatchObject({
                event: 'device_snapshot_empty_deferred',
                reasonCode: 'empty_snapshot_transient',
                consecutiveEmptyReads: 1,
                previousDevicesTotal: 1,
            });
        });

        it('abandon-grace: keeps the populated snapshot across several empty reads within grace', async () => {
            await populateSnapshotForGrace(deviceManager);

            mockApiGet.mockResolvedValue({});
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const ids = deviceManager.getSnapshot().map(snapshotDeviceId);
            expect(ids).toEqual(['dev1']);
        });

        it('keeps accepted inventory across unreadable full responses beyond both empty-grace thresholds', async () => {
            vi.useFakeTimers();
            try {
                await populateSnapshotForGrace(deviceManager);
                mockApiGet.mockResolvedValue(undefined);

                for (let read = 0; read < 3; read += 1) {
                    const refreshing = deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    await vi.advanceTimersByTimeAsync(30_000);
                    await refreshing;
                    if (read === 0) vi.setSystemTime(Date.now() + 5 * 60 * 1000);
                }

                expect(deviceManager.getSnapshot().map(snapshotDeviceId)).toEqual(['dev1']);
                expect(logCapture.findEvent('device_snapshot_refresh_failed')).toBeDefined();
                expect(logCapture.findEvent('device_snapshot_empty_deferred')).toBeUndefined();
                expect(logCapture.findEvent('device_snapshot_empty_grace_exceeded')).toBeUndefined();

                // An accepted empty read starts its own grace, unaffected by
                // the preceding malformed reads or how long they persisted.
                mockApiGet.mockResolvedValue({});
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshot().map(snapshotDeviceId)).toEqual(['dev1']);
                expect(logCapture.findEvent('device_snapshot_empty_deferred')).toMatchObject({
                    consecutiveEmptyReads: 1,
                });
            } finally {
                vi.useRealTimers();
            }
        });

        it('abandon-grace: eventually commits the empty snapshot after the consecutive-read threshold', async () => {
            await populateSnapshotForGrace(deviceManager);

            mockApiGet.mockResolvedValue({});
            // Threshold is 3 consecutive empty reads.
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.getSnapshot()).toHaveLength(1);
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getSnapshot()).toHaveLength(0);
            expect(logCapture.findEvent('device_snapshot_empty_grace_exceeded')).toMatchObject({
                event: 'device_snapshot_empty_grace_exceeded',
                reasonCode: 'empty_snapshot_committed',
                consecutiveEmptyReads: 3,
                previousDevicesTotal: 1,
            });
        });

        it('abandon-grace: resets the grace counter once a populated read returns', async () => {
            await populateSnapshotForGrace(deviceManager);

            mockApiGet.mockResolvedValue({});
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            // Recovery: a populated read clears the run so the next empty read
            // is treated as the first miss again, not the third.
            mockApiGet.mockResolvedValue(GRACE_POPULATED_PAYLOAD);
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.getSnapshot()).toHaveLength(1);

            mockApiGet.mockResolvedValue({});
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.getSnapshot()).toHaveLength(1);
            expect(logCapture.findEvents('device_snapshot_empty_deferred').at(-1)).toMatchObject({
                event: 'device_snapshot_empty_deferred',
                consecutiveEmptyReads: 1,
            });
        });

        it('abandon-grace: commits an empty snapshot immediately when there was nothing to protect', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({});

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getSnapshot()).toHaveLength(0);
            expect(loggerMock.structuredLog.warn).not.toHaveBeenCalledWith(expect.objectContaining({
                event: 'device_snapshot_empty_deferred',
            }));
        });

        it('abandon-grace: commits immediately when the SDK returned devices that all filtered out', async () => {
            await populateSnapshotForGrace(deviceManager);

            // The SDK returns a device, but it has no usable capabilities so it
            // parses to an empty managed snapshot. That is an INTENTIONAL empty
            // (e.g. the last managed device became ineligible), not a transient
            // SDK blip — it must commit immediately, not be held under grace.
            mockApiGet.mockResolvedValue({
                ignored: { ...HOMEY_DEVICE_FIELDS, id: 'ignored', name: 'Ignored', class: 'other', capabilities: [], capabilitiesObj: {} },
            });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getSnapshot()).toHaveLength(0);
            expect(loggerMock.structuredLog.warn).not.toHaveBeenCalledWith(expect.objectContaining({
                event: 'device_snapshot_empty_deferred',
            }));
        });

        it('abandon-grace: eventually commits the empty snapshot after the grace window elapses', async () => {
            vi.useFakeTimers();
            try {
                await populateSnapshotForGrace(deviceManager);

                mockApiGet.mockResolvedValue({});
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                // First empty read is deferred (under both the read and time limits).
                expect(deviceManager.getSnapshot()).toHaveLength(1);

                // Cross the time-based grace window without hitting the read threshold.
                vi.advanceTimersByTime(5 * 60 * 1000);
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect(deviceManager.getSnapshot()).toHaveLength(0);
                expect(logCapture.findEvent('device_snapshot_empty_grace_exceeded')).toMatchObject({
                    event: 'device_snapshot_empty_grace_exceeded',
                    reasonCode: 'empty_snapshot_committed',
                });
            } finally {
                vi.useRealTimers();
            }
        });

        it('includes the normalized error in the structured refresh failure log', async () => {
            await deviceManager.init();
            const refreshFailure = new Error('refresh failed');
            vi.spyOn(deviceManager['deviceSdk'], 'fetchDevices').mockRejectedValueOnce(refreshFailure);

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(logCapture.findEvent('device_snapshot_refresh_failed')).toMatchObject({
                event: 'device_snapshot_refresh_failed',
                reasonCode: 'refresh_failed',
                targetedRefresh: false,
                err: expect.objectContaining({ message: refreshFailure.message }),
            });
            expect(loggerMock.error).not.toHaveBeenCalled();
        });

        it('returns the requested meter and the report generation as the refresh readings', async () => {
            // The net scalar leaves transport only on the returned sample (the
            // observer-holder push was removed as write-only); generation from
            // the same report is still pushed to observer via the injected
            // `observedStateDispatcher.setGenerationW`.
            const setGenerationW = vi.fn();
            const dispatchingManager = createTestDeviceTransport(homeyMock, loggerMock, {}, undefined, {
                observedStateDispatcher: createTestObservedStateDispatcher({ setGenerationW }),
            });
            await dispatchingManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, { measure_power: 500, onoff: true }),
            });
            mockGetLiveReport.mockResolvedValue({
                items: [
                    { type: 'device', id: 'dev1', values: { W: 500 } },
                    { type: 'cumulative', id: 'meter-main', values: { W: 4500 } },
                ],
                totalGenerated: { W: 1200 },
            });

            const sample = await dispatchingManager.refreshSnapshot({
                meterDeviceIds: ['meter-main'],
            });

            // Gross generation from the same payload is pushed alongside net power,
            // stamped with its read time (the holder is shared with the flow
            // source's separate generation reader, whose clock differs).
            expect(setGenerationW).toHaveBeenCalledWith(1200, expect.any(Number));
            expect(sample).toEqual({
                meterPowerW: { 'meter-main': 4500 },
                generationW: 1200,
            });
        });

        it('reads nothing for a requested meter the report does not carry', async () => {
            const setGenerationW = vi.fn();
            const dispatchingManager = createTestDeviceTransport(homeyMock, loggerMock, {}, undefined, {
                observedStateDispatcher: createTestObservedStateDispatcher({ setGenerationW }),
            });
            await dispatchingManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, { measure_power: 500, onoff: true }),
            });
            mockGetLiveReport.mockResolvedValue({
                items: [{ type: 'device', id: 'dev1', values: { W: 500 } }],
            });

            const readings = await dispatchingManager.refreshSnapshot({ meterDeviceIds: ['meter-main'] });

            // The report carries no reading for the requested meter, so there is
            // none to build Main's sample from.
            expect(readings).toEqual({ meterPowerW: {} });
            // No generation signal in the payload -> null pushed (no-op gross-up).
            // Still stamped: "the report carried no generation" is an observation.
            expect(setGenerationW).toHaveBeenCalledWith(null, expect.any(Number));
        });

        it('does not publish empty home power evidence when live power is skipped', async () => {
            const setGenerationW = vi.fn();
            const dispatchingManager = createTestDeviceTransport(homeyMock, loggerMock, {}, undefined, {
                observedStateDispatcher: createTestObservedStateDispatcher({ setGenerationW }),
            });
            await dispatchingManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, { measure_power: 500, onoff: true }),
            });

            const sample = await dispatchingManager.refreshSnapshot({ includeLivePower: false, meterDeviceIds: [] });

            expect(sample).toBeNull();
            expect(setGenerationW).not.toHaveBeenCalled();
        });

        it('includes airtreatment temperature devices in snapshot', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Nordic S4 REL', class: 'airtreatment' }, {
                    measure_power: 250,
                    measure_temperature: celsius(18),
                    target_temperature: celsius(19),
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0].deviceClass).toBe('airtreatment');
            expect(snapshot[0].deviceType).toBe('temperature');
            expect(snapshot[0].powerCapable).toBe(true);
            // Non-binary device (no onoff/control capability): it has no binary
            // control, so `binaryControl` is absent. Consumers treat absence as
            // the old fabricated `currentOn: true` — it has no off-switch and may
            // always draw (setpoint-controlled), so it stays sheddable.
            expect(snapshot[0].binaryControl).toBeUndefined();
            expect(snapshot[0].canSetControl).toBeUndefined();
        });

        it('includes EV chargers by default', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(true),
                    evcharger_charging_state: 'plugged_in_charging',
                    measure_power: 7200,
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0]).toEqual(expect.objectContaining({
                deviceClass: 'evcharger',
                deviceType: 'onoff',
                binaryCapabilityId: 'evcharger_charging',
                binaryControl: { on: true },
                canSetControl: true,
            }));
        });

        it('skips devices with malformed class values without crashing snapshot refresh', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                badClass: { ...HOMEY_DEVICE_FIELDS,
                    id: 'badClass',
                    name: 'Malformed Class Device',
                    class: { value: 'heater' },
                    capabilities: ['onoff'],
                    capabilitiesObj: capabilityReadings({ onoff: setable(true) }, stampedNow()),
                },
                heater1: homeyDevice({ id: 'heater1', name: 'Valid Heater', class: 'heater' }, {
                    onoff: setable(true),
                    measure_power: 750,
                }, stampedNow()),
            });

            await expect(deviceManager.refreshSnapshot({ meterDeviceIds: [] })).resolves.toEqual({ meterPowerW: {} });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0]).toEqual(expect.objectContaining({
                id: 'heater1',
                deviceClass: 'heater',
            }));
        });

        it('includes official EV chargers with charging-state control', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    onoff: setable(true),
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_paused',
                    measure_power: 0,
                }, stampedNow()),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = evDeviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0]).toEqual(expect.objectContaining({
                deviceClass: 'evcharger',
                deviceType: 'onoff',
                binaryCapabilityId: 'evcharger_charging',
                binaryControl: { on: false },
                canSetControl: true,
                evChargingState: 'plugged_in_paused',
            }));
        });

        it('does not use EV charging state as binary command confirmation', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: { value: false, setable: true, lastUpdated: '2026-04-01T11:59:59.000Z' },
                    evcharger_charging_state: 'plugged_in_charging',
                    measure_power: 7100,
                }, '2026-04-01T12:00:00.000Z'),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
                binaryControlObservation: {
                    valid: true,
                    capabilityId: 'evcharger_charging',
                    observedValue: false,
                    observedCapabilityIds: ['evcharger_charging'],
                    observedAtMs: new Date('2026-04-01T11:59:59.000Z').getTime(),
                    source: 'snapshot_refresh',
                },
            }));
            expect(evDeviceManager.getBinaryCommandConfirmationSnapshot()[0])
                .toEqual(expect.objectContaining({
                    binaryCommandConfirmation: {
                        state: 'observed',
                        observedValue: false,
                        observedAtMs: new Date('2026-04-01T11:59:59.000Z').getTime(),
                    },
                }));
        });

        it.each([
            'evcharger_charging',
            'evcharger_charging_state',
        ] as const)('admits a generic charger only with usable control when declared %s reports no value', async (valuelessCapabilityId) => {
            // Missing plug telemetry leaves the valid command usable; missing
            // command state leaves this generic charger with no usable control facet.
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            const capabilitiesObj = {
                evcharger_charging: { value: false, id: 'evcharger_charging', setable: true, lastUpdated: stampedNow() },
                evcharger_charging_state: { value: 'plugged_in_paused', id: 'evcharger_charging_state', lastUpdated: stampedNow() },
                measure_power: { value: 0, id: 'measure_power', lastUpdated: stampedNow() },
                [valuelessCapabilityId]: { id: valuelessCapabilityId },
            };
            mockApiGet.mockResolvedValue({
                ev1: { ...HOMEY_DEVICE_FIELDS,
                    id: 'ev1',
                    name: 'Easee',
                    class: 'evcharger',
                    capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
                    capabilitiesObj,
                },
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            if (valuelessCapabilityId === 'evcharger_charging_state') {
                expect(evDeviceManager.getSnapshot()).toHaveLength(1);
                expect(evDeviceManager.getSnapshot()[0]).toMatchObject({
                    id: 'ev1', measuredPowerKw: 0, binaryCapabilityId: 'evcharger_charging', binaryControl: { on: false },
                });
                expect(evDeviceManager.getSnapshotByDeviceId('ev1')?.evChargingState).toBeUndefined();
            } else {
                expect(evDeviceManager.getSnapshot()).toEqual([]);
            }
            expect(evDeviceManager.canTurnOnDevice('ev1')).toBe(false);

            evDeviceManager.destroy();
        });

        it('keeps charger telemetry when its plug-state value is outside the Homey enum', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Zaptec', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_complete',
                    measure_power: 0,
                }, stampedNow()),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(evDeviceManager.getSnapshot()).toHaveLength(1);
            expect(evDeviceManager.getSnapshot()[0]).toMatchObject({ id: 'ev1', measuredPowerKw: 0 });
            expect(evDeviceManager.getSnapshotByDeviceId('ev1')?.evChargingState).toBeUndefined();
            expect(evDeviceManager.canTurnOnDevice('ev1')).toBe(false);

            evDeviceManager.destroy();
        });

        it('excludes EV chargers without the official charging capability', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Vendor Charger', class: 'evcharger' }, {
                    onoff: true,
                    measure_power: 1200,
                }, stampedNow()),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(evDeviceManager.getSnapshot()).toHaveLength(0);
            // This device declares no charging control and has no adapted or
            // stepped control surface; an ordinary onoff is not a charging handle.
            expect(logCapture.findEvent('device_skipped_missing_capability')).toMatchObject({
                event: 'device_skipped_missing_capability',
                deviceId: 'ev1',
                missingCapability: 'evcharger_charging',
            });
        });

        it('keeps independent EV control and power while the official plug-state is unreported', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Vendor Charger', class: 'evcharger' }, {
                    evcharger_charging: true,
                    measure_power: 1200,
                }, stampedNow()),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(evDeviceManager.getSnapshot()).toHaveLength(1);
            expect(evDeviceManager.getSnapshot()[0]).toMatchObject({
                id: 'ev1', measuredPowerKw: 1.2, binaryCapabilityId: 'evcharger_charging',
            });
            expect(evDeviceManager.getSnapshotByDeviceId('ev1')?.evChargingState).toBeUndefined();
            expect(evDeviceManager.canTurnOnDevice('ev1')).toBe(false);
        });

        it('propagates Homey availability state into snapshot entries', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Unavailable Nordic', class: 'airtreatment', available: false }, {
                    measure_power: 250,
                    measure_temperature: celsius(18),
                    target_temperature: celsius(19),
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0].available).toBe(false);
        });

        it('includes measured power zero when load setting is present', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater', settings: { load: 600 } }, {
                    measure_power: 0,
                    measure_temperature: celsius(21),
                    target_temperature: celsius(20),
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0].expectedPowerKw).toBeCloseTo(0.6, 3);
            expect((snapshot[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBe(0);
        });

        it('treats settings.load=0 as unset configured load and keeps no-power thermostats unsupported', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice(
                    {
                        id: 'dev1',
                        name: 'VThermo',
                        class: 'thermostat',
                        capabilities: ['onoff', 'target_temperature', 'measure_temperature'],
                        settings: { load: 0 },
                    },
                    { onoff: true, measure_temperature: celsius(21), target_temperature: celsius(20) },
                    stampedNow(),
                ),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0].expectedPowerSource).toBe('default');
            expect(snapshot[0].expectedPowerKw).toBe(1);
            expect(snapshot[0].powerCapable).toBe(false);
        });

        it('keeps Homey Energy metadata as structural support without fabricating a reading', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice(
                    {
                        id: 'dev1',
                        name: 'Virtual Light',
                        class: 'socket',
                        energyObj: {
                            approximation: {
                                usageOn: 110,
                                usageOff: 10,
                            },
                        },
                    },
                    { onoff: true },
                    stampedNow(),
                ),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0].powerCapable).toBe(true);
            expect((snapshot[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw)
                .toBeUndefined();
        });

        it('keeps a device whose only power evidence is its Energy settings supported on the first read', async () => {
            // The first read after a restart: no previous snapshot, no live
            // report, nothing retained. Support is read off the device itself,
            // so "Energy used when on" alone keeps the owner's choices instead
            // of the boot read demoting the device.
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice(
                    {
                        id: 'dev1',
                        name: 'Garage heater plug',
                        class: 'socket',
                        settings: { energy_value_on: 1200, load: 1500 },
                    },
                    { onoff: true },
                    stampedNow(),
                ),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            // The declared load wins the estimate ladder, and that must not mask the
            // Energy setting underneath it.
            expect(snapshot[0].expectedPowerSource).toBe('load-setting');
            expect(snapshot[0].powerCapable).toBe(true);
            expect((snapshot[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw)
                .toBeUndefined();
        });

        it('does not treat empty Homey Energy metadata as structural power support', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Virtual Light', class: 'socket', energyObj: {}, energy: {} }, {
                    onoff: true,
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getSnapshot()).toMatchObject([{ powerCapable: false, binaryControllable: true }]);
        });

        it('uses Homey energy live report as measured fallback when direct power capabilities are absent', async () => {
            vi.useFakeTimers();
            await deviceManager.init();
            try {
                vi.setSystemTime(new Date('2026-04-01T11:59:00.000Z'));
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Virtual Light', class: 'socket' }, {
                        onoff: true,
                    }, stampedNow()),
                });
                const reportLiveWatts = (watts: number): void => {
                    mockGetLiveReport.mockResolvedValue({
                        items: [{ type: 'device', id: 'dev1', values: { W: watts } }],
                    });
                };

                // A learned peak takes three separate readings of the live report.
                reportLiveWatts(125);
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                reportLiveWatts(126);
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshot()[0].expectedPowerSource).not.toBe('measured-peak');
                vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                reportLiveWatts(125);
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                const snapshot = deviceManager.getSnapshot();
                expect(snapshot).toHaveLength(1);
                expect((snapshot[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBeCloseTo(0.125, 6);
                expect(snapshot[0].expectedPowerSource).toBe('measured-peak');
                expect(snapshot[0].expectedPowerKw).toBeCloseTo(0.125, 6);
                expect(snapshot[0].expectedPowerKw).toBeCloseTo(0.125, 6);
                expect(snapshot[0].powerCapable).toBe(true);
                expect(snapshot[0].lastFreshDataMs).toBe(new Date('2026-04-01T12:00:00.000Z').getTime());
                expect(mockGetLiveReport).toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        });

        // The live report omits a device outside the top zone; its own read
        // still carries Homey's figure, 0 W while it is off.
        it('reads an off Homey Energy device from its own figure when the live report omits it', async () => {
            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice(
                    {
                        id: 'dev1',
                        name: 'Virtual Light',
                        class: 'socket',
                        energyObj: {
                            W: 0,
                        },
                    },
                    { onoff: false },
                    stampedNow(),
                ),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshot = deviceManager.getSnapshot();
            expect(snapshot).toHaveLength(1);
            expect(snapshot[0].powerCapable).toBe(true);
            expect((snapshot[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBe(0);
        });

        it('uses providers to populate priority and controllable fields', async () => {
            const getControllable = vi.fn().mockReturnValue(false);

            deviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { isControllable: getControllable },
            });
            await deviceManager.init();

            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    measure_temperature: celsius(21),
                    target_temperature: 20,
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const snapshot = deviceManager.getSnapshot();

            // No `priority` here any more: a rank is a property of a SET, so it is
            // resolved over the whole device list by `/ui_devices`, not stamped
            // per device while parsing.
            expect(snapshot[0].controllable).toBe(false);
            expect(getControllable).toHaveBeenCalledWith('dev1');
        });

        it('uses exact meter_power delta when measure_power is missing', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'AC', class: 'airconditioning' }, {
                    meter_power: 100,
                    target_temperature: celsius(21),
                    measure_temperature: celsius(20),
                }, '2026-01-01T00:00:30.000Z'),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            vi.setSystemTime(new Date('2026-01-01T01:00:00.000Z'));
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'AC', class: 'airconditioning' }, {
                    meter_power: 101,
                    target_temperature: celsius(21),
                    measure_temperature: celsius(20),
                }, '2026-01-01T01:00:30.000Z'),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const snapshot = deviceManager.getSnapshot();

            const measured = snapshot[0] as TransportDeviceSnapshot;
            expect(measured.measuredPowerKw).toBeCloseTo(1, 3);
            expect(measured.measuredPowerReading).toEqual({
                kind: 'interval_average',
                powerKw: 1,
                startMs: new Date('2026-01-01T00:00:30.000Z').getTime(),
                endMs: new Date('2026-01-01T01:00:30.000Z').getTime(),
            });
            expect(snapshot[0].powerCapable).toBe(true);
            expect(snapshot[0].lastFreshDataMs).toBe(new Date('2026-01-01T01:00:30.000Z').getTime());

            vi.useRealTimers();
        });

        it('starts a new cumulative interval after returning from direct power', async () => {
            vi.useFakeTimers();
            const startMs = Date.parse('2026-01-01T00:00:00.000Z');
            vi.setSystemTime(startMs);
            const meterDevice = (minute: number) => homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                meter_power: 100 + minute / 60,
                onoff: { value: true, lastUpdated: stampedNow() },
            }, new Date(startMs + minute * 60_000).toISOString());
            await deviceManager.init();
            mockApiGet.mockResolvedValue({ dev1: meterDevice(0) });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const reading = () => (deviceManager.getSnapshot()[0] as TransportDeviceSnapshot).measuredPowerReading;
            for (const minute of [1, 2]) {
                vi.setSystemTime(startMs + minute * 60_000);
                const device = meterDevice(minute);
                mockApiGet.mockResolvedValue({ dev1: {
                    ...device,
                    capabilities: [...device.capabilities, 'measure_power'],
                    capabilitiesObj: {
                        ...device.capabilitiesObj,
                        measure_power: {
                            value: 1000, id: 'measure_power', lastUpdated: new Date(Date.now()).toISOString(),
                        },
                    },
                } });
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            }
            // The first cumulative reading back only re-anchors: an interval
            // reaching into the direct-power period would overlap it.
            vi.setSystemTime(startMs + 3 * 60_000);
            mockApiGet.mockResolvedValue({ dev1: meterDevice(3) });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(reading()?.kind).not.toBe('interval_average');
            vi.setSystemTime(startMs + 4 * 60_000);
            mockApiGet.mockResolvedValue({ dev1: meterDevice(4) });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(reading()).toEqual({
                kind: 'interval_average', powerKw: expect.closeTo(1, 6),
                startMs: startMs + 3 * 60_000, endMs: startMs + 4 * 60_000,
            });
            vi.useRealTimers();
        });

        it('handles meter_power resets by ignoring negative deltas', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

            await deviceManager.init();
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'AC', class: 'airconditioning' }, {
                    meter_power: 100,
                    target_temperature: celsius(21),
                    measure_temperature: celsius(20),
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            vi.setSystemTime(new Date('2026-01-01T01:00:00.000Z'));
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'AC', class: 'airconditioning' }, {
                    meter_power: 99,
                    target_temperature: celsius(21),
                    measure_temperature: celsius(20),
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const snapshot = deviceManager.getSnapshot();

            expect((snapshot[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBeUndefined();
            expect(snapshot[0].expectedPowerSource).toBe('default');

            vi.useRealTimers();
        });

        it('retains the last meter_power rate until its meter capability is removed', async () => {
            // A temperature-only update and the following refresh both carry
            // the same cumulative meter sample. Neither is a newer power
            // observation, so the last trusted rate carries forward.
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
            const buildAc = (meterKwh: number, meterAt: string, temperature: number) => homeyDevice(
                { id: 'dev1', name: 'AC', class: 'airconditioning' },
                {
                    meter_power: { value: meterKwh, lastUpdated: meterAt },
                    target_temperature: celsius(21),
                    measure_temperature: celsius(temperature),
                },
                stampedNow(),
            );
            const readMeasuredPowerKw = () => (
                deviceManager.getSnapshot()[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe
            ).measuredPowerKw;

            await deviceManager.init();
            mockApiGet.mockResolvedValue({ dev1: buildAc(100, '2026-01-01T00:00:30.000Z', 20) });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            vi.setSystemTime(new Date('2026-01-01T01:00:40.000Z'));
            emitDeviceUpdate(buildAc(101, '2026-01-01T01:00:30.000Z', 20));
            expect(readMeasuredPowerKw()).toBeCloseTo(1, 3);

            vi.setSystemTime(new Date('2026-01-01T01:05:00.000Z'));
            emitDeviceUpdate(buildAc(101, '2026-01-01T01:00:30.000Z', 21));
            expect(readMeasuredPowerKw()).toBeCloseTo(1, 3);

            mockApiGet.mockResolvedValue({ dev1: buildAc(101, '2026-01-01T01:00:30.000Z', 21) });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(readMeasuredPowerKw()).toBeCloseTo(1, 3);
            expect(deviceManager.getSnapshotByDeviceId('dev1')?.measuredPowerReading).toEqual({
                kind: 'interval_average', powerKw: 1,
                startMs: Date.parse('2026-01-01T00:00:30.000Z'),
                endMs: Date.parse('2026-01-01T01:00:30.000Z'),
            });

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'AC', class: 'airconditioning' }, {
                target_temperature: celsius(21),
                measure_temperature: celsius(21),
            }, stampedNow()));
            const withoutMeter = deviceManager.getSnapshot()[0] as (
                TargetDeviceSnapshot & MeasuredPowerObservedProbe
            ) | undefined;
            expect(withoutMeter?.measuredPowerKw).toBeUndefined();

            vi.useRealTimers();
        });

        // Regression: previously the override resolved at three sites in the
        // snapshot pipeline (refreshSnapshot, the wrapper parseDeviceList, and
        // resolveParseDeviceIdentity). After the dedup, the provider callback is
        // invoked once per device per refresh.
        it('invokes getDeviceDriverIdOverride exactly once per device in refreshSnapshot', async () => {
            const getDeviceDriverIdOverride = vi.fn((deviceId: string) => (
                deviceId === 'dev-a' ? 'homey:app:com.zaptec:go2' : undefined
            ));
            const refreshDeviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
              settings: { getDeviceDriverIdOverride: getDeviceDriverIdOverride },
            });
            await refreshDeviceManager.init();
            mockApiGet.mockResolvedValue({
                'dev-a': homeyDevice(
                    { id: 'dev-a', name: 'Mock A', class: 'socket', driverId: 'homey:app:com.example:mock' },
                    { onoff: true, measure_power: 50 },
                    stampedNow(),
                ),
                'dev-b': homeyDevice(
                    { id: 'dev-b', name: 'Mock B', class: 'socket', driverId: 'homey:app:com.example:mock' },
                    { onoff: true, measure_power: 80 },
                    stampedNow(),
                ),
            });

            await refreshDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(getDeviceDriverIdOverride).toHaveBeenCalledTimes(2);
            expect(getDeviceDriverIdOverride).toHaveBeenCalledWith('dev-a');
            expect(getDeviceDriverIdOverride).toHaveBeenCalledWith('dev-b');
        });
    });

    describe('requestTemperatureTarget', () => {
        it('sets the semantic primary temperature target', async () => {
            await deviceManager.init();
            // Seed the snapshot
            mockApiGet.mockResolvedValue({
                dev1: { ...HOMEY_DEVICE_FIELDS,
                    id: 'dev1',
                    name: 'Heater',
                    class: 'heater',
                    capabilities: ['measure_power', 'measure_temperature', 'target_temperature'],
                    capabilitiesObj: capabilityReadings({
                        measure_power: 1000,
                        measure_temperature: celsius(21),
                        target_temperature: 20,
                    }, stampedNow()),
                    targets: [{ id: 'target_temperature', value: 20, unit: '°C' }],
                },
            });
            // We need refreshSnapshot to populate internal state first
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            await deviceManager.requestTemperatureTarget('dev1', 22);

            expect(mockApiPut).toHaveBeenCalledWith(
                'manager/devices/device/dev1/capability/target_temperature',
                pelsCapabilityWrite(22),
            );
        });
    });

    describe('Real-time updates', () => {
        beforeEach(async () => {
            mockApiGet.mockResolvedValue(buildRealtimeDevices());
            await deviceManager.init();
        });

        it('reports live feed as healthy after init', async () => {
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.getLiveFeedHealth()?.subscriptionState).toBe('subscribed');
        });

        it('ignores device.update events for unmanaged devices', async () => {
            const managedDeviceManager = createTestDeviceTransport(
                homeyMock,
                loggerMock,
                {
                  settings: { isManaged: (deviceId) => deviceId === 'dev1' },
                },
            );
            await managedDeviceManager.init();

            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Managed heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, stampedNow()),
                dev2: homeyDevice({ id: 'dev2', name: 'Unmanaged heater', class: 'heater' }, {
                    measure_power: 900,
                    onoff: true,
                }, stampedNow()),
            });

            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(managedDeviceManager, realtimeListener);

            // device.update for unmanaged dev2 should be ignored
            emitDeviceUpdate(homeyDevice({ id: 'dev2', name: 'Unmanaged heater', class: 'heater' }, {
                measure_power: 2000,
                onoff: false,
            }, stampedNow()));

            expect(realtimeListener).not.toHaveBeenCalled();
            expect(findSnapshotDevice(managedDeviceManager.getSnapshot(), 'dev2')).toBeUndefined();

            managedDeviceManager.destroy();
        });

        it('handles device.update events when a device becomes managed', async () => {
            const managedState: Record<string, boolean> = { dev1: false };
            const managedDeviceManager = createTestDeviceTransport(
                homeyMock,
                loggerMock,
                {
                  settings: { isManaged: (deviceId) => managedState[deviceId] === true },
                },
            );
            await managedDeviceManager.init();

            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(managedDeviceManager, realtimeListener);

            // device.update should be ignored while unmanaged
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 2000,
                onoff: true,
            }, stampedNow()));
            expect(realtimeListener).not.toHaveBeenCalled();

            managedState.dev1 = true;
            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            // Now device.update should be handled
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 3000,
                onoff: false,
            }, stampedNow()));

            expect(findSnapshotDevice(managedDeviceManager.getSnapshot(), 'dev1')).toEqual(expect.objectContaining({
                measuredPowerKw: 3,
            }));

            managedDeviceManager.destroy();
        });

        it('keeps the snapshot index entry when an unmanaged device.update is ignored', async () => {
            const managedState: Record<string, boolean> = { dev1: true };
            const managedDeviceManager = createTestDeviceTransport(
                homeyMock,
                loggerMock,
                {
                  settings: { isManaged: (deviceId) => managedState[deviceId] === true },
                },
            );
            await managedDeviceManager.init();
            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(findSnapshotDevice(managedDeviceManager.getSnapshot(), 'dev1'))
                .toEqual(expect.objectContaining({ id: 'dev1' }));

            managedState.dev1 = false;
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 2000,
                onoff: true,
            }, stampedNow()));

            expect(findSnapshotDevice(managedDeviceManager.getSnapshot(), 'dev1'))
                .toEqual(expect.objectContaining({ id: 'dev1' }));
            managedDeviceManager.destroy();
        });

        it('does not retain malformed temperature evidence from an unmanaged device.update', async () => {
            const managedState: Record<string, boolean> = { dev1: true };
            const managedDeviceManager = createTestDeviceTransport(
                homeyMock,
                loggerMock,
                {
                  settings: { isManaged: (deviceId) => managedState[deviceId] === true },
                },
            );
            await managedDeviceManager.init();
            const validDevice = {
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_temperature: 20,
                    target_temperature: 21,
                    onoff: true,
                }, stampedNow()),
            };
            mockApiGet.mockResolvedValue(validDevice);
            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(hasObservedTemperature(
                managedDeviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
            )).toBe(true);

            managedState.dev1 = false;
            emitDeviceUpdate({
                ...validDevice.dev1,
                capabilitiesObj: {
                    ...validDevice.dev1.capabilitiesObj,
                    measure_temperature: { value: Number.NaN, id: 'measure_temperature', lastUpdated: stampedNow() },
                },
            });

            managedState.dev1 = true;
            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(hasObservedTemperature(
                managedDeviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
            )).toBe(true);
            managedDeviceManager.destroy();
        });

        it('updates local state on power change via device.update', async () => {
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            // Verify initial state
            expect((deviceManager.getSnapshot()[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBe(1);

            // Trigger update 2000W via device.update; like Homey's full device
            // object, it re-reports the unchanged onoff value.
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 2000,
                onoff: true,
            }, stampedNow()));

            const snapshot = deviceManager.getSnapshot();
            expect((snapshot[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBe(2);
            // Two readings are not yet a learned peak: the default stands.
            expect(snapshot[0].expectedPowerKw).toBe(1);
            expect(logCapture.findEvent('device_update_processed')).toMatchObject({
                event: 'device_update_processed',
                source: 'device_update',
                deviceId: 'dev1',
                deviceName: 'Heater',
                reasonCode: 'no_snapshot_change',
                observedControlStateChanged: false,
                changeCount: 0,
                observedCapabilityIds: ['onoff', 'measure_power'],
                previousMeasuredPowerKw: 1,
                nextMeasuredPowerKw: 2,
                measurePowerBecameSignificantlyPositive: false,
            });
        });

        it('tracks snapshot refresh and device.update sources for debug dumps', async () => {
            // Seed an onoff:true baseline stamped before the injected
            // onoff:false below, so that update is a genuine on→off change.
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: { value: true, lastUpdated: '2026-03-20T05:59:00.000Z' },
                }, stampedNow(BASELINE_OFFSET_MS)),
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            let observedSources = deviceManager.getDebugObservedSources('dev1');
            expect(observedSources?.snapshotRefresh).toEqual(expect.objectContaining({
                path: 'snapshot_refresh',
                fetchSource: 'raw_manager_devices',
                snapshot: expect.objectContaining({
                    id: 'dev1',
                    measuredPowerKw: 1,
                }),
            }));

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 500,
                onoff: false,
            }, stampedNow()));

            observedSources = deviceManager.getDebugObservedSources('dev1');
            expect(observedSources?.deviceUpdate).toEqual(expect.objectContaining({
                path: 'device_update',
                observedControlStateChanged: true,
                snapshot: expect.objectContaining({
                    id: 'dev1',
                    binaryControl: { on: false },
                    measuredPowerKw: 0.5,
                }),
                changes: [{
                    capabilityId: 'onoff',
                    previousValue: 'on',
                    nextValue: 'off',
                }],
            }));
        });

        it('removes omitted binary control while accepting valid target and power updates', async () => {
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'dev1', name: 'Hall Thermostat', class: 'thermostat' },
                { onoff: true, measure_temperature: celsius(20), target_temperature: celsius(20), measure_power: 1000 },
                stampedNow(BASELINE_OFFSET_MS),
            )]);
            await emitCapability('dev1', 'onoff', true);
            const trustedOnEvidence = deviceManager.getBinarySettleEvidenceByDeviceId('dev1');
            expect(trustedOnEvidence).toEqual(expect.objectContaining({
                source: 'realtime_capability',
                observedValue: true,
            }));
            const liveStateListener = vi.fn();
            const reconcileListener = vi.fn();
            onObservedState(deviceManager, liveStateListener);
            onObservedControlState(deviceManager, reconcileListener);

            // Missing binary control removes only that facet; valid target and power continue updating.
            const updateStamp = stampedNow(1_000);
            emitDeviceUpdate(homeyDevice(
                {
                    id: 'dev1',
                    name: 'Hall Thermostat',
                    capabilities: ['onoff', 'measure_temperature', 'target_temperature', 'measure_power'],
                    class: 'thermostat',
                },
                { measure_temperature: celsius(20), target_temperature: celsius(19), measure_power: 500 },
                updateStamp,
            ));

            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')).toMatchObject({
                binaryCapabilityId: undefined, binaryControl: undefined,
                measuredPowerKw: 0.5, measuredPowerObservedAtMs: Date.parse(updateStamp),
                temperature: { currentTemperature: 20, target: { value: 19 } },
                targets: [expect.objectContaining({ id: 'target_temperature', value: 19 })],
            });
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.binaryControlObservation).toBeUndefined();
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.capabilities).not.toContain('onoff');
            expect(liveStateListener).toHaveBeenCalled();
            expect(reconcileListener).toHaveBeenCalled();
        });

        it('keeps healthy temperature when a partial device.update rejects binary control and power', async () => {
            await deviceManager.init();
            const baselineStamp = stampedNow(BASELINE_OFFSET_MS);
            await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'dev1', name: 'Hall Thermostat', class: 'thermostat' },
                { onoff: true, measure_temperature: celsius(20), target_temperature: celsius(20), measure_power: 500 },
                baselineStamp,
            )]);

            await emitCapability('dev1', 'onoff', false);
            const realtimeEvidence = deviceManager.getBinarySettleEvidenceByDeviceId('dev1');
            expect(realtimeEvidence).toEqual(expect.objectContaining({
                source: 'realtime_capability',
                capabilityId: 'onoff',
                observedValue: false,
            }));
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.binaryControl?.on).toBe(false);

            const targetStamp = stampedNow(1_000);
            emitDeviceUpdate(homeyDevice(
                {
                    id: 'dev1',
                    name: 'Hall Thermostat',
                    capabilities: ['onoff', 'measure_temperature', 'target_temperature', 'measure_power'],
                    class: 'thermostat',
                },
                { measure_temperature: celsius(20), target_temperature: celsius(19) },
                targetStamp,
            ));
            const afterTarget = findSnapshotDevice(deviceManager.getSnapshot(), 'dev1');
            expect(afterTarget).toMatchObject({
                binaryCapabilityId: undefined, binaryControl: undefined,
                temperature: { currentTemperature: 20, target: { value: 19 } }, measuredPowerKw: undefined,
                measuredPowerObservedAtMs: undefined, lastFreshDataMs: Date.parse(targetStamp),
            });
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
            expect(afterTarget?.capabilities).not.toContain('onoff');
            expect(afterTarget?.binaryControlObservation).toBeUndefined();

            const powerStamp = stampedNow(2_000);
            emitDeviceUpdate(homeyDevice(
                {
                    id: 'dev1',
                    name: 'Hall Thermostat',
                    capabilities: ['onoff', 'measure_temperature', 'target_temperature', 'measure_power'],
                    class: 'thermostat',
                },
                { measure_temperature: celsius(20), target_temperature: celsius(19), measure_power: 600 },
                powerStamp,
            ));
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')).toMatchObject({
                binaryCapabilityId: undefined, binaryControl: undefined,
                temperature: { currentTemperature: 20, target: { value: 19 } }, measuredPowerKw: 0.6,
                measuredPowerObservedAtMs: Date.parse(powerStamp), lastFreshDataMs: Date.parse(powerStamp),
            });
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.binaryControlObservation).toBeUndefined();
        });

        it('omits a binary-only device when a later pull omits onoff despite prior realtime evidence', async () => {
            // 1. Pull with a trusted onoff=true → currentOn:true.
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, '2026-06-03T06:00:00.000Z'),
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.binaryControl?.on).toBe(true);

            // 2. Realtime onoff=false → the freshest trusted observation says OFF.
            await emitCapability('dev1', 'onoff', false);
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.binaryControl?.on).toBe(false);

            // 3. Pull where Homey serves a device object that declares onoff but
            //    OMITS its value: its sole control facet is rejected.
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice(
                    { id: 'dev1', name: 'Heater', class: 'heater', capabilities: ['measure_power', 'onoff'] },
                    { measure_power: 1000 },
                    '2026-06-03T06:05:00.000Z',
                ),
            });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')).toBeUndefined();
            expect(deviceManager.canTurnOnDevice('dev1')).toBe(false);
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
        });

        it('logs the binary observation consolidated from pull + retained realtime sources', async () => {
            // Establish a pull baseline, then a realtime push observes onoff=false
            // (retained, freshly stamped). A later pull carries an OLDER onoff
            // timestamp, so the observer consolidates to the retained realtime OFF
            // — and logs both sources + the consolidated result for visibility.
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, '2026-06-03T06:00:00.000Z'),
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await emitCapability('dev1', 'onoff', false);

            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: { value: true, lastUpdated: '2026-06-03T06:01:00.000Z' },
                }, '2026-06-03T06:05:00.000Z'),
            });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(logCapture.findEvent('binary_observation_consolidated')).toMatchObject({
                event: 'binary_observation_consolidated',
                deviceId: 'dev1',
                capabilityId: 'onoff',
                pull: expect.objectContaining({ value: true }),
                retained: expect.objectContaining({ value: false, source: 'realtime_capability' }),
                consolidated: expect.objectContaining({ value: false, winner: 'retained' }),
            });
        });

        it('counts rather than logs a consolidation where both sources already agree', async () => {
            // Same shape as the test above, except the later pull has caught up to
            // the retained realtime value instead of contradicting it. Nothing is
            // reconciled, so there is no decision to log — the merge records the
            // agreement on a counter instead. This is the case that was 100% of the
            // event's production volume.
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, '2026-06-03T06:00:00.000Z'),
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await emitCapability('dev1', 'onoff', false);
            const agreedBefore = getPerfSnapshot().counts.binary_observation_agreed_total ?? 0;

            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: { value: false, lastUpdated: '2026-06-03T06:01:00.000Z' },
                }, '2026-06-03T06:05:00.000Z'),
            });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(logCapture.findEvent('binary_observation_consolidated')).toBeUndefined();
            const agreedAfter = getPerfSnapshot().counts.binary_observation_agreed_total ?? 0;
            expect(agreedAfter - agreedBefore).toBe(1);
            // The agreed value is still what the snapshot reports.
            const dev1 = findSnapshotDevice(deviceManager.getSnapshot(), 'dev1');
            expect(dev1?.binaryControl?.on).toBe(false);
        });

        it('omits an unstamped sole binary facet and recovers on a valid full read', async () => {
            // An undated boolean cannot retain a device's sole binary facet,
            // even when an earlier realtime observation was accepted.
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, '2026-06-03T06:00:00.000Z'),
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await emitCapability('dev1', 'onoff', false);
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.binaryControl?.on).toBe(false);

            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: { value: 1000, lastUpdated: '2026-06-03T06:05:00.000Z' },
                    onoff: true,
                }),
            });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(loggerMock.structuredLog.info).toHaveBeenCalledWith(expect.objectContaining({
                event: 'device_capabilities_withheld', deviceId: 'dev1', source: 'device_fetch',
                violations: [{ reason: 'missing_stamp', capabilityId: 'onoff' }],
                withheldCapabilityIds: ['onoff'],
            }));
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')).toBeUndefined();
            expect(deviceManager.canTurnOnDevice('dev1')).toBe(false);
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();

            const recoveryStamp = stampedNow(1_000);
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000, onoff: true,
            }, recoveryStamp));

            const recoveredDev1 = findSnapshotDevice(deviceManager.getSnapshot(), 'dev1');
            expect(recoveredDev1?.binaryControl?.on).toBe(true);
            expect(recoveredDev1?.binaryControlObservation).toMatchObject({
                source: 'device_update', observedValue: true, observedAtMs: Date.parse(recoveryStamp),
            });
        });

        it('omits a binary-only device on an unstamped device.update and restores it with a stamped read', async () => {
            // A physical toggle delivered as a device.update flips currentOn only
            // with the time Homey observed it. The same push without a stamp
            // cannot be ordered against the realtime OFF, so the binary facet is rejected.
            await deviceManager.init();
            await seedTransportDevices(deviceManager, Object.values(buildRealtimeDevices()));
            await emitCapability('dev1', 'onoff', false);
            const realtimeOff = deviceManager.getBinarySettleEvidenceByDeviceId('dev1');
            expect(realtimeOff).toEqual(expect.objectContaining({
                source: 'realtime_capability',
                observedValue: false,
            }));
            const pushOn = (onoff: { value: boolean; id: string; lastUpdated?: string }) => {
                emitDeviceUpdate({ ...HOMEY_DEVICE_FIELDS,
                    id: 'dev1',
                    name: 'Heater',
                    capabilities: ['onoff', 'measure_power'],
                    class: 'heater',
                    capabilitiesObj: {
                        onoff,
                        measure_power: { value: 500, id: 'measure_power', lastUpdated: stampedNow() },
                    },
                });
            };

            pushOn({ value: true, id: 'onoff' });

            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')).toBeUndefined();
            expect(deviceManager.canTurnOnDevice('dev1')).toBe(false);
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();

            const pushedAt = stampedNow(1_000);
            pushOn({ value: true, id: 'onoff', lastUpdated: pushedAt });

            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')).toEqual(expect.objectContaining({
                binaryControl: { on: true }, measuredPowerKw: 0.5,
                binaryControlObservation: expect.objectContaining({
                    source: 'device_update',
                    observedValue: true,
                    observedCapabilityIds: ['onoff'],
                    observedAtMs: Date.parse(pushedAt),
                }),
            }));
        });

        it('does not let a delayed onoff device.update stamped before the held evidence replace it', async () => {
            // A value is newer evidence only when its own stamp is newer: an
            // update received five minutes later but stamped before the held ON
            // is stale, however late it arrives.
            vi.useFakeTimers();
            // Pin the clock to the scenario's morning, so the seeding refresh
            // does not run against today's wall clock.
            vi.setSystemTime(new Date('2026-06-03T06:00:30.000Z'));
            try {
                const originalObservedAt = '2026-06-03T06:00:00.000Z';
                const originalObservedAtMs = new Date(originalObservedAt).getTime();
                await deviceManager.init();
                await seedTransportDevices(deviceManager, [homeyDevice(
                    { id: 'dev1', name: 'Heater', class: 'heater' },
                    { onoff: true, measure_power: 1000 },
                    originalObservedAt,
                )]);
                expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toEqual(expect.objectContaining({
                    source: 'snapshot_refresh',
                    observedAtMs: originalObservedAtMs,
                }));
                vi.setSystemTime(new Date('2026-06-03T06:05:00.000Z'));

                emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    onoff: false,
                    measure_power: { value: 750, lastUpdated: '2026-06-03T06:05:00.000Z' },
                }, '2026-06-03T05:59:00.000Z'));

                const device = findSnapshotDevice(deviceManager.getSnapshot(), 'dev1');
                // The update did land: only its stale onoff was refused.
                expect((device as (TargetDeviceSnapshot & MeasuredPowerObservedProbe) | undefined)?.measuredPowerKw)
                    .toBe(0.75);
                expect(device?.binaryControl).toEqual({ on: true });
                expect(device?.binaryControlObservation).toEqual(expect.objectContaining({
                    observedValue: true,
                    observedAtMs: originalObservedAtMs,
                }));
            } finally {
                vi.useRealTimers();
            }
        });

        it('rejects an older raw EV OFF from a delayed device.update', async () => {
            const newerRawObservedAt = '2026-06-03T06:05:00.000Z';
            const newerRawObservedAtMs = new Date(newerRawObservedAt).getTime();
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'ev1', name: 'Charger', class: 'evcharger' }, {
                evcharger_charging: setable(true),
                evcharger_charging_state: 'plugged_in_paused',
                measure_power: 0,
            }, newerRawObservedAt)]);
            const reconcileListener = vi.fn();
            onObservedControlState(deviceManager, reconcileListener);

            emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Charger', class: 'evcharger' }, {
                evcharger_charging: { value: false, setable: true, lastUpdated: '2026-06-03T06:04:00.000Z' },
                evcharger_charging_state: 'plugged_in_paused',
                measure_power: 0,
            }, '2026-06-03T06:05:00.000Z'));

            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'ev1')).toEqual(expect.objectContaining({
                evCharging: true,
                evChargingObservedAtMs: newerRawObservedAtMs,
            }));
            expect(reconcileListener).not.toHaveBeenCalled();
        });

        it('rejects stale raw EV OFF and stale paused state from one delayed update', async () => {
            const newerObservedAt = '2026-06-03T06:05:00.000Z';
            const newerObservedAtMs = new Date(newerObservedAt).getTime();
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'ev1', name: 'Charger', class: 'evcharger' }, {
                evcharger_charging: setable(true),
                evcharger_charging_state: 'plugged_in_charging',
                measure_power: 0,
            }, newerObservedAt)]);
            const reconcileListener = vi.fn();
            onObservedControlState(deviceManager, reconcileListener);

            emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Charger', class: 'evcharger' }, {
                evcharger_charging: setable(false),
                evcharger_charging_state: 'plugged_in_paused',
                measure_power: 0,
            }, '2026-06-03T06:04:00.000Z'));

            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'ev1')).toEqual(expect.objectContaining({
                binaryControl: { on: true },
                evCharging: true,
                evChargingObservedAtMs: newerObservedAtMs,
                evChargingState: 'plugged_in_charging',
                evChargingStateObservedAtMs: newerObservedAtMs,
            }));
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'ev1')?.binaryControlObservation)
                .toEqual(expect.objectContaining({
                    observedValue: true,
                    observedAtMs: newerObservedAtMs,
                    observedCapabilityIds: ['evcharger_charging'],
                }));
            expect(reconcileListener).not.toHaveBeenCalled();
        });

        it('keeps the state clock after a raw EV event and rejects a later stale state', async () => {
            const stateObservedAt = '2026-06-03T06:05:00.000Z';
            const stateObservedAtMs = new Date(stateObservedAt).getTime();
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'ev1', name: 'Charger', class: 'evcharger' }, {
                evcharger_charging: setable(true),
                evcharger_charging_state: 'plugged_in_charging',
                measure_power: 0,
            }, stateObservedAt)]);

            emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Charger', class: 'evcharger' }, {
                evcharger_charging: setable(false),
                evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-06-03T06:05:00.000Z' },
                measure_power: 0,
            }, '2026-06-03T06:06:00.000Z'));
            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'ev1')).toEqual(expect.objectContaining({
                evCharging: false,
                evChargingState: 'plugged_in_charging',
                evChargingStateObservedAtMs: stateObservedAtMs,
            }));

            const reconcileListener = vi.fn();
            onObservedControlState(deviceManager, reconcileListener);
            emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Charger', class: 'evcharger' }, {
                evcharger_charging: setable(false),
                evcharger_charging_state: { value: 'plugged_in_paused', lastUpdated: '2026-06-03T06:04:30.000Z' },
                measure_power: 0,
            }, '2026-06-03T06:06:00.000Z'));

            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'ev1')).toEqual(expect.objectContaining({
                binaryControl: { on: false },
                evCharging: false,
                evChargingState: 'plugged_in_charging',
                evChargingStateObservedAtMs: stateObservedAtMs,
            }));
            expect(reconcileListener).not.toHaveBeenCalled();
        });

        it('rejects malformed binary control while valid telemetry and target update', async () => {
            vi.useFakeTimers();
            try {
                vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Hall Thermostat', class: 'thermostat' }, {
                        onoff: false,
                        measure_temperature: celsius(20),
                        measure_power: 100,
                        target_temperature: celsius(20),
                    }, '2026-04-01T11:59:00.000Z'),
                });
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const snapshotBefore = structuredClone(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1'));
                expect(snapshotBefore?.binaryControl?.on).toBe(false);

                vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                const liveStateListener = vi.fn();
                const reconcileListener = vi.fn();
                onObservedState(deviceManager, liveStateListener);
                onObservedControlState(deviceManager, reconcileListener);

                // The malformed switch cannot suppress valid changed power and target readings.
                emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Hall Thermostat', class: 'thermostat' }, {
                    onoff: 'unknown' as unknown as boolean,
                    measure_temperature: celsius(20),
                    measure_power: 500,
                    target_temperature: celsius(19),
                }, '2026-04-01T12:01:00.000Z'));

                expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')).toMatchObject({
                    binaryCapabilityId: undefined, binaryControl: undefined,
                    measuredPowerKw: 0.5, measuredPowerObservedAtMs: Date.parse('2026-04-01T12:01:00.000Z'),
                    temperature: { currentTemperature: 20, target: { value: 19 } },
                    lastFreshDataMs: Date.parse('2026-04-01T12:01:00.000Z'),
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 19 })],
                });
                expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
                expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.binaryControlObservation).toBeUndefined();
                expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')?.capabilities).not.toContain('onoff');
                expect(liveStateListener).toHaveBeenCalled();
                expect(reconcileListener).toHaveBeenCalled();
                expect(loggerMock.structuredLog.error).not.toHaveBeenCalledWith(expect.objectContaining({
                    event: 'binary_settle_evidence_cleared',
                }));
            } finally {
                vi.useRealTimers();
            }
        });

        it('uses device.update capability lastUpdated as the binary evidence timestamp', async () => {
            const observedAtMs = new Date('2026-04-01T12:00:00.000Z').getTime();
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: false,
                measure_power: 0,
            }, '2026-04-01T11:50:00.000Z')]);

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: true,
                measure_power: 500,
            }, new Date(observedAtMs).toISOString()));

            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toEqual(expect.objectContaining({
                source: 'device_update',
                observedValue: true,
                observedAtMs,
            }));
        });

        it.each([
            {
                seam: 'device.update',
                deliver: async (device: HomeyDeviceLike) => { emitDeviceUpdate(device); },
            },
            {
                seam: 'snapshot refresh',
                deliver: async (device: HomeyDeviceLike) => {
                    mockApiGet.mockResolvedValue({ dev1: device });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                },
            },
        ])('omits a binary-only device when $seam reports an undated boolean', async ({ deliver }) => {
            const cachedEvidence = {
                valid: true as const,
                capabilityId: 'onoff' as const,
                observedValue: false,
                observedCapabilityIds: ['onoff'],
                observedAtMs: new Date('2026-04-01T11:50:00.000Z').getTime(),
                source: 'snapshot_refresh' as const,
            };
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: false,
                measure_power: 0,
            }, '2026-04-01T11:50:00.000Z')]);
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toEqual(cachedEvidence);

            await deliver(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: true,
                measure_power: { value: 500, lastUpdated: stampedNow() },
            }));

            expect(findSnapshotDevice(deviceManager.getSnapshot(), 'dev1')).toBeUndefined();
            expect(deviceManager.canTurnOnDevice('dev1')).toBe(false);
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
        });

        it('keeps currentOn aligned with newer cached evidence when device.update carries stale binary evidence', async () => {
            // Off at the last refresh, then a realtime push saw it on. A
            // device.update stamped between the two is older than the push.
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: false,
                measure_power: 0,
            }, stampedNow(BASELINE_OFFSET_MS))]);
            await emitCapability('dev1', 'onoff', true);
            const newerEvidence = deviceManager.getBinarySettleEvidenceByDeviceId('dev1');
            expect(newerEvidence).toEqual(expect.objectContaining({ source: 'realtime_capability', observedValue: true }));

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: false,
                measure_power: 500,
            }, stampedBefore(newerEvidence, -BASELINE_OFFSET_MS / 2)));

            const snapshotDevice = findSnapshotDevice(deviceManager.getSnapshot(), 'dev1');
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toEqual(newerEvidence);
            expect(snapshotDevice?.binaryControlObservation).toEqual(newerEvidence);
            expect(snapshotDevice?.binaryControl?.on).toBe(true);
        });

        it('keeps currentOn aligned with newer cached evidence when snapshot refresh carries stale binary evidence', async () => {
            // Off at the last refresh, then a realtime push saw it on. The next
            // pull is stamped between the two, so it is older than the push.
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: false,
                measure_power: 0,
            }, stampedNow(BASELINE_OFFSET_MS))]);
            await emitCapability('dev1', 'onoff', true);
            const newerEvidence = deviceManager.getBinarySettleEvidenceByDeviceId('dev1');
            expect(newerEvidence).toEqual(expect.objectContaining({ source: 'realtime_capability', observedValue: true }));
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    onoff: false,
                    measure_power: 500,
                }, stampedBefore(newerEvidence, -BASELINE_OFFSET_MS / 2)),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snapshotDevice = findSnapshotDevice(deviceManager.getSnapshot(), 'dev1');
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toEqual(newerEvidence);
            expect(snapshotDevice?.binaryControlObservation).toEqual(newerEvidence);
            expect(snapshotDevice?.binaryControl?.on).toBe(true);
        });

        it('clears binary evidence when a device disappears from snapshot refresh', async () => {
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: false,
                measure_power: 0,
            }, '2026-04-01T11:50:00.000Z')]);
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeDefined();

            // A single empty read is held under abandon-grace; drive past the
            // consecutive-read threshold so the genuinely-gone device commits.
            mockApiGet.mockResolvedValue({});
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
        });

        it('clears binary evidence on destroy', async () => {
            await seedTransportDevices(deviceManager, [homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                onoff: false,
                measure_power: 0,
            }, '2026-04-01T11:50:00.000Z')]);

            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeDefined();

            deviceManager.destroy();

            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
        });

        it('uses a newer raw EV command observation from a snapshot refresh', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            await seedTransportDevices(evDeviceManager, [homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                evcharger_charging: setable(false),
                evcharger_charging_state: 'plugged_in_paused',
                measure_power: 0,
            }, '2026-04-01T11:50:00.000Z')]);
            expect(evDeviceManager.getBinarySettleEvidenceByDeviceId('ev1')).toEqual(expect.objectContaining({
                observedAtMs: new Date('2026-04-01T11:50:00.000Z').getTime(),
            }));
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_paused',
                    measure_power: 0,
                }, '2026-04-01T12:00:00.000Z'),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(findSnapshotDevice(evDeviceManager.getSnapshot(), 'ev1')).toEqual(expect.objectContaining({
                binaryControlObservation: {
                    valid: true,
                    capabilityId: 'evcharger_charging',
                    observedValue: false,
                    observedCapabilityIds: ['evcharger_charging'],
                    observedAtMs: new Date('2026-04-01T12:00:00.000Z').getTime(),
                    source: 'snapshot_refresh',
                },
            }));

            evDeviceManager.destroy();
        });

        it('preserves newer raw EV command evidence when snapshot refresh has a stale command timestamp', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            // Paused at the last refresh, then a realtime push of the command
            // capability. The next pull is stamped between the two.
            await seedTransportDevices(evDeviceManager, [homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                evcharger_charging: setable(false),
                evcharger_charging_state: 'plugged_in_paused',
                measure_power: 0,
            }, stampedNow(BASELINE_OFFSET_MS))]);
            await emitCapability('ev1', 'evcharger_charging', false);
            const newerEvidence = evDeviceManager.getBinarySettleEvidenceByDeviceId('ev1');
            expect(newerEvidence).toEqual(expect.objectContaining({
                source: 'realtime_capability',
                capabilityId: 'evcharger_charging',
                observedValue: false,
            }));
            const staleAt = stampedBefore(newerEvidence, -BASELINE_OFFSET_MS / 2);
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_paused',
                    measure_power: 0,
                }, staleAt),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(findSnapshotDevice(evDeviceManager.getSnapshot(), 'ev1')).toEqual(expect.objectContaining({
                binaryControlObservation: newerEvidence,
            }));

            evDeviceManager.destroy();
        });

        it('keeps raw EV command evidence separate from fresher charging state', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            await seedTransportDevices(evDeviceManager, [homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                evcharger_charging: setable(false),
                evcharger_charging_state: 'plugged_in_paused',
                measure_power: 0,
            }, '2026-04-01T11:59:00.000Z')]);
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: { value: false, setable: true, lastUpdated: '2026-04-01T11:59:00.000Z' },
                    evcharger_charging_state: 'plugged_in_charging',
                    measure_power: 7100,
                }, '2026-04-01T12:00:00.000Z'),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const expectedRawEvidence = {
                valid: true,
                capabilityId: 'evcharger_charging',
                observedValue: false,
                observedCapabilityIds: ['evcharger_charging'],
                observedAtMs: new Date('2026-04-01T11:59:00.000Z').getTime(),
                source: 'snapshot_refresh',
            };
            expect(findSnapshotDevice(evDeviceManager.getSnapshot(), 'ev1')).toEqual(expect.objectContaining({
                binaryControl: { on: false },
                evChargingState: 'plugged_in_charging',
                binaryControlObservation: expectedRawEvidence,
            }));
            expect(evDeviceManager.getBinarySettleEvidenceByDeviceId('ev1')).toEqual(expectedRawEvidence);

            evDeviceManager.destroy();
        });

        it('does not replace raw EV command evidence with realtime charging state', async () => {
            vi.useFakeTimers();
            try {
                vi.setSystemTime(new Date('2026-04-01T11:55:00.000Z'));
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                const readAt = '2026-04-01T11:50:00.000Z';
                const previousRawEvidence = {
                    valid: true as const,
                    capabilityId: 'evcharger_charging' as const,
                    observedValue: true,
                    observedCapabilityIds: ['evcharger_charging'],
                    observedAtMs: new Date(readAt).getTime(),
                    source: 'snapshot_refresh' as const,
                };
                await seedTransportDevices(evDeviceManager, [homeyDevice(
                    { id: 'ev1', name: 'Easee', class: 'evcharger' },
                    { evcharger_charging: true, evcharger_charging_state: 'plugged_in_charging', measure_power: 7000 },
                    readAt,
                )]);
                expect(evDeviceManager.getBinarySettleEvidenceByDeviceId('ev1')).toEqual(previousRawEvidence);

                vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                await emitCapability('ev1', 'evcharger_charging_state', 'plugged_in_paused');

                expect(evDeviceManager.getBinarySettleEvidenceByDeviceId('ev1')).toEqual(previousRawEvidence);
                expect(findSnapshotDevice(evDeviceManager.getSnapshot(), 'ev1')).toEqual(expect.objectContaining({
                    // Charging-state evidence remains separate from the raw
                    // command permission, which stays armed.
                    binaryControl: { on: true },
                    evCharging: true,
                    evChargingState: 'plugged_in_paused',
                    binaryControlObservation: previousRawEvidence,
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('keeps command evidence through unknown plug telemetry but omits a missing sole EV control facet', async () => {
            vi.useFakeTimers();
            try {
                vi.setSystemTime(new Date('2026-04-01T11:45:00.000Z'));
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                const readAt = '2026-04-01T11:40:00.000Z';
                await seedTransportDevices(evDeviceManager, [homeyDevice(
                    { id: 'ev1', name: 'Easee', class: 'evcharger' },
                    { evcharger_charging: true, evcharger_charging_state: 'plugged_in_paused', measure_power: 0 },
                    readAt,
                )]);
                // The charger's own switch report is the raw command evidence.
                vi.setSystemTime(new Date('2026-04-01T11:50:00.000Z'));
                await emitCapability('ev1', 'evcharger_charging', false);
                const previousEvidence = {
                    valid: true as const,
                    capabilityId: 'evcharger_charging' as const,
                    observedValue: false,
                    observedCapabilityIds: ['evcharger_charging'],
                    observedAtMs: new Date('2026-04-01T11:50:00.000Z').getTime(),
                    source: 'realtime_capability' as const,
                };
                expect(evDeviceManager.getBinarySettleEvidenceByDeviceId('ev1')).toEqual(previousEvidence);

                vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                await emitCapability('ev1', 'evcharger_charging_state', 'mystery');

                expect(evDeviceManager.getBinarySettleEvidenceByDeviceId('ev1')).toEqual(previousEvidence);
                expect(findSnapshotDevice(evDeviceManager.getSnapshot(), 'ev1')?.binaryControlObservation)
                    .toEqual(previousEvidence);

                // A missing command field removes this generic charger's only
                // control facet, even with accepted command evidence and valid power.
                emitDeviceUpdate(homeyDevice(
                    {
                        id: 'ev1',
                        name: 'Easee',
                        class: 'evcharger',
                        capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
                    },
                    { measure_power: 100 },
                    '2026-04-01T12:00:00.000Z',
                ));

                expect(evDeviceManager.getSnapshotByDeviceId('ev1')).toBeUndefined();
                expect(evDeviceManager.canTurnOnDevice('ev1')).toBe(false);

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('prunes stale debug sources and ignores no-op realtime updates for removed devices', async () => {
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.getDebugObservedSources('dev1')?.snapshotRefresh).toBeDefined();

            // A single empty read is held under abandon-grace; drive past the
            // consecutive-read threshold so the genuinely-gone device commits.
            mockApiGet.mockResolvedValue({});
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getDebugObservedSources('dev1')).toBeNull();

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: true,
            }, stampedNow()));

            expect(deviceManager.getDebugObservedSources('dev1')).toBeNull();
        });

        it('emits reconcile event when onoff changes via device.update', async () => {
            // Seed an onoff:true baseline stamped before the injected
            // onoff:false below, so that update is a genuine true→false change.
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: { value: true, lastUpdated: '2026-03-20T05:59:00.000Z' },
                }, stampedNow(BASELINE_OFFSET_MS)),
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: false,
            }, stampedNow()));

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
            }));
            expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({
                deviceId: 'dev1',
                observationSeq: 2,
                observedAtMs: expect.any(Number),
                name: 'Heater',
                changes: [{
                    capabilityId: 'onoff',
                    previousValue: 'on',
                    nextValue: 'off',
                }],
            }));
            expect(logCapture.findEvent('device_update_processed')).toMatchObject({
                event: 'device_update_processed',
                source: 'device_update',
                deviceId: 'dev1',
                reasonCode: 'control_state_changed',
                observedControlStateChanged: true,
                changeCount: 1,
                binaryCapabilityId: 'onoff',
                rawBinaryObserved: true,
                rawBinaryValue: false,
                previousCurrentOn: true,
                nextCurrentOn: false,
            });
        });

        it('reads chargers alongside tracked cars on a step report while skipping unrelated heaters', async () => {
            const charger = (connected: boolean) => homeyDevice({ id: 'ev', name: 'Charger', class: 'evcharger' }, {
                evcharger_charging: setable(connected),
                evcharger_charging_state: connected ? 'plugged_in_charging' : 'plugged_out',
                measure_power: connected ? 7200 : 0,
            }, stampedNow(connected ? BASELINE_OFFSET_MS : 0));
            const devices = new Map<string, HomeyDeviceLike>([
                ['ev', charger(true)],
                ['car', homeyDevice({ id: 'car', name: 'Car', class: 'car' }, {
                    ev_charging_state: 'plugged_out',
                }, stampedNow())],
                ...['a', 'b'].map((id) => [id, homeyDevice({ id, name: id, class: 'heater' }, {
                    measure_power: 800, onoff: true,
                }, stampedNow())] as const),
            ]);
            const reads: string[] = [];
            mockApiGet.mockImplementation(async (path: string) => {
                const id = path.match(/^manager\/devices\/device\/(\w+)$/)?.[1];
                if (!id) return Object.fromEntries(devices);
                reads.push(id);
                return devices.get(id);
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            devices.set('ev', charger(false));
            await deviceManager.refreshSnapshot({
                targetedRefresh: true, reportedDeviceIds: ['a'], meterDeviceIds: [],
            });
            expect(reads.sort()).toEqual(['a', 'car', 'ev']);
            expect(deviceManager.getSnapshotByDeviceId('ev')?.evChargingState).toBe('plugged_out');
        });

        it('limits a report to its view and pending writes, widening failed reports by id', async () => {
            const devices = Object.fromEntries(['a', 'b', 'c'].map((id) => [id, homeyDevice(
                { id, name: id, class: 'heater' }, { measure_power: 800, onoff: false }, stampedNow(BASELINE_OFFSET_MS),
            )]));
            const reads: string[] = [];
            const failed = new Set<string>();
            mockApiGet.mockImplementation(async (path: string) => {
                const id = path.match(/^manager\/devices\/device\/(\w+)$/)?.[1];
                if (!id) return devices;
                reads.push(id);
                if (failed.has(id)) throw new Error('timeout');
                return devices[id];
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const report = async (id: string, writtenDevicesOnly = false) => {
                reads.length = 0;
                await deviceManager.refreshSnapshot({
                    targetedRefresh: true, reportedDeviceIds: [id], writtenDevicesOnly, meterDeviceIds: [],
                });
                return reads.sort();
            };
            expect(await report('a')).toEqual(['a']);
            expect(deviceManager.getSnapshot().map(snapshotDeviceId).sort()).toEqual(['a', 'b', 'c']);
            await deviceManager.setCapability('b', 'onoff', true);
            expect(await report('a')).toEqual(['a']);
            expect(deviceManager.hasCommandAwaitingRead()).toBe(true);
            failed.add('b');
            expect(await report('a', true)).toEqual(['a', 'b']);
            failed.clear();
            expect(await report('a', true)).toEqual(['a', 'b']);
            expect(deviceManager.hasCommandAwaitingRead()).toBe(false);
            expect(await report('a', true)).toEqual(['a', 'b', 'c']);
            expect(await report('missing')).toEqual(['a', 'b', 'c']);
            failed.add('a');
            mockApiGet.mockClear();
            expect(await report('a')).toEqual(['a', 'a', 'b', 'c']);
            expect(mockApiGet).not.toHaveBeenCalledWith('manager/devices/device');
        });

        it('a written-devices refresh reads only the devices PELS wrote and keeps the rest', async () => {
            const devices = {
                dev1: homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                    measure_power: 1000, onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
                dev2: homeyDevice({ id: 'dev2', name: 'Heater 2', class: 'heater' }, {
                    measure_power: 800, onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
                dev3: homeyDevice({ id: 'dev3', name: 'Heater 3', class: 'heater' }, {
                    measure_power: 600, onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            };
            mockApiGet.mockImplementation(async (path: string) => {
                const id = path.match(/^manager\/devices\/device\/(dev\d)$/)?.[1];
                return id ? devices[id as keyof typeof devices] : devices;
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.setCapability('dev1', 'onoff', true);

            mockApiGet.mockClear();
            await deviceManager.refreshSnapshot({ targetedRefresh: true, writtenDevicesOnly: true, meterDeviceIds: [] });

            const reads = mockApiGet.mock.calls.map(([path]) => path).filter((path) => /devices\/device\/dev/.test(path));
            expect(reads).toEqual(['manager/devices/device/dev1']);
            expect(deviceManager.getSnapshot().map(snapshotDeviceId).sort()).toEqual(['dev1', 'dev2', 'dev3']);

            // Nothing written since: the same request reads every device.
            mockApiGet.mockClear();
            await deviceManager.refreshSnapshot({ targetedRefresh: true, writtenDevicesOnly: true, meterDeviceIds: [] });
            const allReads = mockApiGet.mock.calls.map(([path]) => path).filter((path) => /devices\/device\/dev/.test(path));
            expect(allReads.sort()).toEqual([
                'manager/devices/device/dev1', 'manager/devices/device/dev2', 'manager/devices/device/dev3',
            ]);
        });

        it('route refresh skips a cold snapshot instead of fetching an inventory', async () => {
            await deviceManager.init();
            mockApiGet.mockClear();
            await deviceManager.refreshRouteViews(new Set(['dev1']));
            expect(mockApiGet).not.toHaveBeenCalled();
            expect(deviceManager.getSnapshot()).toEqual([]);
        });

        it('route refresh keeps an unrelated realtime admission made while fetching', async () => {
            const dev1 = homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                measure_power: 1000, onoff: false,
            }, stampedNow(BASELINE_OFFSET_MS));
            const dev2 = homeyDevice({ id: 'dev2', name: 'Heater 2', class: 'heater' }, {
                measure_power: 800, onoff: true,
            }, stampedNow(BASELINE_OFFSET_MS));
            mockApiGet.mockResolvedValue({ dev1 });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            let releaseRead: () => void = () => undefined;
            const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
            mockApiGet.mockImplementation(async () => { await gate; return dev1; });
            mockApiGet.mockClear();
            const refresh = deviceManager.refreshRouteViews(new Set(['dev1']));
            await vi.waitFor(() => expect(mockApiGet).toHaveBeenCalledWith('manager/devices/device/dev1'));
            emitDeviceUpdate(dev2);
            const admitted = deviceManager.getSnapshotByDeviceId('dev2');
            expect(admitted).toBeDefined();
            releaseRead();
            await refresh;
            expect(deviceManager.getSnapshotByDeviceId('dev2')).toBe(admitted);
        });

        it('route refresh reads only affected devices and leaves other observations and confirmations untouched', async () => {
            const devices = {
                dev1: homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                    measure_power: 1000, onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
                dev2: homeyDevice({ id: 'dev2', name: 'Heater 2', class: 'heater' }, {
                    measure_power: 800, onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
            };
            mockApiGet.mockImplementation(async (path: string) => {
                const id = path.match(/^manager\/devices\/device\/(dev\d)$/)?.[1];
                return id ? devices[id as keyof typeof devices] : devices;
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.setCapability('dev2', 'onoff', true);
            const previous = deviceManager.getSnapshotByDeviceId('dev2');
            const previousDebug = deviceManager.getDebugObservedSources('dev2');
            const changed = vi.fn();
            const refreshed = vi.fn();
            onObservedState(deviceManager, changed);
            onObservedStateRefresh(deviceManager, refreshed);
            mockApiGet.mockClear();
            mockGetLiveReport.mockClear();
            await deviceManager.refreshRouteViews(new Set(['dev1']));
            expect(mockApiGet.mock.calls.map(([path]) => path)).toEqual(['manager/devices/device/dev1']);
            expect(mockGetLiveReport).not.toHaveBeenCalled();
            expect(deviceManager.getSnapshotByDeviceId('dev2')).toBe(previous);
            expect(deviceManager.getDebugObservedSources('dev2')).toEqual(previousDebug);
            expect(changed).toHaveBeenCalledTimes(1);
            expect(changed).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev1' }));
            expect(refreshed).not.toHaveBeenCalled();
            expect(deviceManager.hasCommandAwaitingRead()).toBe(true);
        });

        it('route refresh admits and removes a read view without reviving other cached devices', async () => {
            const stable = homeyDevice({ id: 'dev2', name: 'Heater 2', class: 'heater' }, {
                measure_power: 800, onoff: false,
            }, stampedNow(BASELINE_OFFSET_MS));
            const raw = homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                measure_power: 1000,
            }, stampedNow(BASELINE_OFFSET_MS));
            let affected = raw;
            mockApiGet.mockImplementation(async (path: string) => {
                if (path === 'manager/devices/device/dev1') return affected;
                if (path === 'manager/devices/device/dev2') return stable;
                return { dev1: affected, dev2: stable };
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            expect(deviceManager.getSnapshotByDeviceId('dev1')).toBeUndefined();
            affected = homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                measure_power: 1000, onoff: true,
            }, stampedNow());
            const changed = vi.fn();
            onObservedState(deviceManager, changed);
            await deviceManager.refreshRouteViews(new Set(['dev1']));
            expect(deviceManager.getSnapshotByDeviceId('dev1')?.binaryControl?.on).toBe(true);
            affected = raw;
            await deviceManager.refreshRouteViews(new Set(['dev1']));
            expect(deviceManager.getSnapshotByDeviceId('dev1')).toBeUndefined();
            expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'dev1', removed: true }));
            expect(deviceManager.getSnapshotByDeviceId('dev2')).toBeDefined();
        });

        it('route refresh leaves a grace-expired unrelated device out of the snapshot', async () => {
            vi.useFakeTimers();
            try {
                const devices = {
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                        measure_power: 1000, onoff: false,
                    }, stampedNow(BASELINE_OFFSET_MS)),
                    dev2: homeyDevice({ id: 'dev2', name: 'Unreachable', class: 'heater' }, {
                        measure_power: 800, onoff: false,
                    }, stampedNow(BASELINE_OFFSET_MS)),
                };
                mockApiGet.mockResolvedValue(devices);
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshotByDeviceId('dev2')).toBeDefined();
                mockApiGet.mockImplementation(async (path: string) => {
                    if (path === 'manager/devices/device/dev2') throw new Error('unreachable');
                    return path === 'manager/devices/device/dev1' ? devices.dev1 : devices;
                });
                for (let pass = 0; pass < 3; pass++) {
                    vi.setSystemTime(new Date(Date.now() + 5 * 60_000));
                    await deviceManager.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });
                }
                expect(deviceManager.getSnapshotByDeviceId('dev2')).toBeUndefined();
                mockApiGet.mockClear();
                await deviceManager.refreshRouteViews(new Set(['dev1']));
                expect(mockApiGet.mock.calls.map(([path]) => path)).toEqual(['manager/devices/device/dev1']);
                expect(deviceManager.getSnapshotByDeviceId('dev2')).toBeUndefined();
            } finally {
                vi.useRealTimers();
            }
        });

        it('route refresh dispatches all removals even if a subscriber throws after commit', async () => {
            const devices = {
                dev1: homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                    measure_power: 1000, onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
                dev2: homeyDevice({ id: 'dev2', name: 'Heater 2', class: 'heater' }, {
                    measure_power: 800, onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
            };
            mockApiGet.mockResolvedValue(devices);
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const observed = vi.fn();
            onObservedState(deviceManager, observed);
            onObservedState(deviceManager, (event) => {
                if (event.deviceId === 'dev1') throw new Error('subscriber failed');
            });
            mockApiGet.mockImplementation(async (path: string) => {
                const id = path.endsWith('dev1') ? 'dev1' : 'dev2';
                return homeyDevice({ id, name: id, class: 'heater' }, { measure_power: 1000 }, stampedNow());
            });
            await expect(deviceManager.refreshRouteViews(new Set(['dev1', 'dev2']))).rejects.toThrow('subscriber failed');
            expect(deviceManager.getSnapshot()).toEqual([]);
            expect(observed).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev1', removed: true }));
            expect(observed).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev2', removed: true }));
        });

        it('route refresh read failure requires rollback if a pending full read already committed', async () => {
            const dev1 = homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                measure_power: 1000, onoff: false,
            }, stampedNow(BASELINE_OFFSET_MS));
            mockApiGet.mockResolvedValue({ dev1 });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            let releaseRead: () => void = () => undefined;
            const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
            mockApiGet.mockImplementation(async (path: string) => {
                if (path === 'manager/devices/device/dev1') throw new Error('by-id failed');
                await readGate;
                return { dev1 };
            });
            mockApiGet.mockClear();
            const pending = deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await vi.waitFor(() => expect(mockApiGet).toHaveBeenCalledWith('manager/devices/device'));
            const route = deviceManager.refreshRouteViews(new Set(['dev1']));
            const failure = route.catch((error: unknown) => error);
            releaseRead();
            await pending;
            const error = await failure;
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(RouteViewReadFailedError);
        });

        it('route refresh reads the assigned power socket and does not re-stamp a cached reading on failure', async () => {
            deviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
                settings: { isManaged: (id) => id === 'heater', isControllable: (id) => id === 'heater' },
            }, undefined, {
                externalPower: {
                    settings: {
                        devicePowerSources: { heater: 'socket' }, managedDevices: { heater: true },
                        isMeteringSocketReserved: () => false, isMainFusePhaseMeter: () => false,
                    },
                    resolveHome: () => 'main',
                },
            });
            const heater = homeyDevice({ id: 'heater', name: 'Heater', class: 'other' }, {
                onoff: setable(true), measure_power: 5,
            }, stampedNow(BASELINE_OFFSET_MS));
            const socket = homeyDevice({ id: 'socket', name: 'Socket', class: 'socket' }, {
                onoff: setable(true), measure_power: 1800,
            }, stampedNow(BASELINE_OFFSET_MS));
            mockApiGet.mockResolvedValue({ heater, socket });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const before = deviceManager.getSnapshotByDeviceId('heater');
            expect(before?.measuredPowerKw).toBe(1.8);
            mockApiGet.mockClear();
            mockApiGet.mockImplementation(async (path: string) => {
                if (path.endsWith('/heater')) return heater;
                throw new Error('socket unreachable');
            });
            await expect(deviceManager.refreshRouteViews(new Set(['heater'])))
                .rejects.toMatchObject({ needsInventoryRefresh: true });
            expect(mockApiGet.mock.calls.map(([path]) => path).sort()).toEqual([
                'manager/devices/device/heater', 'manager/devices/device/socket',
            ]);
            expect(deviceManager.getSnapshotByDeviceId('heater')).toBe(before);

            // A full membership refresh has now established that the socket
            // was removed. The retained setting must not veto this route.
            mockApiGet.mockResolvedValue({ heater });
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            mockApiGet.mockClear();
            mockApiGet.mockImplementation(async (path: string) => {
                if (path.endsWith('/heater')) return heater;
                throw new Error('socket no longer exists');
            });
            await deviceManager.refreshRouteViews(new Set(['heater']));
            expect(mockApiGet.mock.calls.map(([path]) => path)).toEqual(['manager/devices/device/heater']);
            expect(deviceManager.getSnapshotByDeviceId('heater')?.externalPowerSocket).toMatchObject({ kind: 'unavailable' });
        });

        it('route refresh throws without fetching the full inventory when all affected reads fail', async () => {
            const dev1 = homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                measure_power: 1000, onoff: false,
            }, stampedNow(BASELINE_OFFSET_MS));
            mockApiGet.mockResolvedValue({ dev1 });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const previous = deviceManager.getSnapshot();
            const changed = vi.fn();
            onObservedState(deviceManager, changed);
            mockApiGet.mockClear();
            mockApiGet.mockRejectedValue(new Error('by-id read failed'));
            await expect(deviceManager.refreshRouteViews(new Set(['dev1']))).rejects.toThrow('Device read failed');
            expect(mockApiGet.mock.calls.map(([path]) => path)).toEqual(['manager/devices/device/dev1']);
            expect(deviceManager.getSnapshot()).toBe(previous);
            expect(changed).not.toHaveBeenCalled();
        });

        it('a written-devices refresh reads a written device again when its read failed', async () => {
            const devices = {
                dev1: homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                    measure_power: 1000, onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
                dev2: homeyDevice({ id: 'dev2', name: 'Heater 2', class: 'heater' }, {
                    measure_power: 800, onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
                dev3: homeyDevice({ id: 'dev3', name: 'Heater 3', class: 'heater' }, {
                    measure_power: 600, onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            };
            let failDev1 = false;
            mockApiGet.mockImplementation(async (path: string) => {
                const id = path.match(/^manager\/devices\/device\/(dev\d)$/)?.[1];
                if (id === 'dev1' && failDev1) throw new Error('timeout');
                return id ? devices[id as keyof typeof devices] : devices;
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.setCapability('dev1', 'onoff', true);
            await deviceManager.setCapability('dev2', 'onoff', true);

            failDev1 = true;
            await deviceManager.refreshSnapshot({ targetedRefresh: true, writtenDevicesOnly: true, meterDeviceIds: [] });

            failDev1 = false;
            mockApiGet.mockClear();
            await deviceManager.refreshSnapshot({ targetedRefresh: true, writtenDevicesOnly: true, meterDeviceIds: [] });
            const reads = mockApiGet.mock.calls.map(([path]) => path).filter((path) => /devices\/device\/dev/.test(path));
            expect(reads).toEqual(['manager/devices/device/dev1']);
        });

        it('a written-devices refresh reads every device after a command a Flow card carries out', async () => {
            const profile = { steps: [{ id: 'Low', planningPowerW: 1250 }, { id: 'Max', planningPowerW: 3000 }] };
            const trigger = vi.fn().mockResolvedValue(undefined);
            const transport = createTestDeviceTransport(homeyMock, loggerMock, {
                settings: { getDeviceControlProfile: (deviceId: string) => (deviceId === 'flow1' ? profile : undefined) },
                nativeWiring: { steppedLoadFlowSetup: () => 'ready' },
            }, undefined, { getFlowTriggerCard: () => ({ trigger }) });
            const devices = {
                dev1: homeyDevice({ id: 'dev1', name: 'Heater 1', class: 'heater' }, {
                    measure_power: 1000, onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
                flow1: homeyDevice({ id: 'flow1', name: 'Water heater', class: 'heater' }, {
                    measure_power: 1250, onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
                dev3: homeyDevice({ id: 'dev3', name: 'Heater 3', class: 'heater' }, {
                    measure_power: 600, onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            };
            mockApiGet.mockImplementation(async (path: string) => {
                const id = path.match(/^manager\/devices\/device\/(\w+)$/)?.[1];
                return id ? devices[id as keyof typeof devices] : devices;
            });
            await transport.init();
            await transport.refreshSnapshot({ meterDeviceIds: [] });
            await transport.setCapability('dev1', 'onoff', true);
            await expect(transport.requestSteppedLoadStep({
                deviceId: 'flow1', profile, desiredStepId: 'Max', planningPowerW: 3000, planningCurrentA: 0,
            })).resolves.toMatchObject({ requested: true, transport: 'flow' });

            mockApiGet.mockClear();
            await transport.refreshSnapshot({ targetedRefresh: true, reportedDeviceIds: ['flow1'], meterDeviceIds: [] });
            const early = mockApiGet.mock.calls.map(([path]) => path).filter((path) => /devices\/device\/\w/.test(path));
            expect(early).toEqual(['manager/devices/device/flow1']);
            expect(transport.hasCommandAwaitingRead()).toBe(true);

            mockApiGet.mockClear();
            await transport.refreshSnapshot({ targetedRefresh: true, writtenDevicesOnly: true, meterDeviceIds: [] });
            const reads = mockApiGet.mock.calls.map(([path]) => path).filter((path) => /devices\/device\/\w/.test(path));
            expect(reads.sort()).toEqual([
                'manager/devices/device/dev1', 'manager/devices/device/dev3', 'manager/devices/device/flow1',
            ]);
        });

        it('publishes the observed realtime confirmation of a local onoff write', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            await deviceManager.setCapability('dev1', 'onoff', true);

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: true,
            }, stampedNow()));

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
            }));
            expect(realtimeListener).toHaveBeenCalledOnce();
        });

        it('publishes the observed realtime confirmation before the local write resolves', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: false,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            let resolveWrite: (() => void) | undefined;
            mockApiPut.mockImplementationOnce(() => new Promise<void>((resolve) => {
                resolveWrite = resolve;
            }));

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            const setCapabilityPromise = deviceManager.setCapability('dev1', 'onoff', true);

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: true,
            }, stampedNow()));

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
            }));
            expect(realtimeListener).toHaveBeenCalledOnce();

            resolveWrite?.();
            await setCapabilityPromise;
        });

        it('does not fabricate drift when an accepted write has not changed observed state', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const liveStateListener = vi.fn();
            const realtimeListener = vi.fn();
            onObservedState(deviceManager, liveStateListener);
            onObservedControlState(deviceManager, realtimeListener);

            await deviceManager.setCapability('dev1', 'onoff', false);

            // Contradictory device.update (fight-back from device) — first observation decides
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: true,
            }, stampedNow()));

            expect(realtimeListener).not.toHaveBeenCalled();
            // The accepted write publishes unchanged observer truth once. The
            // equal device.update adds no second control-state transition.
            expect(liveStateListener).toHaveBeenCalledOnce();
            expect(liveStateListener.mock.calls[0][0]).toEqual(expect.objectContaining({
                source: 'realtime_capability',
                deviceId: 'dev1',
            }));
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
            }));
        });

        it('keeps equal realtime control truth quiet after an accepted write', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.setCapability('dev1', 'onoff', false);

            const currentOnAtReconcile: unknown[] = [];
            const liveStateListener = vi.fn();
            const realtimeListener = vi.fn(() => {
                currentOnAtReconcile.push(deviceManager.getSnapshot()[0]?.binaryControl?.on);
            });
            onObservedState(deviceManager, liveStateListener);
            onObservedControlState(deviceManager, realtimeListener);

            await emitCapability('dev1', 'onoff', true);

            expect(realtimeListener).not.toHaveBeenCalled();
            expect(liveStateListener).not.toHaveBeenCalled();
            expect(currentOnAtReconcile).toEqual([]);
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
            }));
        });

        it('publishes a matching realtime onoff confirmation as observed truth', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.setCapability('dev1', 'onoff', false);

            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            await emitCapability('dev1', 'onoff', false);

            expect(realtimeListener).toHaveBeenCalledOnce();
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
            }));
        });

        it('after the settle window, a device.update that drops the onoff capability revokes binary status (capability presence is the source of truth — no latch)', async () => {
            vi.useFakeTimers();
            try {
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Thermostat', class: 'thermostat' }, {
                        onoff: true,
                        target_temperature: { value: 20, units: '°C', min: 5, max: 40, step: 0.5 },
                        measure_temperature: celsius(20),
                        measure_power: 360,
                    }, stampedNow()),
                });

                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', false);
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: true } }));

                await vi.advanceTimersByTimeAsync(90_000);
                expect(realtimeListener).not.toHaveBeenCalled();

                emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Thermostat', class: 'thermostat' }, {
                    target_temperature: { value: 21, units: '°C', min: 5, max: 40, step: 0.5 },
                    measure_temperature: celsius(20),
                    measure_power: 360,
                }, stampedNow()));

                // After the settle window expires the held off-state is released.
                // This update omits the `onoff` capability, so the control capability
                // is absent THIS cycle: capability presence is the source of truth for
                // binary status, so the device is no longer binary (the prior off-state
                // is NOT latched present). The reconcile fires once for the target change.
                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({
                    deviceId: 'dev1',
                    changes: [
                        { capabilityId: 'target_temperature', previousValue: '20°C', nextValue: '21°C' },
                    ],
                }));
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    // Binary status revoked: no control capability this cycle → non-binary.
                    binaryControl: undefined,
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 21 })],
                }));
            } finally {
                vi.useRealTimers();
            }
        });

        it('first confirming device.update settles the window; subsequent fight-back triggers normal reconcile', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            await deviceManager.setCapability('dev1', 'onoff', false);

            // First update confirms the local write — settle window closes
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: false,
            }, stampedNow()));
            expect(realtimeListener).toHaveBeenCalledOnce();
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: false } }));

            // Second update fights back — settle window is gone, treated as normal drift
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: true,
            }, stampedNow(1000)));

            expect(realtimeListener).toHaveBeenCalledTimes(2);
            expect(realtimeListener).toHaveBeenLastCalledWith(expect.objectContaining({
                deviceId: 'dev1',
                changes: [expect.objectContaining({ capabilityId: 'onoff', previousValue: 'off', nextValue: 'on' })],
            }));
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: true } }));
        });

        it('first contradictory device.update triggers drift; subsequent observations are normal', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            await deviceManager.setCapability('dev1', 'onoff', false);

            // First observation is contradictory — drift emitted immediately, window closed
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: true,
            }, stampedNow()));

            expect(realtimeListener).not.toHaveBeenCalled();
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
            }));
        });

        it('drops a pending binary settle window when the device disappears before expiry', async () => {
            vi.useFakeTimers();
            try {
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        onoff: true,
                    }, stampedNow()),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', false);
                // The next refresh lists the home's devices without this one.
                mockApiGet.mockResolvedValue({
                    dev2: homeyDevice({ id: 'dev2', name: 'Lamp socket', class: 'socket' }, {
                        measure_power: 20,
                        onoff: true,
                    }, stampedNow()),
                });
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshot().map(snapshotDeviceId)).toEqual(['dev2']);

                await vi.advanceTimersByTimeAsync(90_000);

                expect(realtimeListener).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        });

        it('drops a pending binary settle window when a device.update removes the device before expiry', async () => {
            vi.useFakeTimers();
            try {
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        onoff: true,
                    }, stampedNow()),
                });

                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', false);
                emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, stampedNow()));

                await vi.advanceTimersByTimeAsync(90_000);

                expect(deviceManager.getSnapshot()).toEqual([]);
                expect(realtimeListener).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        });

        describe('binary settle — first observation decides', () => {
            // The baseline read is stamped a minute back; a device.update is
            // stamped when it is built, so it is the newer read.
            const heaterDevice = (on: boolean, offsetMs = 0) => homeyDevice(
                { id: 'dev1', name: 'Heater', class: 'heater' },
                { measure_power: 1000, onoff: on },
                stampedNow(offsetMs),
            );
            const heaterOnDevice = (offsetMs?: number) => heaterDevice(true, offsetMs);
            const heaterOffDevice = (offsetMs?: number) => heaterDevice(false, offsetMs);

            it('pending off write + capability event off => settles immediately', async () => {
                mockApiGet.mockResolvedValue({ dev1: heaterOnDevice(BASELINE_OFFSET_MS) });
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', false);
                await emitCapability('dev1', 'onoff', false);

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: false } }));
            });

            it('pending off write + capability event on => drift immediately', async () => {
                mockApiGet.mockResolvedValue({ dev1: heaterOnDevice(BASELINE_OFFSET_MS) });
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', false);
                await emitCapability('dev1', 'onoff', true);

                expect(realtimeListener).not.toHaveBeenCalled();
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: true } }));
            });

            it('pending off write + device.update with off => settles immediately', async () => {
                mockApiGet.mockResolvedValue({ dev1: heaterOnDevice(BASELINE_OFFSET_MS) });
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', false);
                emitDeviceUpdate(heaterOffDevice());

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: false } }));
            });

            it('pending off write + device.update with on => drift immediately', async () => {
                mockApiGet.mockResolvedValue({ dev1: heaterOnDevice(BASELINE_OFFSET_MS) });
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', false);
                emitDeviceUpdate(heaterOnDevice());

                expect(realtimeListener).not.toHaveBeenCalled();
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: true } }));
            });

            it('pending on write + capability event on => settles immediately', async () => {
                mockApiGet.mockResolvedValue({ dev1: heaterOffDevice(BASELINE_OFFSET_MS) });
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', true);
                await emitCapability('dev1', 'onoff', true);

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: true } }));
            });

            it('pending on write + capability event off => drift immediately', async () => {
                mockApiGet.mockResolvedValue({ dev1: heaterOffDevice(BASELINE_OFFSET_MS) });
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', true);
                await emitCapability('dev1', 'onoff', false);

                expect(realtimeListener).not.toHaveBeenCalled();
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: false } }));
            });

            it('observes EV command acceptance from the raw capability while state remains paused', async () => {
                vi.useFakeTimers();
                try {
                    const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                    await evDeviceManager.init();
                    mockApiGet.mockResolvedValue({
                        ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_paused',
                            measure_power: 0,
                        }, '2026-04-01T12:00:00.000Z'),
                    });
                    await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const realtimeListener = vi.fn();
                    onObservedControlState(evDeviceManager, realtimeListener);

                    await evDeviceManager.setCapability('ev1', 'evcharger_charging', true);
                    await emitCapability('ev1', 'evcharger_charging', true);

                    expect(realtimeListener).toHaveBeenCalledOnce();
                    expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                        binaryControl: { on: true },
                        evCharging: true,
                        evChargingState: 'plugged_in_paused',
                        binaryControlObservation: expect.objectContaining({
                            observedValue: true,
                            observedCapabilityIds: ['evcharger_charging'],
                        }),
                    }));

                    evDeviceManager.destroy();
                } finally {
                    vi.useRealTimers();
                }
            });

            it('emits a raw EV control-axis ON transition while session state remains paused', async () => {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                mockApiGet.mockResolvedValue({
                    getHomeyEnergyMeterSelection: () => ({ state: 'unavailable' as const }),
                    ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: 'plugged_in_paused',
                        measure_power: 0,
                    }, '2026-04-01T12:00:00.000Z'),
                });
                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(evDeviceManager, realtimeListener);

                await emitCapability('ev1', 'evcharger_charging', true);

                expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({
                    deviceId: 'ev1',
                    changes: [{
                        capabilityId: 'evcharger_charging',
                        observedCapabilityId: 'evcharger_charging',
                        previousValue: 'off',
                        nextValue: 'on',
                    }],
                }));
                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: true },
                    evCharging: true,
                    evChargingState: 'plugged_in_paused',
                }));
                evDeviceManager.destroy();
            });

            it('prefers bundled raw EV axis changes over simultaneous non-charging state changes', async () => {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                const evDevice = (charging: boolean, state: string, offsetMs: number) => ({ ...HOMEY_DEVICE_FIELDS,
                    getHomeyEnergyMeterSelection: () => ({ state: 'unavailable' as const }),
                    id: 'ev1',
                    name: 'Easee',
                    class: 'evcharger',
                    capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
                    capabilitiesObj: capabilityReadings({
                        evcharger_charging: setable(charging),
                        evcharger_charging_state: { value: state, lastUpdated: '2026-04-01T12:00:00.000Z' },
                        measure_power: 0,
                    }, stampedNow(offsetMs)),
                });
                mockApiGet.mockResolvedValue({ ev1: evDevice(true, 'plugged_in', BASELINE_OFFSET_MS) });
                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                // Full refresh treats session state as effective binary evidence;
                // seed the distinct raw control axis before exercising a bundled
                // update where both raw and state fields change.
                await emitCapability(
                    'ev1',
                    'evcharger_charging',
                    true,
                );
                const realtimeListener = vi.fn();
                onObservedControlState(evDeviceManager, realtimeListener);

                // Each raw axis report is stamped after the one before it.
                emitDeviceUpdate(evDevice(false, 'plugged_in_paused', 1_000));
                emitDeviceUpdate(evDevice(true, 'plugged_in', 2_000));

                expect(realtimeListener).toHaveBeenNthCalledWith(1, expect.objectContaining({
                    deviceId: 'ev1',
                    changes: [expect.objectContaining({
                        capabilityId: 'evcharger_charging',
                        observedCapabilityId: 'evcharger_charging',
                        previousValue: 'on',
                        nextValue: 'off',
                    })],
                }));
                expect(realtimeListener).toHaveBeenNthCalledWith(2, expect.objectContaining({
                    deviceId: 'ev1',
                    changes: [expect.objectContaining({
                        capabilityId: 'evcharger_charging',
                        observedCapabilityId: 'evcharger_charging',
                        previousValue: 'off',
                        nextValue: 'on',
                    })],
                }));
                evDeviceManager.destroy();
            });

            it('keeps EV charging-state changes separate from binary command drift', async () => {
                vi.useFakeTimers();
                try {
                    const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                    await evDeviceManager.init();
                    mockApiGet.mockResolvedValue({
                        ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_paused',
                            measure_power: 0,
                        }, '2026-04-01T12:00:00.000Z'),
                    });
                    await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const liveStateListener = vi.fn();
                    const realtimeListener = vi.fn();
                    onObservedState(evDeviceManager, liveStateListener);
                    onObservedControlState(evDeviceManager, realtimeListener);

                    await evDeviceManager.setCapability('ev1', 'evcharger_charging', true);
                    vi.setSystemTime(new Date('2026-04-01T12:00:01.000Z'));
                    await emitCapability('ev1', 'evcharger_charging_state', 'plugged_out');

                    expect(realtimeListener).not.toHaveBeenCalled();
                    expect(liveStateListener).toHaveBeenCalledTimes(2);
                    expect(liveStateListener.mock.calls[1][0]).toEqual(expect.objectContaining({
                        source: 'realtime_capability',
                        deviceId: 'ev1',
                        capabilityId: 'evcharger_charging_state',
                    }));
                    expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                        binaryControl: { on: false },
                        evChargingState: 'plugged_out',
                    }));

                    evDeviceManager.destroy();
                } finally {
                    vi.useRealTimers();
                }
            });

            it('pending binary write + no observation before timeout => timeout path runs, reconcile if state differs', async () => {
                vi.useFakeTimers();
                try {
                    mockApiGet.mockResolvedValue({ dev1: heaterOnDevice(BASELINE_OFFSET_MS) });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const realtimeListener = vi.fn();
                    onObservedControlState(deviceManager, realtimeListener);

                    // Accepted writes do not fabricate observed state.
                    await deviceManager.setCapability('dev1', 'onoff', false);
                    // No binary observations arrive
                await vi.advanceTimersByTimeAsync(90_000);

                    // Transport owns no timeout lifecycle; observer settlement does.
                    expect(realtimeListener).not.toHaveBeenCalled();
                    expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({ binaryControl: { on: true } }));
                } finally {
                    vi.useRealTimers();
                }
            });
        });

        it('preserves local onoff state after a successful binary write', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: false,
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
            }));

            await deviceManager.setCapability('dev1', 'onoff', true);

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
            }));
            expect(deviceManager.getDebugObservedSources('dev1')?.localWrites.onoff).toEqual(expect.objectContaining({
                path: 'local_write',
                capabilityId: 'onoff',
                value: true,
                snapshot: expect.objectContaining({
                    id: 'dev1',
                    binaryControl: { on: false },
                }),
            }));
        });

        it('keeps a target write pending until realtime confirmation arrives', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    measure_temperature: celsius(21),
                    target_temperature: celsius(22),
                    onoff: true,
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getSnapshot()[0]?.targets[0]).toEqual(expect.objectContaining({
                id: 'target_temperature',
                value: 22,
            }));

            await deviceManager.setCapability('dev1', 'target_temperature', 18);

            expect(deviceManager.getSnapshot()[0]?.targets[0]).toEqual(expect.objectContaining({
                id: 'target_temperature',
                value: 22,
            }));
            expect(deviceManager.getDebugObservedSources('dev1')?.localWrites.target_temperature).toEqual(
                expect.objectContaining({
                    path: 'local_write',
                    capabilityId: 'target_temperature',
                    value: 18,
                }),
            );
        });

        it('admits only the exact target_temperature capability', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Multi-zone Heater', class: 'heater' }, {
                    measure_power: { value: 1000, lastUpdated: stampedNow() },
                    measure_temperature: { value: 21, units: '\u00B0C', lastUpdated: stampedNow() },
                    target_temperature: { value: 22, units: '\u00B0C', lastUpdated: stampedNow() },
                    'target_temperature.zone1': celsius(20),
                    onoff: { value: true, lastUpdated: stampedNow() },
                }),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            const snap = deviceManager.getSnapshot()[0] as TransportDeviceSnapshot | undefined;
            expect(snap?.targets).toHaveLength(1);
            expect(snap?.targets[0]).toEqual(expect.objectContaining({ id: 'target_temperature', value: 22 }));
            expect(snap?.temperature?.target.id).toBe('target_temperature');
        });

        it('does not change observed onoff state after an accepted binary write', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: false,
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            await deviceManager.setCapability('dev1', 'onoff', true);

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
            }));
        });

        it('omits a binary-only device on a missing control read despite an accepted local off write', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, '2026-06-03T06:00:00.000Z'),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            await deviceManager.setCapability('dev1', 'onoff', false);

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
                binaryControlObservation: expect.objectContaining({
                    observedValue: true,
                }),
            }));

            mockApiGet.mockResolvedValue({
                dev1: homeyDevice(
                    { id: 'dev1', name: 'Heater', class: 'heater', capabilities: ['measure_power', 'onoff'] },
                    { measure_power: 1000 },
                    '2026-06-03T06:05:00.000Z',
                ),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getSnapshot()).toEqual([]);
            expect(deviceManager.canTurnOnDevice('dev1')).toBe(false);
            expect(deviceManager.getBinarySettleEvidenceByDeviceId('dev1')).toBeUndefined();
        });

        it('emits reconcile event when target temperature changes via device.update', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    measure_temperature: celsius(21),
                    target_temperature: celsius(20),
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                measure_temperature: celsius(21),
                target_temperature: celsius(18),
                onoff: true,
            }, stampedNow()));

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                targets: [expect.objectContaining({ id: 'target_temperature', value: 18 })],
            }));
            expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({
                deviceId: 'dev1',
                observationSeq: 2,
                observedAtMs: expect.any(Number),
                name: 'Heater',
                changes: [{
                    capabilityId: 'target_temperature',
                    previousValue: '20°C',
                    nextValue: '18°C',
                }],
            }));
        });

        it('applies target temperature from device.update and snapshot refresh uses latest API value', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    measure_temperature: celsius(21),
                    target_temperature: { value: 23, units: '°C', lastUpdated: '2026-03-12T19:22:37.776Z' },
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            // device.update changes target to 26.5
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                measure_temperature: celsius(21),
                target_temperature: celsius(26.5),
                onoff: true,
            }, stampedNow()));
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                targets: [expect.objectContaining({ id: 'target_temperature', value: 26.5 })],
            }));

            // Snapshot refresh returns the new target value
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    measure_temperature: celsius(21),
                    target_temperature: celsius(26.5),
                    onoff: true,
                }, stampedNow()),
            });

            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                targets: [expect.objectContaining({ id: 'target_temperature', value: 26.5 })],
            }));
        });

        it('keeps a newer report over a stale read that happens to match a subsequent write', async () => {
            vi.useFakeTimers();
            try {
                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        measure_temperature: celsius(21),
                        target_temperature: celsius(23),
                        onoff: true,
                    }, '2026-03-20T05:59:00.000Z'),
                });

                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    measure_temperature: celsius(21),
                    target_temperature: celsius(23),
                    onoff: true,
                }, stampedNow()));

                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                await deviceManager.setCapability('dev1', 'target_temperature', 16);

                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 0,
                        measure_temperature: celsius(21),
                        target_temperature: celsius(16),
                        onoff: true,
                    }, '2026-03-20T05:59:30.000Z'),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 23 })],
                }));
            } finally {
                vi.useRealTimers();
            }
        });

        it('keeps the observed target when a stale refresh cannot confirm a newer write', async () => {
            vi.useFakeTimers();
            try {
                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        measure_temperature: celsius(21),
                        target_temperature: celsius(23),
                        onoff: true,
                    }, '2026-03-20T05:59:00.000Z'),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    lastFreshDataMs: new Date('2026-03-20T05:59:00.000Z').getTime(),
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 23 })],
                }));

                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                await deviceManager.setCapability('dev1', 'target_temperature', 16);
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 23 })],
                }));

                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        measure_temperature: celsius(21),
                        target_temperature: celsius(23),
                        onoff: true,
                    }, '2026-03-20T05:59:30.000Z'),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    lastFreshDataMs: new Date('2026-03-20T05:59:30.000Z').getTime(),
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 23 })],
                }));
            } finally {
                vi.useRealTimers();
            }
        });

        it('accepts a dated device report confirming the newer target write', async () => {
            vi.useFakeTimers();
            try {
                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        measure_temperature: celsius(21),
                        target_temperature: celsius(23),
                        onoff: true,
                    }, '2026-03-20T05:59:00.000Z'),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 23 })],
                }));

                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                await deviceManager.setCapability('dev1', 'target_temperature', 16);
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 23 })],
                }));

                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        measure_temperature: celsius(21),
                        target_temperature: celsius(16),
                        onoff: true,
                    }, stampedNow()),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    targets: [expect.objectContaining({ id: 'target_temperature', value: 16 })],
                }));
            } finally {
                vi.useRealTimers();
            }
        });

        it('uses the latest tracked capability timestamp as the freshness baseline (not wall-clock)', async () => {
            vi.useFakeTimers();
            try {
                await deviceManager.init();
                vi.setSystemTime(new Date('2026-03-20T06:10:00.000Z'));
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        onoff: true,
                    }, '2026-03-20T05:59:00.000Z'),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    lastFreshDataMs: new Date('2026-03-20T05:59:00.000Z').getTime(),
                    lastUpdated: new Date('2026-03-20T05:59:00.000Z').getTime(),
                }));
            } finally {
                vi.useRealTimers();
            }
        });

        it('preserves fresher power observed from device.update across a stale snapshot refresh', async () => {
            vi.useFakeTimers();
            try {
                await deviceManager.init();
                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        onoff: true,
                    }, '2026-03-20T05:59:00.000Z'),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 2865,
                    onoff: true,
                }, stampedNow()));

                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    measuredPowerKw: 2.865,
                    lastFreshDataMs: new Date('2026-03-20T06:00:01.000Z').getTime(),
                }));

                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        onoff: true,
                    }, '2026-03-20T05:59:30.000Z'),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    measuredPowerKw: 2.865,
                    lastFreshDataMs: new Date('2026-03-20T06:00:01.000Z').getTime(),
                }));
                expect(deviceManager.getSnapshotByDeviceId('dev1')?.measuredPowerReading).toEqual({
                    kind: 'instantaneous', powerKw: 2.865,
                    observedAtMs: new Date('2026-03-20T06:00:01.000Z').getTime(),
                });
            } finally {
                vi.useRealTimers();
            }
        });

        it('applies target temperature change from device.update and emits reconcile', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    measure_temperature: celsius(21),
                    target_temperature: celsius(20),
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            // device.update with target changed from 20 to 18
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                measure_temperature: celsius(21),
                target_temperature: celsius(18),
                onoff: true,
            }, stampedNow()));

            // The target change is applied to the snapshot
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                targets: [expect.objectContaining({ id: 'target_temperature', value: 18 })],
            }));
            expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({
                deviceId: 'dev1',
                observationSeq: 2,
                observedAtMs: expect.any(Number),
                name: 'Heater',
                changes: [{
                    capabilityId: 'target_temperature',
                    previousValue: '20°C',
                    nextValue: '18°C',
                }],
            }));

            // Subsequent device.update with same value does not trigger reconcile
            realtimeListener.mockClear();
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                measure_temperature: celsius(21),
                target_temperature: celsius(18),
                onoff: true,
            }, stampedNow(1000)));

            expect(realtimeListener).not.toHaveBeenCalled();
        });

        it('updates local state on generic device.update events', async () => {
            // Seed a real timestamped onoff:true baseline so the injected
            // onoff:true below is genuinely a no-change.
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, '2026-03-20T05:59:00.000Z'),
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 2865,
                onoff: true,
            }, stampedNow()));

            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
                measuredPowerKw: 2.865,
                // Two readings are not yet a learned peak: the default stands.
                expectedPowerKw: 1,
            }));
            expect(realtimeListener).not.toHaveBeenCalled();
        });

        it('records device.update freshness before emitting reconcile', async () => {
            vi.useFakeTimers();
            try {
                await deviceManager.init();
                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        onoff: true,
                    }, '2026-03-20T05:59:00.000Z'),
                });

                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                const freshnessSeenAtEmit: Array<number | undefined> = [];
                onObservedControlState(deviceManager, () => {
                    freshnessSeenAtEmit.push(deviceManager.getSnapshot()[0]?.lastFreshDataMs);
                });

                vi.setSystemTime(new Date('2026-03-20T06:05:00.000Z'));
                emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: false,
                }, stampedNow()));

                expect(freshnessSeenAtEmit).toEqual([
                    new Date('2026-03-20T06:05:00.000Z').getTime(),
                ]);
            } finally {
                vi.useRealTimers();
            }
        });

        it('treats ev state-only device.update events as fresh observations', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: 'plugged_in',
                        measure_power: 0,
                    }, '2026-03-20T05:59:00.000Z'),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_paused',
                    measure_power: 0,
                }, stampedNow()));

                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: false },
                    evChargingState: 'plugged_in_paused',
                    lastFreshDataMs: new Date('2026-03-20T06:00:01.000Z').getTime(),
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('turns paused EV device.update payloads off and reconciles when evcharger_charging is false', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(true),
                    evcharger_charging_state: 'plugged_in_charging',
                    measure_power: 0,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(evDeviceManager, realtimeListener);

            emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                evcharger_charging: setable(false),
                evcharger_charging_state: 'plugged_in_paused',
                measure_power: 0,
            }, stampedNow()));

            expect(realtimeListener).toHaveBeenCalledOnce();
            expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({
                deviceId: 'ev1',
                changes: [expect.objectContaining({
                    capabilityId: 'evcharger_charging',
                    previousValue: 'on',
                    nextValue: 'off',
                })],
            }));
            expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
                evCharging: false,
                evChargingState: 'plugged_in_paused',
            }));

            evDeviceManager.destroy();
        });

        it('keeps binary command state unchanged when charging state changes to plugged_out', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_charging',
                    measure_power: 0,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(evDeviceManager, realtimeListener);

            await emitCapability('ev1', 'evcharger_charging_state', 'plugged_out');

            expect(realtimeListener).not.toHaveBeenCalled();
            expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
                evChargingState: 'plugged_out',
            }));

            evDeviceManager.destroy();
        });

        it('does not emit a binary reconcile when evcharger_charging_state stays within the same derived on-state', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in',
                    measure_power: 0,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(evDeviceManager, realtimeListener);

            await emitCapability('ev1', 'evcharger_charging_state', 'plugged_in_paused');

            expect(realtimeListener).not.toHaveBeenCalled();
            expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
                evChargingState: 'plugged_in_paused',
            }));

            evDeviceManager.destroy();
        });

        it('keeps EV state of charge valid across in-session charging-state changes', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_paused',
                            measure_battery: 51,
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-03-20T06:05:00.000Z'));
                await emitCapability('ev1', 'evcharger_charging_state', 'plugged_in_charging');

                // The sub-state change post-dates the SoC report by five minutes.
                // No disconnect was observed, so it is the same session and the
                // reading stands — there is no session anchor to move.
                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 51, observedAtMs: expect.any(Number) },
                    level: { kind: 'known', percent: 51, observedAtMs: expect.any(Number), carId: null },
                }));
                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge?.sessionStartedAtMs).toBeUndefined();

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('accepts a realtime EV state of charge reported on a connected charger', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: 'plugged_in_charging',
                        measure_power: 0,
                    }, '2026-03-20T06:00:00.000Z'),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-03-20T06:05:00.000Z'));
                await emitCapability('ev1', 'measure_battery', 52);

                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 52, observedAtMs: expect.any(Number) },
                    level: { kind: 'known', percent: 52, observedAtMs: expect.any(Number), carId: null },
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('emits observed state for device.update EV state of charge changes without a control-state change', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: 51,
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-03-20T06:05:00.000Z'));
                const liveStateListener = vi.fn();
                const reconcileListener = vi.fn();
                onObservedState(evDeviceManager, liveStateListener);
                onObservedControlState(evDeviceManager, reconcileListener);

                emitDeviceUpdate(homeyDevice(
                    {
                        id: 'ev1',
                        name: 'Easee',
                        class: 'evcharger',
                        capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                    },
                    {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: 'plugged_in_charging',
                        measure_battery: 52,
                        measure_power: 0,
                    },
                    '2026-03-20T06:05:00.000Z',
                ));

                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 52, observedAtMs: expect.any(Number) },
                    level: { kind: 'known', percent: 52, observedAtMs: expect.any(Number), carId: null },
                    capabilityId: 'measure_battery',
                }));
                expect(liveStateListener).toHaveBeenCalledOnce();
                expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                    source: 'device_update',
                    deviceId: 'ev1',
                    // The full device object re-reports the unchanged command axis.
                    observedCapabilityIds: ['evcharger_charging', 'measure_battery'],
                }));
                expect(reconcileListener).not.toHaveBeenCalled();

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('ignores realtime state of charge capability updates for non-EV devices', async () => {
            // A battery-powered radiator thermostat reports its own battery level.
            await deviceManager.init();
            await seedTransportDevices(deviceManager, [homeyDevice(
                { id: 'trv1', name: 'Radiator Thermostat', class: 'thermostat' },
                { target_temperature: celsius(21), measure_temperature: celsius(20), measure_battery: 80 },
                stampedNow(),
            )]);
            const snapshot = () => deviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe;
            expect(snapshot()?.id).toBe('trv1');

            await emitCapability('trv1', 'measure_battery', 48);

            expect(snapshot().stateOfCharge).toBeUndefined();
        });

        it('keeps a raw EV off observation when charging state reports charging', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_paused',
                    measure_power: 0,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(evDeviceManager, realtimeListener);

            await emitCapability('ev1', 'evcharger_charging_state', 'plugged_in_charging');

            expect(realtimeListener).not.toHaveBeenCalled();
            expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
                evCharging: false,
                evChargingState: 'plugged_in_charging',
            }));

            evDeviceManager.destroy();
        });

        it('preserves fresher ev charger state across a stale snapshot refresh', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: 'plugged_in',
                        measure_power: 0,
                    }, '2026-03-20T05:59:00.000Z'),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_paused',
                    measure_power: 0,
                }, stampedNow()));

                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: 'plugged_in',
                        measure_power: 0,
                    }, '2026-03-20T05:59:30.000Z'),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: false },
                    evChargingState: 'plugged_in_paused',
                    lastFreshDataMs: new Date('2026-03-20T06:00:01.000Z').getTime(),
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('preserves the preferred EV state of charge capability across a stale snapshot refresh', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery', 'measure_soc_level'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: { value: 50, lastUpdated: '2026-03-20T05:59:00.000Z' },
                            measure_soc_level: { value: 55, lastUpdated: '2026-03-20T05:59:00.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                await emitCapability('ev1', 'measure_battery', 61);
                await emitCapability('ev1', 'measure_soc_level', 72);

                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery', 'measure_soc_level'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: { value: 50, lastUpdated: '2026-03-20T05:59:30.000Z' },
                            measure_soc_level: { value: 55, lastUpdated: '2026-03-20T05:59:30.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 61, observedAtMs: expect.any(Number) },
                    capabilityId: 'measure_battery',
                    level: { kind: 'known', percent: 61, observedAtMs: expect.any(Number), carId: null },
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('preserves EV state of charge from device.update across a stale snapshot refresh', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: { value: 50, lastUpdated: '2026-03-20T05:59:00.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                emitDeviceUpdate(homeyDevice(
                    {
                        id: 'ev1',
                        name: 'Easee',
                        class: 'evcharger',
                        capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                    },
                    {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-03-20T06:00:00.000Z' },
                        measure_battery: 61,
                        measure_power: 0,
                    },
                    '2026-03-20T06:00:01.000Z',
                ));

                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: { value: 50, lastUpdated: '2026-03-20T05:59:30.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });
                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 61, observedAtMs: expect.any(Number) },
                    capabilityId: 'measure_battery',
                    level: { kind: 'known', percent: 61, observedAtMs: expect.any(Number), carId: null },
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('preserves non-measure-battery EV state of charge from device.update across a stale snapshot refresh', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_soc_level'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_soc_level: { value: 50, lastUpdated: '2026-03-20T05:59:00.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                emitDeviceUpdate(homeyDevice(
                    {
                        id: 'ev1',
                        name: 'Easee',
                        class: 'evcharger',
                        capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_soc_level'],
                    },
                    {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-03-20T06:00:00.000Z' },
                        measure_soc_level: 61,
                        measure_power: 0,
                    },
                    '2026-03-20T06:00:01.000Z',
                ));

                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_soc_level'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_soc_level: { value: 50, lastUpdated: '2026-03-20T05:59:30.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });
                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 61, observedAtMs: expect.any(Number) },
                    capabilityId: 'measure_soc_level',
                    level: { kind: 'known', percent: 61, observedAtMs: expect.any(Number), carId: null },
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('does not preserve EV state of charge when only derived status changes', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: 50,
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 50, observedAtMs: new Date('2026-03-20T06:00:00.000Z').getTime() },
                    level: { kind: 'known', percent: 50, observedAtMs: new Date('2026-03-20T06:00:00.000Z').getTime(), carId: null },
                }));

                // The level goes because the SESSION ended, not because time
                // passed: a level is retired by a plug-out and by nothing else.
                vi.setSystemTime(new Date('2026-03-20T06:45:00.000Z'));
                emitDeviceUpdate(homeyDevice(
                    {
                        id: 'ev1',
                        name: 'Easee',
                        class: 'evcharger',
                        capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                    },
                    {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: 'plugged_out',
                        measure_battery: { value: 50, lastUpdated: '2026-03-20T06:00:00.000Z' },
                        measure_power: 0,
                    },
                    '2026-03-20T06:44:00.000Z',
                ));
                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 50, observedAtMs: new Date('2026-03-20T06:00:00.000Z').getTime() },
                    level: { kind: 'unavailable', reasonCode: 'not_connected' },
                }));

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: { percent: 50, observedAtMs: new Date('2026-03-20T06:00:00.000Z').getTime() },
                    level: { kind: 'unavailable', reasonCode: 'not_connected' },
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('clears older retained EV state of charge observations for other SoC capabilities', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery', 'measure_soc_level'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: { value: 50, lastUpdated: '2026-03-20T05:59:00.000Z' },
                            measure_soc_level: { value: 55, lastUpdated: '2026-03-20T05:59:00.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                await emitCapability('ev1', 'measure_soc_level', 61);
                vi.setSystemTime(new Date('2026-03-20T06:00:02.000Z'));
                await emitCapability('ev1', 'measure_battery', 70);

                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery', 'measure_soc_level'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-03-20T06:00:00.000Z' },
                            measure_battery: 70,
                            measure_soc_level: { value: 55, lastUpdated: '2026-03-20T05:59:30.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:03.000Z',
                    ),
                });
                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: expect.objectContaining({ percent: 70 }),
                    capabilityId: 'measure_battery',
                }));

                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery', 'measure_soc_level'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: 70,
                            measure_soc_level: { value: 55, lastUpdated: '2026-03-20T05:59:30.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });
                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: expect.objectContaining({ percent: 70 }),
                    capabilityId: 'measure_battery',
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('clears retained EV state of charge after a native snapshot catches up', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: { value: 50, lastUpdated: '2026-03-20T05:59:00.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                await emitCapability('ev1', 'measure_battery', 61);

                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-03-20T06:00:00.000Z' },
                            measure_battery: 61,
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:02.000Z',
                    ),
                });
                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Easee',
                            class: 'evcharger',
                            capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'measure_battery'],
                        },
                        {
                            evcharger_charging: setable(false),
                            evcharger_charging_state: 'plugged_in_charging',
                            measure_battery: { value: 50, lastUpdated: '2026-03-20T05:59:30.000Z' },
                            measure_power: 0,
                        },
                        '2026-03-20T06:00:00.000Z',
                    ),
                });
                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect((evDeviceManager.getSnapshot()[0] as TargetDeviceSnapshot & StateOfChargeObservedProbe).stateOfCharge).toEqual(expect.objectContaining({
                    report: expect.objectContaining({ percent: 50 }),
                    capabilityId: 'measure_battery',
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('does not preserve synthesized ev state from device.update across snapshot refreshes', async () => {
            vi.useFakeTimers();
            try {
                const disconnectedReportedAt = new Date('2026-03-20T05:59:00.000Z').getTime();
                const connectedReportedAt = new Date('2026-03-20T06:00:02.000Z').getTime();
                const flowReportedCapabilities = {
                    evcharger_charging: { value: false, reportedAt: disconnectedReportedAt, source: 'flow' as const },
                    'alarm_generic.car_connected': {
                        value: false,
                        reportedAt: disconnectedReportedAt,
                        source: 'flow' as const,
                    },
                    pels_evcharger_resumable: {
                        value: false,
                        reportedAt: disconnectedReportedAt,
                        source: 'flow' as const,
                    },
                };
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
                  flowBacked: { getFlowReportedCapabilitiesForDevice: () => flowReportedCapabilities },
                });
                await evDeviceManager.init();

                vi.setSystemTime(new Date('2026-03-20T06:00:00.000Z'));
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice({ id: 'ev1', name: 'Zaptec', class: 'evcharger' }, {
                        measure_power: 0,
                    }, stampedNow()),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    evChargingState: 'plugged_out',
                }));

                vi.setSystemTime(new Date('2026-03-20T06:00:01.000Z'));
                emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Zaptec', class: 'evcharger' }, {
                    measure_power: 0,
                }, stampedNow()));

                flowReportedCapabilities['alarm_generic.car_connected'] = {
                    value: true,
                    reportedAt: connectedReportedAt,
                    source: 'flow',
                };
                flowReportedCapabilities.pels_evcharger_resumable = {
                    value: true,
                    reportedAt: connectedReportedAt,
                    source: 'flow',
                };

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    evChargingState: 'plugged_in_paused',
                }));
                expect(logCapture.findEvents('snapshot_refresh_preserved_newer')).not.toContainEqual(
                    expect.objectContaining({ capabilityId: 'evcharger_charging_state', deviceId: 'ev1' }),
                );

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('does not fabricate drift when an accepted write has not changed observed state', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            await deviceManager.setCapability('dev1', 'onoff', false);
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
            }));

            // The device still reports the previously observed value.
            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: true,
            }, stampedNow()));

            expect(realtimeListener).not.toHaveBeenCalled();
            expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: true },
            }));
        });

        it('publishes matching device.update binary confirmation as observed state', async () => {
            vi.useFakeTimers();
            try {
                mockApiGet.mockResolvedValue({
                    dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                        measure_power: 1000,
                        onoff: true,
                    }, stampedNow(BASELINE_OFFSET_MS)),
                });

                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await deviceManager.setCapability('dev1', 'onoff', false);

                emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    onoff: false,
                }, stampedNow()));

                await vi.advanceTimersByTimeAsync(90_000);

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(deviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: false },
                }));
            } finally {
                vi.useRealTimers();
            }
        });

        it('observes Zaptec raw off independently from a still-charging state', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
                  nativeWiring: { resolveNativeWiringEnabled: () => true },
                });
                await evDeviceManager.init();
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice(
                        {
                            id: 'ev1',
                            name: 'Zaptec',
                            class: 'evcharger',
                            driverId: 'homey:app:com.zaptec:go',
                            ownerUri: 'homey:app:com.zaptec',
                        },
                        {
                            measure_power: 0,
                            charging_button: setable(true),
                            charge_mode: 'Charging',
                            'alarm_generic.car_connected': true,
                        },
                        stampedNow(BASELINE_OFFSET_MS),
                    ),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(evDeviceManager, realtimeListener);

                await evDeviceManager.setCapability('ev1', 'evcharger_charging', false);
                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: true },
                    binaryCapabilityId: 'evcharger_charging',
                    binaryWriteCapabilityId: 'charging_button',
                }));

                emitDeviceUpdate(homeyDevice(
                    {
                        id: 'ev1',
                        name: 'Zaptec',
                        class: 'evcharger',
                        driverId: 'homey:app:com.zaptec:go',
                        ownerUri: 'homey:app:com.zaptec',
                    },
                    {
                        measure_power: 0,
                        charging_button: setable(false),
                        charge_mode: 'Charging',
                        'alarm_generic.car_connected': true,
                    },
                    stampedNow(),
                ));

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: false },
                    evCharging: false,
                    evChargingState: 'plugged_in_charging',
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('observes a delayed raw EV off while charging state still says charging', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
                  nativeWiring: { resolveNativeWiringEnabled: () => true },
                });
                await evDeviceManager.init();
                const zaptecPayload = (chargingButton: boolean) => homeyDevice(
                    {
                        id: 'ev1',
                        name: 'Zaptec',
                        class: 'evcharger',
                        driverId: 'homey:app:com.zaptec:go',
                        ownerUri: 'homey:app:com.zaptec',
                    },
                    {
                        measure_power: 0,
                        charging_button: setable(chargingButton),
                        charge_mode: 'Charging',
                        'alarm_generic.car_connected': true,
                    },
                    stampedNow(),
                );
                mockApiGet.mockResolvedValue({ ev1: zaptecPayload(true) });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(evDeviceManager, realtimeListener);

                await evDeviceManager.setCapability('ev1', 'evcharger_charging', false);

                await vi.advanceTimersByTimeAsync(30_000);

                emitDeviceUpdate(zaptecPayload(false));

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: false },
                    evCharging: false,
                    evChargingState: 'plugged_in_charging',
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('keeps raw EV command evidence when charging state disagrees', async () => {
            vi.useFakeTimers();
            try {
                const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                        evcharger_charging: setable(true),
                        evcharger_charging_state: 'plugged_in_charging',
                        measure_power: 7000,
                    }, '2026-04-01T11:59:00.000Z'),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_charging',
                    measure_power: 7000,
                }, '2026-04-01T12:00:00.000Z'));

                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: false },
                    evChargingState: 'plugged_in_charging',
                    binaryControlObservation: {
                        valid: true,
                        capabilityId: 'evcharger_charging',
                        observedValue: false,
                        observedCapabilityIds: ['evcharger_charging'],
                        observedAtMs: new Date('2026-04-01T12:00:00.000Z').getTime(),
                        source: 'device_update',
                    },
                }));
                expect(evDeviceManager.getBinarySettleEvidenceByDeviceId('ev1')).toEqual({
                    valid: true,
                    capabilityId: 'evcharger_charging',
                    observedValue: false,
                    observedCapabilityIds: ['evcharger_charging'],
                    observedAtMs: new Date('2026-04-01T12:00:00.000Z').getTime(),
                    source: 'device_update',
                });

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('records idempotent raw EV pause confirmation from device.update', async () => {
            vi.useFakeTimers();
            try {
                    const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                await evDeviceManager.init();
                mockApiGet.mockResolvedValue({
                    ev1: homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                        evcharger_charging: setable(false),
                        evcharger_charging_state: 'plugged_in_paused',
                        measure_power: 0,
                    }, '2026-04-01T11:59:00.000Z'),
                });

                await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const realtimeListener = vi.fn();
                onObservedControlState(evDeviceManager, realtimeListener);

                vi.setSystemTime(new Date('2026-04-01T11:59:59.000Z'));
                await evDeviceManager.setCapability('ev1', 'evcharger_charging', false);

                emitDeviceUpdate(homeyDevice({ id: 'ev1', name: 'Easee', class: 'evcharger' }, {
                    evcharger_charging: setable(false),
                    evcharger_charging_state: 'plugged_in_paused',
                    measure_power: 0,
                }, '2026-04-01T12:00:00.000Z'));

                expect(realtimeListener).not.toHaveBeenCalled();
                expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                    binaryControl: { on: false },
                    evCharging: false,
                    evChargingState: 'plugged_in_paused',
                    binaryControlObservation: expect.objectContaining({
                        observedValue: false,
                        observedCapabilityIds: ['evcharger_charging'],
                    }),
                }));

                evDeviceManager.destroy();
            } finally {
                vi.useRealTimers();
            }
        });

        it('normalizes Zaptec proprietary capability updates at the observation boundary', async () => {
            const evDeviceManager = createTestDeviceTransport(homeyMock, loggerMock, {
              nativeWiring: { resolveNativeWiringEnabled: () => true },
            });
            await evDeviceManager.init();
            mockApiGet.mockResolvedValue({
                ev1: homeyDevice(
                    {
                        id: 'ev1',
                        name: 'Zaptec',
                        class: 'evcharger',
                        driverId: 'homey:app:com.zaptec:go',
                        ownerUri: 'homey:app:com.zaptec',
                    },
                    {
                        measure_power: 0,
                        charging_button: setable(true),
                        charge_mode: 'Charging',
                        'alarm_generic.car_connected': true,
                    },
                    stampedNow(BASELINE_OFFSET_MS),
                ),
            });

            await evDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(evDeviceManager, realtimeListener);

            await evDeviceManager.setCapability('ev1', 'evcharger_charging', false);
            await emitCapability('ev1', 'charging_button', false);

            expect(realtimeListener).toHaveBeenCalledOnce();
            // The normalized raw echo IS the acknowledgement of the write, so it
            // settles the window here rather than leaving it open for the
            // plug-state. The binary command axis follows the normalized raw
            // readback independently from physical charging state.
            expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                binaryControl: { on: false },
                evChargingState: 'plugged_in_charging',
            }));

            await emitCapability('ev1', 'charge_mode', 'Charging finished');

            // Physical charging state changes independently and does not add a
            // second binary-command transition.
            expect(realtimeListener).toHaveBeenCalledTimes(1);
            expect(realtimeListener.mock.calls[0][0]).toEqual(expect.objectContaining({
                deviceId: 'ev1',
                changes: [expect.objectContaining({
                    capabilityId: 'evcharger_charging',
                    observedCapabilityId: 'evcharger_charging',
                    previousValue: 'on',
                    nextValue: 'off',
                })],
            }));
            expect(evDeviceManager.getSnapshot()[0]).toEqual(expect.objectContaining({
                // Finished updates physical charging state independently from
                // the already-observed raw command permission.
                binaryControl: { on: false },
                evChargingState: 'plugged_in',
            }));

            evDeviceManager.destroy();
        });

        it('ignores generic device.update events for unmanaged devices', async () => {
            const managedDeviceManager = createTestDeviceTransport(
                homeyMock,
                loggerMock,
                {
                  settings: { isManaged: () => false },
                },
            );
            await managedDeviceManager.init();
            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(managedDeviceManager, realtimeListener);

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 2865,
                onoff: true,
            }, stampedNow()));

            expect(realtimeListener).not.toHaveBeenCalled();
            expect(findSnapshotDevice(managedDeviceManager.getSnapshot(), 'dev1')).toBeUndefined();

            managedDeviceManager.destroy();
        });

        it('does not emit reconcile event for temperature-only generic device changes', async () => {
            mockApiGet.mockResolvedValue({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    measure_power: 1000,
                    measure_temperature: celsius(21),
                    target_temperature: celsius(20),
                    onoff: true,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });
            await deviceManager.init();
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(deviceManager, realtimeListener);

            emitDeviceUpdate(homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 1000,
                onoff: true,
                measure_temperature: celsius(23),
                target_temperature: celsius(20),
            }, stampedNow()));

            expect(realtimeListener).not.toHaveBeenCalled();
        });

        it('cleans up the live feed on destroy', async () => {
            // Transport used to also drop its own EventEmitter listeners here.
            // It has no emitter any more: the observed-state channels live on
            // observer's `ObservedStateEmitter`, which transport is handed and
            // does not own, so tearing down transport must not silence it. The
            // live feed is the one resource destroy still releases.
            await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

            deviceManager.destroy();

            expect(deviceManager.getLiveFeedHealth()).toBeNull();
        });

        describe('per-capability realtime updates', () => {
            // Baseline reads, stamped before the capability events a test sends.
            const buildOnoffDevice = () => ({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    onoff: true,
                    measure_power: 500,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });
            const buildTempDevice = () => ({
                dev1: homeyDevice({ id: 'dev1', name: 'Thermostat', class: 'thermostat' }, {
                    onoff: true,
                    target_temperature: { value: 20, units: '°C', min: 5, max: 40, step: 0.5 },
                    measure_temperature: 20,
                    measure_power: 360,
                }, stampedNow(BASELINE_OFFSET_MS)),
            });

            it('triggers reconcile when onoff is changed externally via capability event', async () => {
                mockApiGet.mockResolvedValue(buildOnoffDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await emitCapability('dev1', 'onoff', false);

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({
                    deviceId: 'dev1',
                    changes: expect.arrayContaining([
                        expect.objectContaining({ capabilityId: 'onoff' }),
                    ]),
                }));
                expect(deviceManager.getSnapshot().find((d) => d.id === 'dev1')?.binaryControl?.on).toBe(false);
            });

            it('triggers reconcile when target_temperature is changed externally via capability event', async () => {
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await emitCapability('dev1', 'target_temperature', 23.5);

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({
                    deviceId: 'dev1',
                    changes: expect.arrayContaining([
                        expect.objectContaining({ capabilityId: 'target_temperature' }),
                    ]),
                }));
                expect(
                    deviceManager.getSnapshot()
                        .find((d) => d.id === 'dev1')
                        ?.targets.find((t) => t.id === 'target_temperature')?.value,
                ).toBe(23.5);
            });

            it('needs no read after a setpoint write Homey echoed before answering', async () => {
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                // Homey sends the echo when the driver's listener returns, before the PUT resolves.
                mockApiPut.mockImplementation(async (_path: string, body: { value: unknown; transactionId: string }) => {
                    await emitCapability('dev1', 'target_temperature', body.value, body.transactionId);
                    return {};
                });

                await deviceManager.setCapability('dev1', 'target_temperature', 16);

                expect(deviceManager.hasCommandAwaitingRead()).toBe(false);
                expect(deviceManager.getSnapshot()[0].targets.find((t) => t.id === 'target_temperature')?.value)
                    .toBe(16);
            });

            it('still needs a read after a setpoint write Homey answered without an echo', async () => {
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                mockApiPut.mockResolvedValue({});

                await deviceManager.setCapability('dev1', 'target_temperature', 16);

                expect(deviceManager.hasCommandAwaitingRead()).toBe(true);
                await deviceManager.refreshSnapshot({ targetedRefresh: true, writtenDevicesOnly: true, meterDeviceIds: [] });
                expect(deviceManager.hasCommandAwaitingRead()).toBe(false);
            });

            it('settles its own setpoint write from the echo, marked as PELS\'s', async () => {
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                // Simulate PELS writing target_temperature (records a local write)
                mockApiPut.mockResolvedValue({});
                await deviceManager.setCapability('dev1', 'target_temperature', 16);

                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                // Homey's echo of the write carries PELS's transaction id
                await emitCapability(
                    'dev1', 'target_temperature', 16, ownWriteTransactionId(mockApiPut, 'dev1', 'target_temperature'),
                );

                expect(realtimeListener).toHaveBeenCalledOnce();
                expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev1', pelsEcho: true }));
                expect(deviceManager.getSnapshot()[0].targets.find((t) => t.id === 'target_temperature')?.value)
                    .toBe(16);
            });

            it('records a timeout echo separately from a later matching thermostat report', async () => {
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const timeout = new HomeyRequestTimeoutError('PUT', '/target_temperature');
                mockApiPut.mockRejectedValueOnce(timeout);
                const targetCommandId = 'thermostat-attempt';
                await expect(runWithContext({ targetCommandId }, () => (
                    deviceManager.requestTemperatureTarget('dev1', 16)
                ))).rejects.toBe(timeout);

                const transactionId = ownWriteTransactionId(mockApiPut, 'dev1', 'target_temperature');
                await emitCapability('dev1', 'target_temperature', 16, transactionId);
                expect(logCapture.findEvent('target_command_echoed_after_timeout')).toMatchObject({
                    deviceId: 'dev1', targetCommandId, transactionId,
                });
                expect(logCapture.findEvent('target_command_observed_after_timeout')).toBeUndefined();

                await emitCapability('dev1', 'target_temperature', 17);
                expect(logCapture.findEvent('target_command_observed_after_timeout')).toBeUndefined();
                await emitCapability('dev1', 'target_temperature', 16);
                await emitCapability('dev1', 'target_temperature', 16);
                expect(logCapture.findEvents('target_command_observed_after_timeout')).toEqual([
                    expect.objectContaining({ deviceId: 'dev1', targetCommandId, transactionId, targetValue: 16 }),
                ]);
            });

            it('keeps the timeout echo of an attempted write to the already observed setpoint', async () => {
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const timeout = new HomeyRequestTimeoutError('PUT', '/target_temperature');
                mockApiPut.mockRejectedValueOnce(timeout);
                const targetCommandId = 'same-setpoint-attempt';
                await expect(runWithContext({ targetCommandId }, () => (
                    deviceManager.requestTemperatureTarget('dev1', 20)
                ))).rejects.toBe(timeout);

                const transactionId = ownWriteTransactionId(mockApiPut, 'dev1', 'target_temperature');
                await emitCapability('dev1', 'target_temperature', 20, transactionId);
                expect(logCapture.findEvent('target_command_echoed_after_timeout')).toMatchObject({
                    deviceId: 'dev1', targetCommandId, transactionId,
                });
                await emitCapability('dev1', 'target_temperature', 20);
                expect(logCapture.findEvent('target_command_observed_after_timeout')).toBeUndefined();
            });

            it('recognises the echo of its own write however late Homey sends it', async () => {
                vi.useFakeTimers();
                try {
                    mockApiGet.mockResolvedValue(buildTempDevice());
                    await deviceManager.init();
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    mockApiPut.mockResolvedValue({});
                    await deviceManager.setCapability('dev1', 'target_temperature', 16);

                    const realtimeListener = vi.fn();
                    onObservedControlState(deviceManager, realtimeListener);
                    // Homey answers a write when the driver's listener returns: tens of
                    // seconds for a slow cloud driver.
                    vi.advanceTimersByTime(20_000);
                    await emitCapability(
                        'dev1', 'target_temperature', 16, ownWriteTransactionId(mockApiPut, 'dev1', 'target_temperature'),
                    );

                    expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({ pelsEcho: true }));
                } finally {
                    vi.useRealTimers();
                }
            });

            it('hands the device\'s own setpoint and switch reports to the contest record, never PELS\'s echo', async () => {
                const controlReported = vi.fn();
                deviceManager = createTestDeviceTransport(homeyMock, loggerMock, {}, undefined, {
                    observedStateDispatcher: createTestObservedStateDispatcher({ controlReported }),
                });
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                mockApiPut.mockResolvedValue({});
                await deviceManager.setCapability('dev1', 'target_temperature', 16);
                await deviceManager.setCapability('dev1', 'onoff', false);

                await emitCapability(
                    'dev1', 'target_temperature', 16, ownWriteTransactionId(mockApiPut, 'dev1', 'target_temperature'),
                );
                await emitCapability('dev1', 'onoff', false, ownWriteTransactionId(mockApiPut, 'dev1', 'onoff'));
                expect(controlReported).not.toHaveBeenCalled();

                // The thermostat reports the setpoint it holds, and something turns it back on.
                await emitCapability('dev1', 'target_temperature', 7.04, 'f3a1c2d4-driver-report');
                await emitCapability('dev1', 'onoff', true, '9b1e77a0-other-writer');
                expect(controlReported.mock.calls.map(([report]) => report)).toEqual([
                    { deviceId: 'dev1', setting: 'temperature', value: 7, reportedAtMs: expect.any(Number) },
                    { deviceId: 'dev1', setting: 'on_off', value: true, reportedAtMs: expect.any(Number) },
                ]);
            });

            it('takes a report of the value PELS wrote, without PELS\'s transaction id, as an observation', async () => {
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                mockApiPut.mockResolvedValue({});
                await deviceManager.setCapability('dev1', 'target_temperature', 16);

                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);
                // The driver reporting the setpoint it now holds: Homey gives it its own id.
                await emitCapability('dev1', 'target_temperature', 16, 'f3a1c2d4-driver-report');

                expect(realtimeListener).toHaveBeenCalled();
                expect(
                    deviceManager.getSnapshot().find((d) => d.id === 'dev1')
                        ?.targets.find((t) => t.id === 'target_temperature')?.value,
                ).toBe(16);
            });

            it('takes the setpoint a target_temperature echo reports, not the value PELS sent', async () => {
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                mockApiPut.mockResolvedValue({});
                await deviceManager.setCapability('dev1', 'target_temperature', 21.5);

                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await emitCapability(
                    'dev1', 'target_temperature', 21, ownWriteTransactionId(mockApiPut, 'dev1', 'target_temperature'),
                );

                expect(realtimeListener).toHaveBeenCalledWith(expect.objectContaining({ pelsEcho: true }));
                expect(
                    deviceManager.getSnapshot()
                        .find((d) => d.id === 'dev1')
                        ?.targets.find((t) => t.id === 'target_temperature')?.value,
                ).toBe(21);
            });

            it('ignores capability events for untracked devices', async () => {
                // The live feed subscribes only to snapshot devices and to the
                // cars the EV link probe follows, so a car is the one device
                // outside the snapshot whose capability events still arrive.
                mockApiGet.mockResolvedValue({
                    ...buildOnoffDevice(),
                    car1: homeyDevice({ id: 'car1', name: 'Polestar', class: 'car' }, {
                        ev_charging_state: 'plugged_out',
                    }, stampedNow()),
                });
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const snapshotBefore = structuredClone(deviceManager.getSnapshot());

                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                await emitCapability('car1', 'ev_charging_state', 'plugged_in');

                expect(realtimeListener).not.toHaveBeenCalled();
                expect(deviceManager.getSnapshot()).toEqual(snapshotBefore);
            });

            it('ignores capability events when value is unchanged', async () => {
                mockApiGet.mockResolvedValue(buildOnoffDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                const realtimeListener = vi.fn();
                onObservedControlState(deviceManager, realtimeListener);

                // Same value as current snapshot state
                await emitCapability('dev1', 'onoff', true);

                expect(realtimeListener).not.toHaveBeenCalled();
            });

            it('dedupes identical capability receipt logs within a short window', async () => {
                vi.useFakeTimers();
                try {
                    deviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                    mockApiGet.mockResolvedValue(buildTempDevice());
                    await deviceManager.init();
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    await emitCapability('dev1', 'target_temperature', 18);
                    await emitCapability('dev1', 'target_temperature', 18);
                    vi.advanceTimersByTime(2500);
                    await emitCapability('dev1', 'target_temperature', 19);

                    const receivedEvents = logCapture.findEvents('device_capability_event_received');
                    expect(receivedEvents).toHaveLength(2);
                } finally {
                    vi.useRealTimers();
                }
            });

            it('suppresses temperature chatter from capability receipt logs', async () => {
                deviceManager = createTestDeviceTransport(homeyMock, loggerMock);
                mockApiGet.mockResolvedValue(buildTempDevice());
                await deviceManager.init();
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                await emitCapability('dev1', 'measure_temperature', 21);

                expect(logCapture.findEvents('device_capability_event_received')).toEqual([]);
            });
        });

        describe('tracked capability freshness and reconcile semantics', () => {
            const buildOnoffDevice = () => ({
                dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                    onoff: true,
                    measure_power: 500,
                }, '2026-04-01T11:59:00.000Z'),
            });

            const buildThermostatDevice = () => ({
                dev1: homeyDevice({ id: 'dev1', name: 'Thermostat', class: 'thermostat' }, {
                    onoff: true,
                    target_temperature: { value: 20, units: '°C', min: 5, max: 40, step: 0.5 },
                    measure_temperature: celsius(19),
                    measure_power: 360,
                }, '2026-04-01T11:59:00.000Z'),
            });

            it('realtime onoff update advances freshness and triggers reconcile', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue(buildOnoffDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAtRefresh = deviceManager.getSnapshot()[0].lastFreshDataMs;

                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    const liveStateListener = vi.fn();
                    const reconcileListener = vi.fn();
                    onObservedState(deviceManager, liveStateListener);
                    onObservedControlState(deviceManager, reconcileListener);

                    await emitCapability('dev1', 'onoff', false);

                    const snapshot = deviceManager.getSnapshot()[0];
                    expect(snapshot.binaryControl?.on).toBe(false);
                    expect(snapshot.lastFreshDataMs).toBeGreaterThan(freshnessAtRefresh!);
                    expect(liveStateListener).toHaveBeenCalledOnce();
                    expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                        source: 'realtime_capability',
                        deviceId: 'dev1',
                        capabilityId: 'onoff',
                    }));
                    expect(reconcileListener).toHaveBeenCalledOnce();
                } finally {
                    vi.useRealTimers();
                }
            });

            it('realtime target_temperature update advances freshness and triggers reconcile', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue(buildThermostatDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAtRefresh = deviceManager.getSnapshot()[0].lastFreshDataMs;

                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    const liveStateListener = vi.fn();
                    const reconcileListener = vi.fn();
                    onObservedState(deviceManager, liveStateListener);
                    onObservedControlState(deviceManager, reconcileListener);

                    await emitCapability('dev1', 'target_temperature', 22);

                    const snapshot = deviceManager.getSnapshot()[0];
                    expect(snapshot.targets.find((t) => t.id === 'target_temperature')?.value).toBe(22);
                    expect(snapshot.lastFreshDataMs).toBeGreaterThan(freshnessAtRefresh!);
                    expect(liveStateListener).toHaveBeenCalledOnce();
                    expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                        source: 'realtime_capability',
                        deviceId: 'dev1',
                        capabilityId: 'target_temperature',
                    }));
                    expect(reconcileListener).toHaveBeenCalledOnce();
                } finally {
                    vi.useRealTimers();
                }
            });

            it('settles a target_temperature write from its echo, dated when Homey sent it', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            measure_power: 1000,
                            measure_temperature: celsius(21),
                            target_temperature: celsius(23),
                            onoff: true,
                        }, stampedNow()),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    mockApiPut.mockResolvedValue({});
                    await deviceManager.setCapability('dev1', 'target_temperature', 18);

                    const liveStateListener = vi.fn();
                    const reconcileListener = vi.fn();
                    onObservedState(deviceManager, liveStateListener);
                    onObservedControlState(deviceManager, reconcileListener);

                    await emitCapability(
                        'dev1', 'target_temperature', 18, ownWriteTransactionId(mockApiPut, 'dev1', 'target_temperature'),
                    );

                    const snapshot = deviceManager.getSnapshot()[0];
                    expect(snapshot.targets.find((t) => t.id === 'target_temperature')?.value).toBe(18);
                    expect(snapshot.lastFreshDataMs).toBe(new Date('2026-04-01T12:01:00.000Z').getTime());
                    expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                        source: 'realtime_capability',
                        deviceId: 'dev1',
                    }));
                    expect(reconcileListener).toHaveBeenCalledWith(expect.objectContaining({
                        deviceId: 'dev1',
                        pelsEcho: true,
                    }));
                } finally {
                    vi.useRealTimers();
                }
            });

            it('realtime measure_power update advances freshness and does not trigger reconcile', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue(buildOnoffDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAtRefresh = deviceManager.getSnapshot()[0].lastFreshDataMs;

                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    const liveStateListener = vi.fn();
                    const reconcileListener = vi.fn();
                    onObservedState(deviceManager, liveStateListener);
                    onObservedControlState(deviceManager, reconcileListener);

                    await emitCapability('dev1', 'measure_power', 2000);

                    const snapshot = deviceManager.getSnapshot()[0];
                    expect((snapshot as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBe(2);
                    expect(snapshot.lastFreshDataMs).toBeGreaterThan(freshnessAtRefresh!);
                    expect(liveStateListener).toHaveBeenCalledOnce();
                    expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                        source: 'realtime_capability',
                        deviceId: 'dev1',
                        capabilityId: 'measure_power',
                    }));
                    expect(reconcileListener).not.toHaveBeenCalled();
                } finally {
                    vi.useRealTimers();
                }
            });

            it('realtime measure_power ignores a non-finite reading (present implies finite)', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue(buildOnoffDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    await emitCapability('dev1', 'measure_power', 2000);
                    const freshnessBefore = deviceManager.getSnapshot()[0].lastFreshDataMs;

                    // NaN/Infinity are `number`s in JS; the freshness-only seam must
                    // drop them (no write, no freshness bump) so the power sum and
                    // shed decisions never see junk.
                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    await emitCapability('dev1', 'measure_power', Number.NaN);
                    await emitCapability('dev1', 'measure_power', Number.POSITIVE_INFINITY);

                    const snapshot = deviceManager.getSnapshot()[0];
                    expect((snapshot as TargetDeviceSnapshot & MeasuredPowerObservedProbe).measuredPowerKw).toBe(2);
                    expect(snapshot.lastFreshDataMs).toBe(freshnessBefore);
                } finally {
                    vi.useRealTimers();
                }
            });

            it('flags when measure_power wakes from insignificant to significant', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 0,
                        }, '2026-04-01T11:59:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    const liveStateListener = vi.fn();
                    onObservedState(deviceManager, liveStateListener);

                    await emitCapability('dev1', 'measure_power', 2000);

                    expect(liveStateListener).toHaveBeenCalledOnce();
                    expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                        source: 'realtime_capability',
                        deviceId: 'dev1',
                        capabilityId: 'measure_power',
                        measurePowerBecameSignificantlyPositive: true,
                    }));
                } finally {
                    vi.useRealTimers();
                }
            });

            it('realtime measure_temperature update advances freshness and does not trigger reconcile', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue(buildThermostatDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAtRefresh = deviceManager.getSnapshot()[0].lastFreshDataMs;

                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    const liveStateListener = vi.fn();
                    const reconcileListener = vi.fn();
                    onObservedState(deviceManager, liveStateListener);
                    onObservedControlState(deviceManager, reconcileListener);

                    await emitCapability('dev1', 'measure_temperature', 21);

                    const snapshot = deviceManager.getSnapshot()[0] as TargetDeviceSnapshot & TemperatureObservedProbe & StateOfChargeObservedProbe;
                    if (!hasObservedTemperature(snapshot)) throw new Error('expected observed temperature');
                    expect(snapshot.temperature.currentTemperature).toBe(21);
                    expect(snapshot.temperature.target.value).toBe(20);
                    expect(snapshot.lastFreshDataMs).toBeGreaterThan(freshnessAtRefresh!);
                    expect(liveStateListener).toHaveBeenCalledOnce();
                    expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                        source: 'realtime_capability',
                        deviceId: 'dev1',
                        capabilityId: 'measure_temperature',
                    }));
                    expect(reconcileListener).not.toHaveBeenCalled();
                } finally {
                    vi.useRealTimers();
                }
            });

            it('realtime measure_temperature removes the complete temperature facet on a non-finite reading', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue(buildThermostatDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    await emitCapability('dev1', 'measure_temperature', 21);
                    const freshnessBefore = deviceManager.getSnapshot()[0].lastFreshDataMs;
                    const liveStateListener = vi.fn();
                    const reconcileListener = vi.fn();
                    onObservedState(deviceManager, liveStateListener);
                    onObservedControlState(deviceManager, reconcileListener);

                    // Keep the targeted recovery pull malformed too, so this assertion
                    // observes the boundary state rather than immediately recovering.
                    mockApiGet.mockResolvedValue({
                        dev1: {
                            ...buildThermostatDevice().dev1,
                            capabilitiesObj: {
                                ...buildThermostatDevice().dev1.capabilitiesObj,
                                measure_temperature: { value: Number.NaN, id: 'measure_temperature' },
                            },
                        },
                    });
                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    await emitCapability('dev1', 'measure_temperature', Number.NaN);

                    const snapshot = deviceManager.getSnapshot()[0] as TargetDeviceSnapshot & TemperatureObservedProbe & StateOfChargeObservedProbe;
                    expect(hasObservedTemperature(snapshot)).toBe(false);
                    expect(snapshot.targets).not.toContainEqual(expect.objectContaining({ id: 'target_temperature' }));
                    expect(snapshot.deviceType).toBe('onoff');
                    expect(snapshot.binaryControl).toEqual({ on: true });
                    expect(snapshot.lastFreshDataMs).toBe(freshnessBefore);
                    expect(liveStateListener).toHaveBeenCalledWith(expect.objectContaining({
                        deviceId: 'dev1',
                        capabilityId: 'measure_temperature',
                    }));
                    expect(reconcileListener).toHaveBeenCalledWith(expect.objectContaining({
                        deviceId: 'dev1',
                        changes: [expect.objectContaining({
                            capabilityId: 'target_temperature',
                            nextValue: 'absent',
                        })],
                    }));

                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const refreshed = deviceManager.getSnapshot()[0] as TransportDeviceSnapshot;
                    expect(hasObservedTemperature(refreshed)).toBe(false);
                    expect(refreshed.lastFreshDataMs).toBe(freshnessBefore);
                } finally {
                    vi.useRealTimers();
                }
            });

            it.each([
                { capabilityId: 'measure_temperature', validValue: 21 },
                { capabilityId: 'target_temperature', validValue: 22 },
            ] as const)(
                'recovers the atomic temperature facet after $capabilityId becomes valid again',
                async ({ capabilityId, validValue }) => {
                    await deviceManager.init();
                    mockApiGet.mockResolvedValue(buildThermostatDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const reconcileListener = vi.fn();
                    onObservedControlState(deviceManager, reconcileListener);

                    await emitCapability('dev1', capabilityId, Number.NaN);
                    expect(hasObservedTemperature(
                        deviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
                    )).toBe(false);

                    await emitCapability('dev1', capabilityId, validValue);

                    await vi.waitFor(() => {
                        const recovered = deviceManager.getSnapshot()[0] as TransportDeviceSnapshot;
                        expect(hasObservedTemperature(recovered)).toBe(true);
                    });
                    const recovered = deviceManager.getSnapshot()[0] as TransportDeviceSnapshot;
                    if (!hasObservedTemperature(recovered)) throw new Error('expected recovered temperature facet');
                    expect(Number.isFinite(recovered.temperature.currentTemperature)).toBe(true);
                    expect(Number.isFinite(recovered.temperature.target.value)).toBe(true);
                    expect(reconcileListener).toHaveBeenCalledTimes(2);
                },
            );

            it('rebuilds the temperature pair only once both halves are valid again, without a refresh', async () => {
                await deviceManager.init();
                mockApiGet.mockResolvedValue(buildThermostatDevice());
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                const refreshSpy = vi.spyOn(deviceManager['refreshService'], 'refresh');

                await emitCapability('dev1', 'measure_temperature', Number.NaN);
                await emitCapability('dev1', 'target_temperature', Number.NaN);
                await emitCapability('dev1', 'measure_temperature', 21);
                await Promise.resolve();
                expect(hasObservedTemperature(deviceManager.getSnapshot()[0] as TransportDeviceSnapshot)).toBe(false);

                await emitCapability('dev1', 'target_temperature', 22);
                await vi.waitFor(() => {
                    expect(deviceManager.getSnapshot()[0]).toMatchObject({
                        temperature: { currentTemperature: 21, target: { value: 22 } },
                    });
                });
                expect(refreshSpy).not.toHaveBeenCalled();
            });

            it('does not start a recovery refresh for temperature reports from a device without a setpoint', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Panel heater', class: 'heater' }, {
                            onoff: true,
                            measure_temperature: celsius(19),
                            measure_power: 500,
                        }, '2026-04-01T11:59:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const refreshSpy = vi.spyOn(deviceManager['refreshService'], 'refresh');

                    for (const [minute, value] of [[1, 20], [2, 21], [3, 22]] as const) {
                        vi.setSystemTime(new Date(`2026-04-01T12:0${minute}:00.000Z`));
                        await emitCapability('dev1', 'measure_temperature', value);
                    }

                    expect(refreshSpy).not.toHaveBeenCalled();
                    const snapshot = deviceManager.getSnapshot()[0] as TransportDeviceSnapshot;
                    expect(hasObservedTemperature(snapshot)).toBe(false);
                    expect(snapshot.binaryControl).toEqual({ on: true });
                } finally {
                    vi.useRealTimers();
                }
            });

            it('recovers temperature from a valid realtime field retained through a malformed targeted read', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    const validDevices = buildThermostatDevice();
                    mockApiGet.mockResolvedValue(validDevices);
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    await emitCapability('dev1', 'measure_temperature', Number.NaN);
                    expect(hasObservedTemperature(
                        deviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
                    )).toBe(false);

                    // The targeted pull still has an invalid measurement. The
                    // valid realtime field arriving below is retained with its
                    // original timestamp and can recover the temperature pair.
                    const nonConformingDevice = {
                        ...validDevices.dev1,
                        capabilitiesObj: {
                            ...validDevices.dev1.capabilitiesObj,
                            measure_temperature: { value: Number.NaN, id: 'measure_temperature' },
                        },
                    };
                    const conformingDevices = {
                        dev1: {
                            ...validDevices.dev1,
                            capabilitiesObj: {
                                ...validDevices.dev1.capabilitiesObj,
                                measure_temperature: {
                                    ...validDevices.dev1.capabilitiesObj.measure_temperature,
                                    value: 22,
                                    lastUpdated: '2026-04-01T12:03:00.000Z',
                                },
                            },
                        },
                    };
                    mockApiGet.mockClear();
                    let targetedReadCount = 0;
                    mockApiGet.mockImplementation(async (path: string) => {
                        if (path === 'manager/devices/device/dev1') {
                            targetedReadCount += 1;
                            return nonConformingDevice;
                        }
                        return conformingDevices;
                    });
                    const reconcileListener = vi.fn();
                    onObservedControlState(deviceManager, reconcileListener);
                    const refreshSpy = vi.spyOn(deviceManager['refreshService'], 'refresh');
                    vi.setSystemTime(new Date('2026-04-01T12:02:00.000Z'));
                    await emitCapability('dev1', 'measure_temperature', 21);

                    // Rebuilt from the accepted read: no refresh and no device read.
                    await vi.waitFor(() => {
                        expect(deviceManager.getSnapshot()[0]).toMatchObject({
                            temperature: { currentTemperature: 21, target: { value: 20 } },
                        });
                    });
                    expect(refreshSpy).not.toHaveBeenCalled();
                    expect(targetedReadCount).toBe(0);

                    vi.setSystemTime(new Date('2026-04-01T12:04:00.000Z'));
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    expect(deviceManager.getSnapshot()[0]).toMatchObject({
                        temperature: { currentTemperature: 22, target: { value: 20 } },
                    });
                    expect(targetedReadCount).toBe(0);
                    expect(reconcileListener).toHaveBeenCalledOnce();
                } finally {
                    vi.useRealTimers();
                }
            });

            it('retires malformed rejection evidence only when a known newer finite pull arrives', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    const validDevices = buildThermostatDevice();
                    mockApiGet.mockResolvedValue(validDevices);
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    await emitCapability('dev1', 'measure_temperature', Number.NaN);
                    expect(hasObservedTemperature(
                        deviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
                    )).toBe(false);

                    const newerDevices = {
                        dev1: {
                            ...validDevices.dev1,
                            capabilitiesObj: {
                                ...validDevices.dev1.capabilitiesObj,
                                measure_temperature: {
                                    ...validDevices.dev1.capabilitiesObj.measure_temperature,
                                    value: 20,
                                    lastUpdated: '2026-04-01T12:02:00.000Z',
                                },
                            },
                        },
                    };
                    vi.setSystemTime(new Date('2026-04-01T12:03:00.000Z'));
                    mockApiGet.mockResolvedValue(newerDevices);
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    expect(hasObservedTemperature(
                        deviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
                    )).toBe(true);

                    mockApiGet.mockResolvedValue(validDevices);
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    expect(hasObservedTemperature(
                        deviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
                    )).toBe(true);
                } finally {
                    vi.useRealTimers();
                }
            });

            const seedTemperatureOnlyDevice = async () => {
                await deviceManager.init();
                const thermostat = buildThermostatDevice().dev1;
                const { onoff: _onoff, ...temperatureCapabilities } = thermostat.capabilitiesObj;
                mockApiGet.mockResolvedValue({
                    dev1: {
                        ...thermostat,
                        capabilities: thermostat.capabilities.filter((capabilityId) => capabilityId !== 'onoff'),
                        capabilitiesObj: temperatureCapabilities,
                    },
                });
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(hasObservedTemperature(
                    deviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
                )).toBe(true);
            };

            it('drops a temperature-only device on malformed realtime data and keeps it out of a cached older read', async () => {
                await seedTemperatureOnlyDevice();

                await emitCapability('dev1', 'measure_temperature', Number.NaN);
                expect(deviceManager.getSnapshot()).toEqual([]);

                // Homey may serve a cached finite pair after the newer malformed
                // realtime observation. The retained rejection must win even
                // though removing this temperature-only device also removed its
                // previous snapshot entry.
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                expect(deviceManager.getSnapshot()).toEqual([]);
            });

            it('recovers a dropped temperature-only device from a newer realtime reading over its cached older read', async () => {
                await seedTemperatureOnlyDevice();
                await emitCapability('dev1', 'measure_temperature', Number.NaN);
                expect(deviceManager.getSnapshot()).toEqual([]);

                // A newer finite realtime reading, before any refresh drops the
                // device's subscription, retires the rejection, and the recovery
                // fetch's older cached pair does not overwrite it.
                await emitCapability('dev1', 'measure_temperature', 21);
                await vi.waitFor(() => {
                    expect(hasObservedTemperature(
                        deviceManager.getSnapshot()[0] as TransportDeviceSnapshot,
                    )).toBe(true);
                });
            });

            it('recovers an evicted temperature-only device from its accepted read without a fetch', async () => {
                await deviceManager.init();
                const thermostat = buildThermostatDevice().dev1;
                const { onoff: _onoff, ...temperatureCapabilities } = thermostat.capabilitiesObj;
                const temperatureOnlyDevice = {
                    ...thermostat,
                    capabilities: thermostat.capabilities.filter((capabilityId) => capabilityId !== 'onoff'),
                    capabilitiesObj: temperatureCapabilities,
                };
                const binarySurvivor = homeyDevice({ id: 'dev2', name: 'Binary survivor', class: 'socket' }, {
                    onoff: true,
                    measure_power: 500,
                }, stampedNow());
                mockApiGet.mockResolvedValue({ dev1: temperatureOnlyDevice, dev2: binarySurvivor });
                await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                await emitCapability('dev1', 'measure_temperature', Number.NaN);
                expect(deviceManager.getSnapshot().map(snapshotDeviceId)).toEqual(['dev2']);

                mockApiGet.mockImplementation(async (path: string) => {
                    if (path === 'manager/devices/device/dev1') return temperatureOnlyDevice;
                    if (path === 'manager/devices/device/dev2') return binarySurvivor;
                    throw new Error(`Unexpected recovery path: ${path}`);
                });
                await emitCapability('dev1', 'measure_temperature', 21);

                await vi.waitFor(() => {
                    const recovered = findSnapshotDevice(
                        deviceManager.getSnapshot(),
                        'dev1',
                    ) as TransportDeviceSnapshot | undefined;
                    expect(recovered === undefined ? false : hasObservedTemperature(recovered)).toBe(true);
                });
                expect(mockApiGet).not.toHaveBeenCalledWith('manager/devices/device/dev1');
            });

            it('local writes do not advance freshness', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue(buildThermostatDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAtRefresh = deviceManager.getSnapshot()[0].lastFreshDataMs;

                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    mockApiPut.mockResolvedValue({});

                    // Local onoff write
                    await deviceManager.setCapability('dev1', 'onoff', false);
                    expect(deviceManager.getSnapshot()[0].binaryControl?.on).toBe(true);
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(freshnessAtRefresh);

                    vi.setSystemTime(new Date('2026-04-01T12:02:00.000Z'));

                    // Local target_temperature write stays pending until a confirmation observation.
                    await deviceManager.setCapability('dev1', 'target_temperature', 18);
                    expect(deviceManager.getSnapshot()[0].targets.find((t) => t.id === 'target_temperature')?.value).toBe(20);
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(freshnessAtRefresh);
                } finally {
                    vi.useRealTimers();
                }
            });

            it('snapshot refresh does not advance lastFreshDataMs when retained observations are older than current time', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 500,
                        }, '2026-04-01T11:59:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    // Realtime onoff event at T1 — establishes in-memory observation
                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    await emitCapability('dev1', 'onoff', false);
                    const freshnessAfterRealtime = deviceManager.getSnapshot()[0].lastFreshDataMs;
                    expect(freshnessAfterRealtime).toBe(new Date('2026-04-01T12:01:00.000Z').getTime());

                    // Advance wall-clock time well past T1 before the next snapshot refresh
                    vi.setSystemTime(new Date('2026-04-01T12:10:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: false,
                            measure_power: 500,
                        }, '2026-04-01T11:59:30.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    // lastFreshDataMs must NOT advance to the refresh wall-clock time (12:10)
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(freshnessAfterRealtime);
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).not.toBe(
                        new Date('2026-04-01T12:10:00.000Z').getTime(),
                    );
                } finally {
                    vi.useRealTimers();
                }
            });

            it('snapshot refresh does not advance freshness when no retained observations and tracked timestamps unchanged', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    // Initial refresh: tracked capabilities have T0 timestamps
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 500,
                        }, '2026-04-01T11:55:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAfterFirstRefresh = deviceManager.getSnapshot()[0].lastFreshDataMs;
                    expect(freshnessAfterFirstRefresh).toBe(new Date('2026-04-01T11:55:00.000Z').getTime());

                    // Advance wall clock; second refresh with same (no newer) tracked timestamps — no retained obs
                    vi.setSystemTime(new Date('2026-04-01T12:10:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 500,
                        }, '2026-04-01T11:55:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    // Must stay at T0, not advance to wall-clock (12:10)
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(freshnessAfterFirstRefresh);
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).not.toBe(
                        new Date('2026-04-01T12:10:00.000Z').getTime(),
                    );
                } finally {
                    vi.useRealTimers();
                }
            });

            it.each(['device_update', 'device_fetch'])('withholds a malformed target from %s until the next valid read', async (source) => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue(buildThermostatDevice());
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    expect(deviceManager.getSnapshot()[0].targets.find((t) => t.id === 'target_temperature')?.value).toBe(20);

                    // The target is withheld while healthy power telemetry advances.
                    vi.setSystemTime(new Date('2026-04-01T12:01:00.000Z'));
                    const malformed = homeyDevice(
                        { id: 'dev1', name: 'Thermostat', class: 'thermostat' },
                        {
                            onoff: { value: true, lastUpdated: '2026-04-01T12:01:00.000Z' },
                            target_temperature: { value: 'unknown' as unknown as number, units: '°C', min: 5, max: 40, step: 0.5 },
                            measure_temperature: { value: 19, units: '°C', lastUpdated: '2026-04-01T12:01:00.000Z' },
                            measure_power: { value: 360, lastUpdated: '2026-04-01T12:01:00.000Z' },
                        },
                    );
                    if (source === 'device_update') {
                        emitDeviceUpdate(malformed);
                    } else {
                        mockApiGet.mockResolvedValue({ dev1: malformed });
                        await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    }

                    expect(deviceManager.getSnapshot()[0].targets).toEqual([]);
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(Date.parse('2026-04-01T12:01:00.000Z'));
                    expect(deviceManager.getSnapshot()[0]).toMatchObject({ measuredPowerKw: 0.36 });

                    vi.setSystemTime(new Date('2026-04-01T12:10:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Thermostat', class: 'thermostat' }, {
                            onoff: true,
                            target_temperature: { value: 20, units: '°C', min: 5, max: 40, step: 0.5 },
                            measure_temperature: celsius(19),
                            measure_power: 360,
                        }, '2026-04-01T11:59:30.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    // No malformed reading was retained to outrank the pull.
                    expect(deviceManager.getSnapshot()[0].targets.find((t) => t.id === 'target_temperature')?.value).toBe(20);
                } finally {
                    vi.useRealTimers();
                }
            });

            it('snapshot refresh advances freshness when a tracked capability has a newer timestamp', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    // Initial refresh: tracked capabilities have T0 timestamps
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 500,
                        }, '2026-04-01T11:55:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAfterFirstRefresh = deviceManager.getSnapshot()[0].lastFreshDataMs;
                    expect(freshnessAfterFirstRefresh).toBe(new Date('2026-04-01T11:55:00.000Z').getTime());

                    // Second refresh: measure_power has a newer timestamp T1 > T0
                    vi.setSystemTime(new Date('2026-04-01T12:10:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: { value: 600, lastUpdated: '2026-04-01T12:05:00.000Z' },
                        }, '2026-04-01T11:55:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    // Must advance to T1 (the newer tracked capability timestamp)
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(
                        new Date('2026-04-01T12:05:00.000Z').getTime(),
                    );
                } finally {
                    vi.useRealTimers();
                }
            });

            it('snapshot refresh ignores newer timestamps on untracked capabilities', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    // Initial refresh: tracked capabilities have T0 timestamps
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 500,
                            alarm_battery: false,
                        }, '2026-04-01T11:55:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAfterFirstRefresh = deviceManager.getSnapshot()[0].lastFreshDataMs;
                    expect(freshnessAfterFirstRefresh).toBe(new Date('2026-04-01T11:55:00.000Z').getTime());

                    // Second refresh: only alarm_battery (untracked) has a newer timestamp
                    vi.setSystemTime(new Date('2026-04-01T12:10:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 500,
                            alarm_battery: { value: true, lastUpdated: '2026-04-01T12:08:00.000Z' },
                        }, '2026-04-01T11:55:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });

                    // Must stay at T0 — alarm_battery is untracked so its newer timestamp is ignored
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(freshnessAfterFirstRefresh);
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).not.toBe(
                        new Date('2026-04-01T12:08:00.000Z').getTime(),
                    );
                } finally {
                    vi.useRealTimers();
                }
            });

            it('omits a warm binary-only device when its switch field becomes unreadable', async () => {
                vi.useFakeTimers();
                try {
                    await deviceManager.init();
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 1000,
                        }, '2026-04-01T11:59:00.000Z'),
                    });
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const before = deviceManager.getSnapshot()[0] as TargetDeviceSnapshot & MeasuredPowerObservedProbe;
                    expect(before.binaryControl?.on).toBe(true);

                    // A retained power report and a fresh-looking timestamp cannot
                    // make the rejected sole binary facet usable.
                    vi.setSystemTime(new Date('2026-04-01T12:10:00.000Z'));
                    mockApiGet.mockResolvedValue({
                        dev1: { ...HOMEY_DEVICE_FIELDS,
                            id: 'dev1',
                            name: 'Heater',
                            class: 'heater',
                            capabilities: ['onoff', 'measure_power'],
                            capabilitiesObj: {
                                onoff: {
                                    id: 'onoff',
                                    lastUpdated: '2026-04-01T12:10:00.000Z',
                                },
                            },
                        },
                    });
                    await deviceManager.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });

                    expect(deviceManager.getSnapshot()).toEqual([]);
                    expect(deviceManager.canTurnOnDevice('dev1')).toBe(false);
                    expect(loggerMock.structuredLog.error).not.toHaveBeenCalledWith(expect.objectContaining({
                        event: 'device_snapshot_control_state_dropped',
                    }));
                } finally {
                    vi.useRealTimers();
                }
            });
        });

        describe('stale-targeted refresh freshness policy', () => {
            // Builds a mock that returns the right shape for both the full-device-list path
            // (manager/devices/device → Record<id, device>) and the per-device path used by
            // targeted fetch (manager/devices/device/{id} → device object directly).
            const buildPathAwareMock = (deviceData: Record<string, unknown>) =>
                async (path: string) => {
                    const perDevicePrefix = 'manager/devices/device/';
                    if (path.startsWith(perDevicePrefix)) {
                        const id = path.slice(perDevicePrefix.length);
                        return deviceData[id] ?? null;
                    }
                    return deviceData;
                };

            it('advances freshness when any tracked capability lastUpdated advances on a refresh', async () => {
                // Device-level liveness: a single capability reporting recently is enough
                // to prove the device is online for the whole device.
                vi.useFakeTimers();
                try {
                    await deviceManager.init();

                    const initialAt = new Date('2026-04-01T11:55:00.000Z').toISOString();
                    const deviceData = {
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 500,
                        }, initialAt),
                    };
                    mockApiGet.mockImplementation(buildPathAwareMock(deviceData));

                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(new Date(initialAt).getTime());

                    // measure_power gets a new lastUpdated; onoff stays at the old value.
                    const updatedAt = new Date('2026-04-01T12:05:00.000Z').toISOString();
                    deviceData.dev1.capabilitiesObj.measure_power.lastUpdated = updatedAt;
                    vi.setSystemTime(new Date('2026-04-01T12:06:00.000Z'));
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(new Date(updatedAt).getTime());
                } finally {
                    vi.useRealTimers();
                }
            });

            it('does not fabricate freshness when a targeted refresh sees unchanged capability timestamps', async () => {
                // Homey serves cached capability values even when the device has been silent
                // for hours. A successful poll is not by itself evidence the device is alive;
                // only Homey's per-capability `lastUpdated` proves new observation. The
                // Silence is not a fault: a driver only republishes on value change.
                vi.useFakeTimers();
                try {
                    await deviceManager.init();

                    const deviceData = {
                        dev1: homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                            onoff: true,
                            measure_power: 500,
                        }, '2026-04-01T11:55:00.000Z'),
                    };
                    mockApiGet.mockImplementation(buildPathAwareMock(deviceData));

                    // Initial refresh — freshness comes from tracked capability timestamps
                    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    const freshnessAfterInit = deviceManager.getSnapshot()[0].lastFreshDataMs;
                    expect(freshnessAfterInit).toBe(new Date('2026-04-01T11:55:00.000Z').getTime());

                    // Advance 6 minutes — device's capability timestamps still report 11:55.
                    vi.setSystemTime(new Date('2026-04-01T12:06:00.000Z'));

                    // Normal refresh with unchanged timestamps: freshness must NOT advance.
                    await deviceManager.refreshSnapshot({ meterDeviceIds: [] });
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(freshnessAfterInit);

                    // Targeted refresh with unchanged timestamps: also must NOT advance —
                    // the poll itself is not evidence the device communicated.
                    await deviceManager.refreshSnapshot({ targetedRefresh: true, meterDeviceIds: [] });
                    expect(deviceManager.getSnapshot()[0].lastFreshDataMs).toBe(freshnessAfterInit);
                } finally {
                    vi.useRealTimers();
                }
            });

            it('preserves the parsed lastFreshDataMs across merge when no new capability evidence arrived', () => {
                // The merge step never fabricates freshness on its own. The snapshot's
                // `lastFreshDataMs` is already set by `parseDevice` from Homey's per-capability
                // `lastUpdated`, and the merge only carries forward fresher prior observations.
                const observationState = createObservationState();
                const initialFreshAt = new Date('2026-04-01T11:55:00.000Z').getTime();
                const previousSnapshot: (TransportDeviceSnapshot & TemperatureObservedProbe & StateOfChargeObservedProbe)[] = transportSnapshotFixtures([{
                    available: true,
                    id: 'ev1',
                    expectedPowerKw: 1, expectedPowerSource: 'default',
                    name: 'Zaptec',
                    deviceClass: 'evcharger',
                    capabilities: ['evcharger_charging'],
                    binaryControl: { on: true },
                binaryCapabilityId: 'evcharger_charging',
                    targets: [],
                    powerCapable: false,
                    lastFreshDataMs: initialFreshAt,
                }]);
                const nextSnapshot: (TransportDeviceSnapshot & TemperatureObservedProbe & StateOfChargeObservedProbe)[] = [{
                    ...previousSnapshot[0],
                    binaryControlObservation: {
                        valid: true,
                        capabilityId: 'evcharger_charging',
                        observedValue: true,
                        observedCapabilityIds: ['evcharger_charging'],
                        observedAtMs: initialFreshAt,
                        source: 'snapshot_refresh',
                    },
                }];
                const sourceDevice: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
                    id: 'ev1',
                    name: 'Zaptec',
                    class: 'evcharger',
                    capabilities: ['charge_mode'],
                    capabilitiesObj: {
                        charge_mode: { value: 'active' },
                    },
                };

                mergeFresherCapabilityObservations({
                    state: observationState,
                    previousSnapshot,
                    nextSnapshot,
                    devices: [sourceDevice],
                });

                expect(nextSnapshot[0].lastFreshDataMs).toBe(initialFreshAt);
                expect(nextSnapshot[0].lastUpdated).toBe(initialFreshAt);
            });

            it('preserves a newer exact target-power observation over an older refresh', () => {
                const observationState = createObservationState();
                const realtimeObservedAtMs = new Date('2026-04-01T12:00:00.000Z').getTime();
                const refreshObservedAtMs = new Date('2026-04-01T11:59:00.000Z').getTime();
                const config = { preset: 'ev_charger_1_phase' as const, max: 7360 };
                const previousSnapshot: TransportDeviceSnapshot[] = transportSnapshotFixtures([{
                    available: true,
                    id: 'ev1',
                    expectedPowerKw: 1, expectedPowerSource: 'default',
                    name: 'Zaptec',
                    deviceClass: 'evcharger',
                    capabilities: ['target_power'],
                    targets: [],
                    powerCapable: false,
                    controlModel: 'stepped_load',
                    controlAdapter: { kind: 'capability_adapter', activationAvailable: false,
                        activationRequired: false, activationEnabled: true },
                    targetPowerConfig: config,
                    steppedLoadProfile: resolveEvTargetPowerConfirmedProfile(config, 5750),
                    reportedStepId: '25a',
                    reportedStepPowerW: 5750,
                    reportedStepObservedAtMs: realtimeObservedAtMs,
                }]);
                const nextSnapshot: TransportDeviceSnapshot[] = [{
                    ...previousSnapshot[0],
                    steppedLoadProfile: resolveEvTargetPowerConfirmedProfile(config, 5520),
                    reportedStepId: '24a',
                    reportedStepPowerW: 5520,
                    reportedStepObservedAtMs: refreshObservedAtMs,
                }];
                const sourceDevice: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
                    id: 'ev1',
                    name: 'Zaptec',
                    class: 'evcharger',
                    capabilities: ['target_power'],
                    capabilitiesObj: {
                        target_power: {
                            value: 5520,
                            lastUpdated: new Date(refreshObservedAtMs).toISOString(),
                        },
                    },
                };

                mergeFresherCapabilityObservations({
                    state: observationState,
                    previousSnapshot,
                    nextSnapshot,
                    devices: [sourceDevice],
                });

                expect(nextSnapshot[0]).toMatchObject({
                    reportedStepId: '25a',
                    reportedStepPowerW: 5750,
                    reportedStepObservedAtMs: realtimeObservedAtMs,
                    steppedLoadProfile: { steps: expect.arrayContaining([
                        { id: '25a', planningPowerW: 5750, planningCurrentA: 25 },
                    ]) },
                });
            });
        });

        it('ignores device.update events for a device that stops being managed', async () => {
            const managedState: Record<string, boolean> = { dev1: true };
            const managedDeviceManager = createTestDeviceTransport(
                homeyMock,
                loggerMock,
                {
                  settings: { isManaged: (deviceId) => managedState[deviceId] === true },
                },
            );
            await managedDeviceManager.init();
            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });
            const realtimeListener = vi.fn();
            onObservedControlState(managedDeviceManager, realtimeListener);
            const heaterUpdate = (on: boolean) => homeyDevice({ id: 'dev1', name: 'Heater', class: 'heater' }, {
                measure_power: 5000,
                onoff: on,
            }, stampedNow());

            // While managed, the same kind of update does reach the listener.
            emitDeviceUpdate(heaterUpdate(false));
            expect(realtimeListener).toHaveBeenCalled();
            realtimeListener.mockClear();

            managedState.dev1 = false;
            await managedDeviceManager.refreshSnapshot({ meterDeviceIds: [] });

            emitDeviceUpdate(heaterUpdate(true));

            expect(realtimeListener).not.toHaveBeenCalled();

            managedDeviceManager.destroy();
        });
    });
});
