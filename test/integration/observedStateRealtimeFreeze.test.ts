// Transport shares each nested observation object with the observer by
// reference (`projectObservedState`) and replaces an object to change it. The
// observer freezes what it stores (`freezeObserved`), so a realtime writer that
// changed a published nested object in place would throw, or would change a
// reading a consumer already holds. Each case publishes a facet through a full
// read, then moves it through the realtime capability producer that owns it.
import type Homey from 'homey';
import { ObservedStateEmitter } from '../../lib/observer/observedStateEvents';
import { ObservedHomePower } from '../../lib/observer/observedHomePower';
import { ObservedDeviceStateProjection } from '../../lib/observer/observedDeviceStateProjection';
import type { DeviceTransport } from '../../lib/device/deviceTransport';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import { buildTargetPowerReachabilityState } from '../../lib/device/targetPowerReachability';
import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import {
  createTestDeviceTransport,
  initWithLiveFeed,
  seedTransportDevices,
  type TestTransportInputs,
} from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { homeyDevice, setable } from '../helpers/homeyDevicePayload';
import { buildSetpointBatteryDevice } from '../helpers/homeBatteryMock';
import { partialDouble } from '../helpers/partialDouble';
import { mockHomeyInstance, setMockGeolocation } from '../mocks/homey';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';

const READ_AT_MS = Date.parse('2026-03-20T06:00:00.000Z');
const READ_AT = new Date(READ_AT_MS).toISOString();
// Pino's numeric level for `error`.
const PINO_ERROR_LEVEL = 50;

type SharedFacetKey = keyof ProjectedObservedDeviceState & keyof TransportDeviceSnapshot;

type Harness = {
  transport: DeviceTransport;
  projection: ObservedDeviceStateProjection;
  error: ReturnType<typeof vi.fn>;
  structuredError: ReturnType<typeof vi.fn>;
};

const harnesses: Harness[] = [];

async function buildHarness(inputs: TestTransportInputs = {}): Promise<Harness> {
  const error = vi.fn();
  const structuredError = vi.fn();
  const logger: Logger = {
    log: vi.fn(),
    error,
    structuredLog: partialDouble<Logger['structuredLog']>({
      info: vi.fn(), error: structuredError, debug: vi.fn(), warn: vi.fn(),
    }),
  };
  const emitter = new ObservedStateEmitter();
  const projection = new ObservedDeviceStateProjection();
  // Subscribed as the app wires it, so the projection stores what transport publishes.
  emitter.onObservedStateChanged((event) => projection.applyDelta(event));
  emitter.onObservedStateRefresh((event) => projection.applyRefresh(event));
  const transport = createTestDeviceTransport(
    mockHomeyInstance as unknown as Homey.App, logger, inputs, undefined,
    { observedStateDispatcher: emitter.asDispatcher(new ObservedHomePower()) },
  );
  await initWithLiveFeed(transport);
  const harness = { transport, projection, error, structuredError };
  harnesses.push(harness);
  return harness;
}

function expectDeepFrozen(value: unknown, path: string): void {
  if (typeof value !== 'object' || value === null) return;
  expect(Object.isFrozen(value), `${path} is frozen`).toBe(true);
  for (const [key, nested] of Object.entries(value)) expectDeepFrozen(nested, `${path}.${key}`);
}

/**
 * The facet the observer published for a device: shared with transport's own
 * snapshot entry, and frozen all the way down. Returned with a copy of its
 * value, so the caller can show that a held reference keeps that value.
 */
function publishedFacet<K extends SharedFacetKey>(
  h: Harness, deviceId: string, key: K,
): { facet: NonNullable<ProjectedObservedDeviceState[K]>; value: NonNullable<ProjectedObservedDeviceState[K]> } {
  const facet = h.projection.getObservedRecord(deviceId)?.[key];
  if (facet === undefined || facet === null) throw new Error(`expected a published ${String(key)} on ${deviceId}`);
  expect(facet).toBe(h.transport.getSnapshotByDeviceId(deviceId)?.[key]);
  expectDeepFrozen(facet, String(key));
  return { facet, value: structuredClone(facet) };
}

function laterFacet<K extends SharedFacetKey>(
  h: Harness, deviceId: string, key: K,
): ProjectedObservedDeviceState[K] | undefined {
  return h.projection.getObservedRecord(deviceId)?.[key];
}

function expectNothingFailed(h: Harness, logs: LoggerCapture): void {
  expect(h.error).not.toHaveBeenCalled();
  expect(h.structuredError).not.toHaveBeenCalled();
  expect(logs.events.filter((line) => typeof line.level === 'number' && line.level >= PINO_ERROR_LEVEL)).toEqual([]);
}

