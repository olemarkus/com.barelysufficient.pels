import Homey from 'homey';
import { describe, expect, it, vi } from 'vitest';
import { getLogger } from '../../lib/logging/logger';
import {
  createTestDeviceTransport,
  initWithLiveFeed,
  onObservedState,
  seedTransportDevices,
} from '../helpers/deviceTransportHarness';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { readRuntimeDevice } from '../../lib/planInput/runtimeDeviceRead';
import { readFlowDevices } from '../../lib/device/deviceFlowRead';
import { projectDeviceDescriptor } from '../../lib/device/deviceDescriptorProjection';
import { DeviceConfigurationStore } from '../../lib/device/deviceConfiguration';
import { projectObservedState } from '../../lib/device/observedStateProjection';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import type { PendingSteppedLoad, SteppedLoadProfile } from '../../packages/contracts/src/types';
import { ObservedDeviceStateProjection } from '../../lib/observer/observedDeviceStateProjection';
import { decorateSnapshotWithDeviceControl } from '../../lib/planInput/deviceControlProjection';
import { buildSteppedSettleSnapshot } from '../../lib/observer/steppedSettleSnapshot';
import { syncSteppedCommands } from '../../lib/executor/syncSteppedCommands';
import { resolveSteppedCommandAttempt } from '../../lib/executor/steppedCommandAttempt';
import { steppedStoresForTest } from '../helpers/steppedStores';
import {
  buildTargetPowerReachabilityState, type TargetPowerConfigWithReachability,
} from '../../lib/device/targetPowerReachability';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { isSteppedLoadCommandInFlight } from '../../lib/ports/steppedCommand';

const savedProfile: SteppedLoadProfile = {
  steps: [
    { id: 'Low', planningPowerW: 1250 },
    { id: 'Medium', planningPowerW: 1750 },
    { id: 'Max', planningPowerW: 3000 },
  ],
};

const heater = (): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'heater',
  name: 'Connected 300',
  class: 'heater',
  driverId: 'homey:app:com.myuplink:hoiax',
  capabilities: ['measure_power', 'onoff', 'max_power_3000'],
  capabilitiesObj: {
    measure_power: { value: 1671, lastUpdated: '2026-09-30T08:00:00.000Z' },
    onoff: { value: true, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
    max_power_3000: { value: '2', setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
  },
  available: true,
  ready: true,
});

const logger: Logger = {
  log: vi.fn(),
  error: vi.fn(),
  structuredLog: getLogger('devices'),
};

const transportForHeater = (nativeEnabled: boolean) => createTestDeviceTransport(
  mockHomeyInstance as unknown as Homey.App,
  logger,
  {
    settings: { getDeviceControlProfile: () => savedProfile },
    nativeWiring: { resolveNativeWiringEnabled: () => nativeEnabled },
  },
);

/** The heater's owner configuration, which a spec may change between two refreshes. */
const configurableHeaterTransport = (initial: { savedProfile?: SteppedLoadProfile; nativeEnabled: boolean }) => {
  const owner = { ...initial };
  const transport = createTestDeviceTransport(
    mockHomeyInstance as unknown as Homey.App,
    logger,
    {
      settings: { getDeviceControlProfile: () => owner.savedProfile },
      nativeWiring: { resolveNativeWiringEnabled: () => owner.nativeEnabled },
    },
  );
  return { transport, owner };
};