describe('published observed state stays frozen on the realtime path', () => {
  let logs: LoggerCapture;

  beforeEach(() => {
    // Date only: the live feed's awaits must still resolve.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(READ_AT_MS + 60_000);
    logs = captureLogger('info');
  });

  afterEach(() => {
    for (const harness of harnesses.splice(0)) harness.transport.destroy();
    logs.restore();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('replaces an EV charger\'s state of charge', async () => {
    const h = await buildHarness();
    await seedTransportDevices(h.transport, [homeyDevice({ id: 'ev1', name: 'Charger', class: 'evcharger' }, {
      evcharger_charging: setable(false),
      evcharger_charging_state: 'plugged_in_paused',
      measure_battery: 51,
      measure_power: 0,
    }, READ_AT)]);
    const earlier = publishedFacet(h, 'ev1', 'stateOfCharge');
    expect(earlier.value.report.percent).toBe(51);

    vi.setSystemTime(READ_AT_MS + 120_000);
    await emitCapability('ev1', 'measure_battery', 60);

    const later = laterFacet(h, 'ev1', 'stateOfCharge');
    expect(later).not.toBe(earlier.facet);
    expect(later?.report).toEqual({ percent: 60, observedAtMs: READ_AT_MS + 120_000 });
    expect(later?.level).toMatchObject({ kind: 'known', percent: 60 });
    expect(earlier.facet).toEqual(earlier.value);
    expectNothingFailed(h, logs);
  });

  it('replaces a home battery\'s power, claim and level', async () => {
    const h = await buildHarness();
    const battery = buildSetpointBatteryDevice({ id: 'battery-1', claimValue: 'anti_feed' });
    await seedTransportDevices(h.transport, [battery.toHomeyApiDevice() as HomeyDeviceLike]);
    const power = publishedFacet(h, 'battery-1', 'batteryPower');
    const claim = publishedFacet(h, 'battery-1', 'batteryClaim');
    const level = publishedFacet(h, 'battery-1', 'batteryLevel');
    expect(power.value.signedW).toBe(0);
    expect(claim.value.value).toBe('anti_feed');
    expect(level.value.percent).toBe(55);

    vi.setSystemTime(READ_AT_MS + 120_000);
    await emitCapability('battery-1', 'measure_power', -1500);
    await emitCapability('battery-1', 'target_power_mode', 'homey');
    await emitCapability('battery-1', 'measure_battery', 61);

    expect(laterFacet(h, 'battery-1', 'batteryPower')).toEqual({ signedW: -1500, observedAtMs: READ_AT_MS + 120_000 });
    expect(laterFacet(h, 'battery-1', 'batteryClaim')).toEqual({ value: 'homey', observedAtMs: READ_AT_MS + 120_000 });
    expect(laterFacet(h, 'battery-1', 'batteryLevel')).toEqual({ percent: 61, observedAtMs: READ_AT_MS + 120_000 });
    expect(power.facet).toEqual(power.value);
    expect(claim.facet).toEqual(claim.value);
    expect(level.facet).toEqual(level.value);
    expectNothingFailed(h, logs);
  });

  it('replaces a solar inverter\'s production and limit', async () => {
    const h = await buildHarness();
    await seedTransportDevices(h.transport, [homeyDevice({ id: 'pv', name: 'Inverter', class: 'solarpanel' }, {
      measure_power: -3000,
      target_power: { value: 6000, setable: true, min: 0, max: 6000, step: 1 },
    }, READ_AT)]);
    const earlier = publishedFacet(h, 'pv', 'inverterObservation');
    expect(earlier.value).toMatchObject({ kind: 'watts', production: { value: 3000 }, limit: { value: 6000 } });

    vi.setSystemTime(READ_AT_MS + 120_000);
    await emitCapability('pv', 'target_power', 4000);
    await emitCapability('pv', 'measure_power', -2500);

    const later = laterFacet(h, 'pv', 'inverterObservation');
    expect(later).not.toBe(earlier.facet);
    expect(later).toEqual({
      kind: 'watts',
      production: { value: 2500, observedAtMs: READ_AT_MS + 120_000 },
      limit: { value: 4000, observedAtMs: READ_AT_MS + 120_000 },
      mode: { kind: 'direct' },
    });
    expect(earlier.facet).toEqual(earlier.value);
    expectNothingFailed(h, logs);
  });

  it('replaces a car\'s acknowledged step when its charge limit echoes a new current', async () => {
    const at = (value: unknown) => ({ value, lastUpdated: READ_AT });
    setMockGeolocation(60, 10);
    mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
    try {
      const h = await buildHarness({
        settings: {
          getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_3_phase',
            min: 0, max: 11040, step: 1380, excludeMin: 1, excludeMax: 4140 }),
        },
      });
      const vehicle = { data: { id: 'vehicle-1' } };
      // A car charging at home at 16 A: its limit, current and power were read together.
      await seedTransportDevices(h.transport, [
        homeyDevice({ id: 'battery', name: 'Car battery', class: 'sensor', driverId: 'homey:app:com.tesla.car:battery',
          ...vehicle, capabilities: ['charging_on', 'charging_state', 'measure_charge_power', 'measure_soc_level'] }, {
          charging_on: at(true), charging_state: at('Charging'), measure_soc_level: at(55),
          charging_port_cable: at('IEC'), measure_charge_phases: at(3),
          measure_charge_current_max: at(16), measure_charge_current: at(16), measure_charge_power: at(11),
        }),
        homeyDevice({ id: 'location', name: 'Location', class: 'sensor',
          driverId: 'homey:app:com.tesla.car:location', ...vehicle }, {
          measure_location_latitude: at(60), measure_location_longitude: at(10),
        }),
        homeyDevice({ id: 'car', name: 'Car', class: 'car', driverId: 'homey:app:com.tesla.car:car', ...vehicle }, {
          car_state: at('online'), car_shift_state: at('P'), measure_car_drive_speed: at(0),
        }),
      ]);
      const earlier = publishedFacet(h, 'battery', 'acknowledgedStep');
      expect(earlier.value).toEqual({ stepId: '16a', observedAtMs: READ_AT_MS });

      vi.setSystemTime(READ_AT_MS + 120_000);
      await emitCapability('battery', 'measure_charge_current_max', 8);

      expect(laterFacet(h, 'battery', 'acknowledgedStep'))
        .toEqual({ stepId: '8a', observedAtMs: READ_AT_MS + 120_000 });
      expect(earlier.facet).toEqual(earlier.value);
      expectNothingFailed(h, logs);
    } finally {
      mockHomeyInstance.settings.unset('charging_current_control');
      setMockGeolocation(59.91, 10.75);
    }
  });

  it('replaces a charger\'s stepped-load ladder when a realtime current extends it', async () => {
    // The charger has only been seen reaching 6 A, so its confirmed ladder ends there.
    const baseConfig = { enabled: true, preset: 'ev_charger_3_phase' as const };
    const config = {
      ...baseConfig,
      reachability: buildTargetPowerReachabilityState({ config: baseConfig, maxReachedPowerW: 4140 }),
    };
    const h = await buildHarness({
      settings: { getDeviceTargetPowerConfig: (deviceId) => (deviceId === 'zaptec-go-1' ? config : undefined) },
      nativeWiring: { resolveNativeWiringEnabled: () => true },
    });
    await seedTransportDevices(h.transport, [homeyDevice({
      id: 'zaptec-go-1', name: 'Zaptec Go', class: 'evcharger',
      driverId: 'homey:app:com.zaptec:go', ownerUri: 'homey:app:com.zaptec',
      data: { id: 'zaptec-go-1', installationId: 'inst-1' },
    }, {
      measure_power: 4140,
      available_installation_current: 6,
      charging_button: setable(true),
      charge_mode: 'Charging',
      'alarm_generic.car_connected': true,
    }, READ_AT)]);
    const earlier = publishedFacet(h, 'zaptec-go-1', 'steppedLoadProfile');
    expect(earlier.value.steps.map((step) => step.id)).toEqual(['off', '6a']);
    expect(h.projection.getObservedRecord('zaptec-go-1')?.reportedStepId).toBe('6a');

    await emitCapability('zaptec-go-1', 'available_installation_current', 10);

    const later = h.projection.getObservedRecord('zaptec-go-1');
    expect(later?.reportedStepId).toBe('10a');
    expect(later?.steppedLoadProfile).not.toBe(earlier.facet);
    expect(later?.steppedLoadProfile?.steps.map((step) => step.id)).toEqual(['off', '6a', '8a', '10a']);
    expect(earlier.facet).toEqual(earlier.value);
    // The capture is live: the step change is logged through it.
    expect(logs.findEvent('native_stepped_load_report_changed')).toMatchObject({
      reportedStepId: '10a', level: expect.any(Number),
    });
    expectNothingFailed(h, logs);
  });
});