describe('device owner control resolution', () => {
  it('holds a saved ladder at Default until both Flow cards are detected and drops it when one is removed', async () => {
    let setup: PendingSteppedLoad['reason'] | 'ready' = 'missing_report';
    const trigger = vi.fn().mockResolvedValue(undefined);
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
      settings: { getDeviceControlProfile: () => savedProfile },
      nativeWiring: { steppedLoadFlowSetup: () => setup },
    }, undefined, { getFlowTriggerCard: () => ({ trigger }) });
    const device = heater();
    const [pending] = await seedTransportDevices(transport, [device]);

    expect(pending.pendingSteppedLoad).toEqual({ profile: savedProfile, reason: 'missing_report' });
    expect(pending.steppedLoadProfile).toBeUndefined();
    expect(pending.binaryControl?.on).toBe(true);
    expect(transport.reportSteppedLoadActualStep(device.id, 'Low')).toEqual({ kind: 'flow_cards_pending' });

    setup = 'ready';
    const [active] = await seedTransportDevices(transport, [device]);
    expect(active.pendingSteppedLoad).toBeUndefined();
    expect(active.steppedLoadProfile).toEqual(savedProfile);
    expect(transport.reportSteppedLoadActualStep(device.id, 'Low').kind).toBe('accepted');

    const command = {
      deviceId: device.id, profile: savedProfile, desiredStepId: 'Medium', planningPowerW: 1750, planningCurrentA: 0,
    };
    await expect(transport.requestSteppedLoadStep(command)).resolves.toMatchObject({ requested: true, transport: 'flow' });
    expect(trigger).toHaveBeenCalledTimes(1);

    setup = 'missing_trigger';
    // The Flow scan can revoke the route before transport re-parses its snapshot.
    await expect(transport.requestSteppedLoadStep(command)).resolves.toEqual({ requested: false, reason: 'command_unavailable' });
    expect(trigger).toHaveBeenCalledTimes(1);
    const [unwired] = await seedTransportDevices(transport, [device]);
    expect(unwired.steppedLoadProfile).toBeUndefined();
    expect(unwired.pendingSteppedLoad?.reason).toBe('missing_trigger');
  });

  it('uses the current descriptor ladder for Flow reads while an older observed profile remains', async () => {
    const { transport, owner } = configurableHeaterTransport({ savedProfile, nativeEnabled: false });
    const [previous] = await seedTransportDevices(transport, [heater()]);
    const previousObserved = projectObservedState(previous);
    owner.nativeEnabled = true;
    const [current] = await seedTransportDevices(transport, [heater()]);
    const [flow] = readFlowDevices([projectDeviceDescriptor(current)], () => previousObserved);
    const { store } = steppedStoresForTest();
    const decorated = decorateSnapshotWithDeviceControl(flow, store, false, false);

    expect(decorated.steppedLoadProfile).toEqual(current.steppedLoadProfile);
    expect(decorated.steppedLoadProfile).not.toEqual(savedProfile);
  });

  it('removes an observed Flow ladder after its owner disables stepped control', async () => {
    const { transport, owner } = configurableHeaterTransport({ savedProfile, nativeEnabled: true });
    const [previous] = await seedTransportDevices(transport, [heater()]);
    const previousObserved = projectObservedState(previous);
    owner.savedProfile = undefined;
    owner.nativeEnabled = false;
    const [current] = await seedTransportDevices(transport, [heater()]);
    const [flow] = readFlowDevices([projectDeviceDescriptor(current)], () => previousObserved);
    const { store } = steppedStoresForTest();
    const decorated = decorateSnapshotWithDeviceControl(flow, store, false, false);

    expect(decorated.controlModel).toBe(current.controlModel);
    expect(decorated).not.toHaveProperty('steppedLoadProfile');
  });

  it.each(['same preset', 'new phase count'] as const)(
    'retains confirmed EV capacity when merging newer telemetry under %s', async (change) => {
      const baseConfig = { preset: 'ev_charger_1_phase' as const, max: 7360 };
      let config: TargetPowerConfigWithReachability = { ...baseConfig, reachability: buildTargetPowerReachabilityState({
        config: baseConfig, maxReachedPowerW: 6440,
      }) };
      const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
        settings: { getDeviceTargetPowerConfig: () => config },
      });
      const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
        id: 'charger', name: 'Native charger', class: 'evcharger',
        capabilities: ['measure_power', 'onoff', 'target_power', 'evcharger_charging_state'],
        capabilitiesObj: {
          measure_power: { value: 1380, lastUpdated: '2026-09-30T08:00:00.000Z' },
          onoff: { value: true, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
          target_power: { value: 1380, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
          evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-09-30T08:00:00.000Z' },
        },
        available: true, ready: true,
      };
      await initWithLiveFeed(transport);
      await seedTransportDevices(transport, [device]);
      await emitCapability('charger', 'target_power', 1380);
      const realtimeStepObservedAtMs = transport.getSnapshotByDeviceId('charger')?.reportedStepObservedAtMs;
      const nextDevice = { ...device, capabilitiesObj: { ...device.capabilitiesObj } };
      if (change === 'new phase count') {
        config = { preset: 'ev_charger_3_phase', max: 22080 };
        config = { ...config, reachability: buildTargetPowerReachabilityState({
          config, maxReachedPowerW: 19320,
        }) };
        nextDevice.capabilitiesObj.target_power = {
          value: 4140, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z',
        };
      }
      const [next] = await seedTransportDevices(transport, [nextDevice]);

      if (change === 'same preset') {
        expect(next.reportedStepId).toBe('6a');
        expect(next.reportedStepObservedAtMs).toBe(realtimeStepObservedAtMs);
        expect(next.steppedLoadProfile?.steps.at(-1)?.id).toBe('28a');
        expect(next.steppedLoadProfile?.steps.at(-1)?.planningPowerW).toBe(6440);
      } else {
        // The old phase count's rung is not carried onto the new ladder: the
        // read's own report stands, dated when Homey stamped it.
        expect(next).toMatchObject({
          reportedStepId: '6a',
          reportedStepPowerW: 4140,
          reportedStepObservedAtMs: Date.parse('2026-09-30T08:00:00.000Z'),
        });
      }
    },
  );

  it('preserves the native step event timestamp across unrelated power updates', async () => {
    const transport = transportForHeater(true);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [heater()]);
    const observer = new ObservedDeviceStateProjection();
    onObservedState(transport, (event) => observer.applyDelta(event));
    const nowMs = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    try {
      await emitCapability('heater', 'max_power_3000', '2');
      clock.mockReturnValue(nowMs + 2000);
      await emitCapability('heater', 'measure_power', 1600);

      expect(observer.getObservedState('heater')).toMatchObject({
        reportedStepId: 'medium', reportedStepObservedAtMs: nowMs,
      });
      const runtime = readRuntimeDevice(
        transport.deviceConfigurationStore.get('heater'), observer.getObservedState('heater'),
      );
      expect(buildSteppedSettleSnapshot([runtime!])[0]?.steppedCommandConfirmation).toEqual({
        state: 'observed', observedStepId: 'medium', observedAtMs: nowMs,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('confirms native feedback through Observer and runtime composition without reviving retries', async () => {
    const transport = transportForHeater(true);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [heater()]);
    const observer = new ObservedDeviceStateProjection();
    onObservedState(transport, (event) => observer.applyDelta(event));
    const { store } = steppedStoresForTest();
    const nowMs = Date.now();
    store.markDesiredStepIssued({ deviceId: 'heater', desiredStepId: 'medium', issuedAtMs: nowMs - 1000 });

    await emitCapability('heater', 'max_power_3000', '2');
    const runtime = readRuntimeDevice(transport.deviceConfigurationStore.get('heater'), observer.getObservedState('heater'));
    expect(runtime).toBeDefined();
    const projected = decorateSnapshotWithDeviceControl(runtime!, store, false, false);
    expect(projected).toMatchObject({ reportedStepId: 'medium', selectedStepId: 'medium' });
    expect(projected).not.toHaveProperty('suggestedSteppedLoadProfile');
    const devices = buildSteppedSettleSnapshot([projected]);
    expect(devices[0]?.steppedCommandConfirmation).toMatchObject({ state: 'observed', observedStepId: 'medium' });
    syncSteppedCommands({ store, devices, nowMs });
    syncSteppedCommands({ store, devices, nowMs: nowMs + 30 * 60 * 1000 });

    const desired = store.getDesired('heater');
    expect(desired).toMatchObject({ stepId: 'medium', status: 'success', retryCount: 0 });
    expect(isSteppedLoadCommandInFlight(store.getDesired('heater')?.status)).toBe(false);
    expect(resolveSteppedCommandAttempt(desired, projected.steppedLoadProfile!, 'medium', nowMs + 30 * 60 * 1000)).toBeNull();
  });

  it('publishes the active native ladder with its matching observation through the runtime configuration seam', async () => {
    const transport = transportForHeater(true);
    const [snapshot] = await seedTransportDevices(transport, [heater()]);
    const configurations = new DeviceConfigurationStore();
    configurations.set(snapshot);
    const configuration = configurations.get('heater');
    const observed = projectObservedState(snapshot);

    expect(configuration?.controlModel).toBe('stepped_load');
    expect(configuration).toMatchObject({
      steppedLoadProfile: { steps: expect.arrayContaining([{ id: 'medium', planningPowerW: 1750 }]) },
    });
    expect(observed.reportedStepId).toBe('medium');
    expect(configuration).not.toHaveProperty('suggestedSteppedLoadProfile');
    expect(configuration).not.toHaveProperty('profiles');
    expect(configuration).not.toHaveProperty('nativeWriteCapabilities');
  });

  it('uses the saved Flow ladder only when native control is disabled', async () => {
    const transport = transportForHeater(false);
    const parsed = await seedTransportDevices(transport, [heater()]);

    expect(transport.deviceConfigurationStore.get('heater')).toMatchObject({
      controlModel: 'stepped_load', steppedLoadProfile: savedProfile,
    });
    expect(transport.reportSteppedLoadActualStep('heater', 'Medium')).toMatchObject({
      kind: 'accepted',
      profile: savedProfile,
      observation: { deviceId: 'heater', stepId: 'Medium', planningPowerW: 1750 },
    });
    expect(transport.reportSteppedLoadActualStep('heater', 'medium')).toEqual({ kind: 'invalid' });
    expect(parsed[0].reportedStepId).toBe('Medium');
  });

  it('rejects Flow reports while native authority is active without changing accepted evidence', async () => {
    const transport = transportForHeater(true);
    const parsed = await seedTransportDevices(transport, [heater()]);
    const previous = projectObservedState(parsed[0]);

    expect(transport.reportSteppedLoadActualStep('heater', 'Medium', 1750)).toEqual({ kind: 'native_control' });
    expect(projectObservedState(parsed[0])).toEqual(previous);
  });

  it('leaves accepted Flow evidence and configuration untouched for malformed and stale reports', async () => {
    const transport = transportForHeater(false);
    const parsed = await seedTransportDevices(transport, [heater()]);
    expect(transport.reportSteppedLoadActualStep('heater', 'Medium')).toMatchObject({ kind: 'accepted' });
    const previous = projectObservedState(parsed[0]);
    const previousConfiguration = transport.deviceConfigurationStore.get('heater');

    expect(transport.reportSteppedLoadActualStep('heater', 'Medium', Number.NaN)).toEqual({ kind: 'invalid' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      expect(transport.reportSteppedLoadActualStep('heater', 'Low', 1250)).toEqual({ kind: 'unchanged' });
    } finally {
      clock.mockRestore();
    }
    expect(projectObservedState(parsed[0])).toEqual(previous);
    expect(transport.deviceConfigurationStore.get('heater')).toBe(previousConfiguration);
  });

  it('does not carry a Flow observation into a newly enabled native configuration', async () => {
    const { transport, owner } = configurableHeaterTransport({ savedProfile, nativeEnabled: false });
    await seedTransportDevices(transport, [heater()]);
    expect(transport.reportSteppedLoadActualStep('heater', 'Low')).toMatchObject({ kind: 'accepted' });
    owner.nativeEnabled = true;
    const [next] = await seedTransportDevices(transport, [heater()]);

    expect(next.reportedStepId).toBe('medium');
    expect(next.steppedLoadProfile?.steps.map((step) => step.id)).toEqual(['off', 'low', 'medium', 'max']);
  });

  it.each([
    ['inside the ladder', '16a', 3_600, 3_680],
    ['just below the lowest rung', '6a', 1_320, 1_380],
  ])('keeps a measured EV draw %s as its rung across a refresh', async (_case, stepId, reportedW, rungW) => {
    // The report card names the rung a measured draw is on. A refresh re-parses
    // the charger without that report and must carry the rung forward.
    const baseConfig = { enabled: true, preset: 'ev_charger_1_phase' as const, max: 7_360 };
    const config: TargetPowerConfigWithReachability = { ...baseConfig, reachability: buildTargetPowerReachabilityState({
      config: baseConfig, maxReachedPowerW: 5_520,
    }) };
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
      settings: { getDeviceTargetPowerConfig: () => config },
    });
    const charger: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'charger', name: 'Flow charger', class: 'evcharger',
      capabilities: ['measure_power', 'evcharger_charging', 'evcharger_charging_state'],
      capabilitiesObj: {
        measure_power: { value: reportedW, lastUpdated: '2026-09-30T08:00:00.000Z' },
        evcharger_charging: { value: true, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
        evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-09-30T08:00:00.000Z' },
      },
      available: true, ready: true,
    };
    const [previous] = await seedTransportDevices(transport, [charger]);
    const ladder = previous.steppedLoadProfile;
    expect(transport.reportSteppedLoadActualStep('charger', stepId)).toMatchObject({ kind: 'accepted' });
    const [next] = await seedTransportDevices(transport, [charger]);

    expect(next).toMatchObject({ reportedStepId: stepId, reportedStepPowerW: rungW });
    expect(next.steppedLoadProfile).toEqual(ladder);
  });

  it('does not retain a step removed by a Flow profile edit', async () => {
    const { transport, owner } = configurableHeaterTransport({ savedProfile, nativeEnabled: false });
    await seedTransportDevices(transport, [heater()]);
    expect(transport.reportSteppedLoadActualStep('heater', 'Medium')).toMatchObject({ kind: 'accepted' });
    owner.savedProfile = { steps: [{ id: 'Low', planningPowerW: 1250 }, { id: 'Max', planningPowerW: 3000 }] };
    const [next] = await seedTransportDevices(transport, [heater()]);

    expect(next.steppedLoadProfile).toEqual(owner.savedProfile);
    expect(next.reportedStepId).toBeUndefined();
    expect(next.reportedStepPowerW).toBeUndefined();
  });

  it('removes an observed ladder when the accepted configuration no longer has stepped control', async () => {
    const { transport, owner } = configurableHeaterTransport({ savedProfile, nativeEnabled: true });
    const [oldNative] = await seedTransportDevices(transport, [heater()]);
    const oldObserved = projectObservedState(oldNative);
    owner.savedProfile = undefined;
    owner.nativeEnabled = false;
    await seedTransportDevices(transport, [heater()]);

    const runtime = readRuntimeDevice(transport.deviceConfigurationStore.get('heater'), oldObserved);

    expect(runtime?.controlModel).toBe('binary_power');
    expect(runtime).not.toHaveProperty('steppedLoadProfile');
  });

  it('withholds rejected binary control while preserving the native ladder and valid new power', async () => {
    const transport = transportForHeater(true);
    await initWithLiveFeed(transport);
    const [snapshot] = await seedTransportDevices(transport, [heater()]);
    const configuration = transport.deviceConfigurationStore.get('heater');
    const previous = projectObservedState(snapshot);

    emitDeviceUpdate({ ...heater(), capabilitiesObj: {
      ...heater().capabilitiesObj,
      onoff: { value: true },
      measure_power: { value: 2150, lastUpdated: '2026-09-30T08:10:00.000Z' },
    } });

    expect(transport.deviceConfigurationStore.get('heater')).toEqual({
      ...configuration,
      binaryControllable: false,
      canSetControl: undefined,
      capabilities: configuration?.capabilities?.filter(id => id !== 'onoff'),
    });
    const next = transport.getSnapshotByDeviceId('heater')!;
    expect(next.binaryCapabilityId).toBeUndefined();
    expect(next.binaryControl).toBeUndefined();
    expect(next.binaryControlObservation).toBeUndefined();
    expect(next.capabilities).not.toContain('onoff');
    expect(next.steppedLoadProfile).toEqual(snapshot.steppedLoadProfile);
    expect(next.reportedStepId).toBe(snapshot.reportedStepId);
    expect(next.measuredPowerKw).toBe(2.15);
    expect(next.available).toBe(true);
    expect(transport.canTurnOnDevice('heater')).toBe(false);
    for (const desired of [true, false]) {
      await expect(transport.requestBinaryControl('heater', desired, vi.fn()))
        .rejects.toThrow('No binary control binding');
    }
    expect(projectObservedState(next)).not.toEqual(previous);
  });

  it('keeps Easee native feedback authoritative over an alternate installation-current source', async () => {
    const transport = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      logger,
      {
        settings: { getDeviceTargetPowerConfig: () => ({ preset: 'ev_charger_1_phase', max: 7360 }) },
        nativeWiring: { resolveNativeWiringEnabled: () => true },
      },
    );
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'easee', name: 'Easee', class: 'evcharger', driverId: 'homey:app:no.easee:charger',
      capabilities: ['onoff', 'measure_power', 'target_charger_current', 'available_installation_current',
        'evcharger_charging', 'evcharger_charging_state'],
      capabilitiesObj: {
        onoff: { value: true, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
        measure_power: { value: 3600, lastUpdated: '2026-09-30T08:00:00.000Z' },
        target_charger_current: { value: 16, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
        available_installation_current: { value: 32, lastUpdated: '2026-09-30T08:00:00.000Z' },
        evcharger_charging: { value: true, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
        evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-09-30T08:00:00.000Z' },
      },
      available: true, ready: true,
    };
    await initWithLiveFeed(transport);
    const [snapshot] = await seedTransportDevices(transport, [device]);
    const configuration = transport.deviceConfigurationStore.get('easee');

    await emitCapability('easee', 'available_installation_current', 32);

    expect(snapshot.reportedStepId).toBe('16a');
    expect(transport.deviceConfigurationStore.get('easee')).toBe(configuration);
    await emitCapability('easee', 'target_charger_current', 3);
    expect(snapshot.reportedStepId).toBe('off');
    expect(snapshot.reportedStepPowerW).toBe(0);
  });

  it('reads a Futurehome charger step from its current-limit setting, including a settings-only update', async () => {
    const transport = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      logger,
      { settings: { getDeviceTargetPowerConfig: () => ({ preset: 'ev_charger_1_phase', max: 7360 }) } },
    );
    const device = (currentLimit: unknown): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
      id: 'futurehome', name: 'Futurehome', class: 'evcharger', driverId: 'homey:app:no.futurehome:ev_charger',
      capabilities: ['measure_power', 'evcharger_charging', 'evcharger_charging_state'],
      capabilitiesObj: {
        measure_power: { value: 3680, lastUpdated: '2026-09-30T08:00:00.000Z' },
        evcharger_charging: { value: true, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
        evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-09-30T08:00:00.000Z' },
      },
      settings: { phases: 'one', currentLimit, autoCharge: true },
      available: true, ready: true,
    });
    await initWithLiveFeed(transport);
    const nowMs = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    try {
      const [snapshot] = await seedTransportDevices(transport, [device(16)]);
      expect(snapshot).toMatchObject({ reportedStepId: '16a', reportedStepObservedAtMs: nowMs });
      const observer = new ObservedDeviceStateProjection();
      onObservedState(transport, (event) => observer.applyDelta(event));
      const { store } = steppedStoresForTest();
      store.markDesiredStepIssued({ deviceId: 'futurehome', desiredStepId: '10a', issuedAtMs: nowMs + 500 });

      // A power-only update repeats the old limit: no new date, no confirmation.
      clock.mockReturnValue(nowMs + 1000);
      emitDeviceUpdate({ ...device(16), capabilitiesObj: { ...device(16).capabilitiesObj,
        measure_power: { value: 3600, lastUpdated: '2026-09-30T08:00:01.000Z' } } });
      expect(transport.getSnapshotByDeviceId('futurehome')?.reportedStepObservedAtMs).toBe(nowMs);

      // The vendor saves the new limit: a settings-only update reaches the observer, dated.
      clock.mockReturnValue(nowMs + 2000);
      emitDeviceUpdate(device(10));
      expect(observer.getObservedState('futurehome')).toMatchObject({
        reportedStepId: '10a', reportedStepObservedAtMs: nowMs + 2000,
      });
      const runtime = readRuntimeDevice(
        transport.deviceConfigurationStore.get('futurehome'), observer.getObservedState('futurehome'),
      );
      const devices = buildSteppedSettleSnapshot([decorateSnapshotWithDeviceControl(runtime!, store, false, false)]);
      syncSteppedCommands({ store, devices, nowMs: nowMs + 2000 });
      expect(store.getDesired('futurehome')).toMatchObject({ stepId: '10a', status: 'success' });

      // A value the charger cannot hold is no reading: the last accepted one stands.
      clock.mockReturnValue(nowMs + 3000);
      emitDeviceUpdate(device(40));
      expect(transport.getSnapshotByDeviceId('futurehome')).toMatchObject({
        reportedStepId: '10a', reportedStepObservedAtMs: nowMs + 2000,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('reads an OSO water heater as a setpoint-only heater whose heating flag is not a switch', async () => {
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
    const stamp = '2026-09-30T08:00:00.000Z';
    const oso: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'oso', name: 'OSO', class: 'other', driverId: 'homey:app:no.osoincharge:water-heater',
      capabilities: ['onoff', 'measure_power', 'measure_temperature', 'target_temperature', 'meter_power',
        'water_heater_heating', 'water_heater_mode'],
      capabilitiesObj: {
        onoff: { value: false, setable: true, lastUpdated: stamp },
        measure_power: { value: 0, lastUpdated: stamp },
        measure_temperature: { value: 58, lastUpdated: stamp },
        target_temperature: { value: 65, setable: true, min: 10, max: 75, units: '°C', lastUpdated: stamp },
        meter_power: { value: 1234.5, lastUpdated: stamp },
        water_heater_heating: { value: 'off', lastUpdated: stamp },
        water_heater_mode: { value: 'auto', lastUpdated: stamp },
      },
      available: true, ready: true,
    };
    await initWithLiveFeed(transport);
    const [snapshot] = await seedTransportDevices(transport, [oso]);
    expect(snapshot).toMatchObject({
      deviceClass: 'heater', deviceType: 'temperature', binaryCapabilityId: undefined, binaryControl: undefined,
      powerCapable: true,
      targets: [{ id: 'target_temperature', value: 65 }],
    });
    expect(snapshot?.capabilities).not.toContain('onoff');
    expect(transport.deviceConfigurationStore.get('oso')).toMatchObject({
      controlModel: 'temperature_target', binaryControllable: false,
    });

    // The element starting to heat is draw, not a switch PELS turned on.
    await emitCapability('oso', 'onoff', true);
    await emitCapability('oso', 'measure_power', 3000);
    expect(transport.getSnapshotByDeviceId('oso')).toMatchObject({ binaryControl: undefined, measuredPowerKw: 3 });
  });

  it('withholds only a null capability from an OSO read, as from any device read as Homey reports it', async () => {
    // OSO copies cloud fields straight into capabilities, so a field the cloud
    // omits reads null. The rest of the read still stands.
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
    const stamp = '2026-09-30T08:00:00.000Z';
    // Homey's wire shape: the typed fixture map has no room for a null value.
    const omittedByCloud: Record<string, { value: null; lastUpdated: string }> = {
      meter_power: { value: null, lastUpdated: stamp },
    };
    const oso: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'oso', name: 'OSO', class: 'other', driverId: 'homey:app:no.osoincharge:water-heater',
      capabilities: ['onoff', 'measure_power', 'measure_temperature', 'target_temperature', 'meter_power'],
      capabilitiesObj: {
        onoff: { value: false, setable: true, lastUpdated: stamp },
        measure_power: { value: 0, lastUpdated: stamp },
        measure_temperature: { value: 58, lastUpdated: stamp },
        target_temperature: { value: 65, setable: true, min: 10, max: 75, units: '°C', lastUpdated: stamp },
        ...omittedByCloud,
      },
      available: true, ready: true,
    };
    await initWithLiveFeed(transport);
    const [snapshot] = await seedTransportDevices(transport, [oso]);
    expect(snapshot).toMatchObject({
      deviceClass: 'heater', deviceType: 'temperature', powerCapable: true,
      targets: [{ id: 'target_temperature', value: 65 }],
    });
  });

  it('admits exact EV feedback through the owner and publishes the extended confirmed ladder before notifications', async () => {
    const notifiedProfiles: SteppedLoadProfile[] = [];
    const transport = createTestDeviceTransport(
      mockHomeyInstance as unknown as Homey.App,
      logger,
      {
        settings: { getDeviceTargetPowerConfig: () => ({ preset: 'ev_charger_1_phase', max: 7360 }) },
      },
      undefined,
      { onSnapshotMutated: (snapshot) => {
        const configuration = transport.deviceConfigurationStore.get(snapshot.id);
        if (configuration?.controlModel === 'stepped_load') notifiedProfiles.push(configuration.steppedLoadProfile);
      } },
    );
    const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS,
      id: 'charger', name: 'Flow charger', class: 'evcharger',
      capabilities: ['measure_power', 'onoff', 'evcharger_charging_state'],
      capabilitiesObj: {
        measure_power: { value: 1380, lastUpdated: '2026-09-30T08:00:00.000Z' },
        onoff: { value: true, setable: true, lastUpdated: '2026-09-30T08:00:00.000Z' },
        evcharger_charging_state: { value: 'plugged_in_charging', lastUpdated: '2026-09-30T08:00:00.000Z' },
      },
      available: true, ready: true,
    };
    await seedTransportDevices(transport, [device]);

    const result = transport.reportSteppedLoadActualStep('charger', '25a', 5750);

    expect(result).toMatchObject({ kind: 'accepted', observation: { stepId: '25a', planningPowerW: 5750 } });
    expect(notifiedProfiles.at(-1)).toMatchObject({
      steps: expect.arrayContaining([
        { id: '24a', planningPowerW: 5520, planningCurrentA: 24 },
        { id: '25a', planningPowerW: 5750, planningCurrentA: 25 },
      ]),
    });
    expect(transport.reportSteppedLoadActualStep('charger', '25a', 5980)).toEqual({ kind: 'invalid' });
    expect(transport.reportSteppedLoadActualStep('charger', '33a')).toEqual({ kind: 'invalid' });
  });
});
