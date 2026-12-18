import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import api from '../../api';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES, DAILY_BUDGET_ENABLED,
  MANAGED_DEVICES, OPERATING_MODE_SETTING, PER_DEVICE_EXTERNAL_OFF_HOLD_KEY_PREFIX, RESPECT_EXTERNAL_OFF_DEVICES,
} from '../../lib/utils/settingsKeys';

const DEVICE_ID = 'mechanical-thermostat-relay';
const HOUR_MS = 3_600_000;
const START_MS = Date.UTC(2026, 0, 1, 17);
const DEADLINE_MS = START_MS + 4 * HOUR_MS;

const pump = async (minutes: number) => {
  for (let minute = 0; minute < minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();
  }
};

const readRelayEnergyPlan = async () => {
  const { deferredObjectiveActivePlans } = await api.ui_bootstrap({ homey: mockHomeyInstance as never });
  const plan = deferredObjectiveActivePlans?.plansByDeviceId[DEVICE_ID];
  if (plan?.objectiveKind !== 'energy') throw new Error('Expected an active energy plan for the relay');
  return plan;
};

/** A managed 2 kW relay water heater with a 6 kWh smart task due at DEADLINE_MS. */
const startHeaterTask = async (params: { heaterOn: boolean; heldOff?: boolean; deadlineAtMs?: number }) => {
  const heater = new MockDevice(DEVICE_ID, 'Relay water heater', ['onoff', 'measure_power'], 'socket');
  heater.setSettings({ load: 2_000 });
  await heater.setCapabilityValue('onoff', params.heaterOn);
  await heater.setCapabilityValue('measure_power', params.heaterOn ? 2_000 : 0);
  setMockDrivers({ relays: new MockDriver('relays', [heater]) });
  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(CAPACITY_LIMIT_KW, 10);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(DAILY_BUDGET_ENABLED, false);
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(MANAGED_DEVICES, { [DEVICE_ID]: true });
  settings.set(CONTROLLABLE_DEVICES, { [DEVICE_ID]: true });
  settings.set('capacity_priorities', { Home: { [DEVICE_ID]: 1 } });
  settings.set('price_optimization_enabled', true);
  if (params.heldOff) {
    settings.set(RESPECT_EXTERNAL_OFF_DEVICES, { [DEVICE_ID]: true });
    settings.set(`${PER_DEVICE_EXTERNAL_OFF_HOLD_KEY_PREFIX}${DEVICE_ID}`, true);
  }
  seedHourlyFlowPricesForTests(Date.UTC(2026, 0, 1), Array.from({ length: 24 }, () => 10));
  settings.set(`deferred_objective.${DEVICE_ID}`, {
    enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 6,
    deadlineAtMs: params.deadlineAtMs ?? DEADLINE_MS,
  });
  let wholeHomeW = params.heaterOn ? 2_500 : 500;
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: wholeHomeW } }] }
      : originalGet(path)
  ));
  const app = createApp();
  await app.onInit();
  return {
    heater, app, setWholeHomeW: (watts: number) => { wholeHomeW = watts; },
  };
};

describe('relay energy cutoff through Homey SDK and the real control owner', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(START_MS);
    resetMockHomey();
    setMockDrivers({});
  });
  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    'stays idle', 'starts drawing again', 'starts drawing at the deadline',
  ] as const)('handles a relay that %s after its thermostat cuts off', async (scenario) => {
    const { heater, app, setWholeHomeW } = await startHeaterTask({ heaterOn: true });
    await pump(3);
    expect(app.planService.getTaskDeliveryControl(DEVICE_ID)).toEqual({ kind: 'permitted' });
    const delivery = app.deferredObjectiveEnergyDelivery;
    if (!delivery) throw new Error('Real app must construct its delivery tracker');

    // Only measured power changes: PELS' relay command remains on while its
    // mechanical thermostat cuts the heating element. The meter leaves 9.5 kW.
    setWholeHomeW(500);
    await heater.setCapabilityValue('measure_power', 0);
    await api.ui_refresh_devices({ homey: mockHomeyInstance as never });
    await pump(16);
    expect(app.planService.getTaskDeliveryControl(DEVICE_ID)).toEqual({ kind: 'permitted' });
    expect(await heater.getCapabilityValue('onoff')).toBe(true);
    expect(delivery.deliveryEvidence.getDeliveryEvidence(DEVICE_ID, DEADLINE_MS)).toMatchObject({
      nonDelivery: { kind: 'confirmed' },
      explanation: { kind: 'recorded', primary: { kind: 'blocked', cause: 'device_not_accepting' } },
    });
    const active = app.deferredObjectiveActivePlanRecorder?.getActivePlansSnapshot().plansByDeviceId[DEVICE_ID];
    expect(active?.diagnosticReasonCode).toBe('objective_not_accepting_energy');
    expect(delivery.deliveryEvidence.getDeliveryEvidence(DEVICE_ID, DEADLINE_MS).energyIdle).toEqual({ kind: 'accepted' });
    expect(active?.liveCompletion).toEqual({ kind: 'device_idle' });

    // The clock reaches ready-by with the device still refusing energy.
    await pump(40);
    const settled = app.deferredObjectiveActivePlanRecorder?.getActivePlansSnapshot().plansByDeviceId[DEVICE_ID];
    expect(settled?.latest).toBeDefined();
    expect(settled?.latest?.hours.some((hour) => hour.startsAtMs >= START_MS + HOUR_MS && hour.plannedKWh > 0))
      .toBe(false);
    expect(await heater.getCapabilityValue('onoff')).toBe(true);

    if (scenario === 'starts drawing again') {
      const deliveredBefore = (await readRelayEnergyPlan()).deliveredKWh;
      setWholeHomeW(2_500);
      await heater.setCapabilityValue('measure_power', 2_000);
      await api.ui_refresh_devices({ homey: mockHomeyInstance as never });
      await pump(10);
      const reopened = await readRelayEnergyPlan();
      const resumed = app.deferredObjectiveActivePlanRecorder?.getActivePlansSnapshot().plansByDeviceId[DEVICE_ID];
      expect(resumed?.liveCompletion.kind).toBe('unmet');
      expect(reopened).not.toHaveProperty('liveCompletion');
      expect(['on_track', 'at_risk', 'cannot_meet']).toContain(reopened.report.status);
      expect(reopened.deliveredKWh).toBeGreaterThan(deliveredBefore);
      await pump(55);
      const rebooked = app.deferredObjectiveActivePlanRecorder?.getActivePlansSnapshot().plansByDeviceId[DEVICE_ID];
      expect(rebooked?.latest?.hours.some((hour) => hour.endsAtMs > Date.now() && hour.plannedKWh > 0)).toBe(true);
      return;
    }

    if (scenario === 'starts drawing at the deadline') {
      await pump(Math.ceil((DEADLINE_MS - Date.now()) / 60_000) - 1);
      await vi.advanceTimersByTimeAsync(DEADLINE_MS - Date.now() - 1_000);
      setWholeHomeW(2_500);
      await heater.setCapabilityValue('measure_power', 2_000);
      await api.ui_refresh_devices({ homey: mockHomeyInstance as never });
      await drainPending();
      expect(delivery.deliveryEvidence.getDeliveryEvidence(DEVICE_ID, DEADLINE_MS).energyIdle).toEqual({ kind: 'accepted' });
    }
    const outcome = scenario === 'stays idle' ? 'device_idle' : 'missed';
    await pump(Math.ceil((DEADLINE_MS - Date.now()) / 60_000) + 1);
    const history = await api.ui_deferred_objective_history({ homey: mockHomeyInstance as never });
    expect(history.entriesByDeviceId[DEVICE_ID]).toEqual([
      expect.objectContaining({
        outcome,
        deliveryExplanation: {
          kind: 'recorded', primary: { kind: 'blocked', cause: 'device_not_accepting' },
          contributors: expect.any(Array), intervals: expect.any(Array),
        },
      }),
    ]);
    expect(JSON.stringify(history.entriesByDeviceId[DEVICE_ID][0].deliveryExplanation)).not.toContain('capacity_limited');
    expect(mockHomeyInstance.flow._triggerCardTriggers.deadline_ended?.[0]?.tokens)
      .toMatchObject({ outcome, shortfall_known: true });
  });

  it.each([false, true])('records the same shortfall after a quiet interval (restart: %s)', async (restart) => {
    const deadlineAtMs = START_MS + 30 * 60_000;
    const { heater, app, setWholeHomeW } = await startHeaterTask({ heaterOn: true, deadlineAtMs });
    await pump(2);
    setWholeHomeW(500);
    await heater.setCapabilityValue('measure_power', 0);
    await api.ui_refresh_devices({ homey: mockHomeyInstance as never });
    await pump(1);
    const before = (await readRelayEnergyPlan()).deliveredKWh;
    expect(before).toBeGreaterThan(0);

    if (restart) {
      await app.onUninit();
      await createApp().onInit();
      await drainPending();
    }
    await pump(Math.ceil((deadlineAtMs - Date.now()) / 60_000) + 1);
    const history = await api.ui_deferred_objective_history({ homey: mockHomeyInstance as never });
    const entry = history.entriesByDeviceId[DEVICE_ID]?.[0];
    expect(entry).toMatchObject({ outcome: 'device_idle', startProgressValue: 0 });
    expect(entry?.finalProgressValue).toBeCloseTo(before, 8);
    expect(entry?.deliveredKWh).toBeCloseTo(before, 8);
  });

  it('ends a run as device idle when a brief hold at its start precedes the cut-off', async () => {
    // "Leave off until turned on again" holds the heater for the task's first
    // tick, until its booked hour ends the hold. That is not why the run ends
    // short: the heater later fills and its thermostat cuts out with the relay on.
    const { heater, app, setWholeHomeW } = await startHeaterTask({ heaterOn: false, heldOff: true });
    await pump(3);
    const delivery = app.deferredObjectiveEnergyDelivery;
    if (!delivery) throw new Error('Real app must construct its delivery tracker');
    expect(await heater.getCapabilityValue('onoff')).toBe(true);
    expect(delivery.deliveryEvidence.getDeliveryEvidence(DEVICE_ID, DEADLINE_MS).explanation)
      .toMatchObject({ contributors: ['uncontrolled'] });
    setWholeHomeW(2_500);
    await heater.setCapabilityValue('measure_power', 2_000);
    await api.ui_refresh_devices({ homey: mockHomeyInstance as never });
    await pump(30);

    setWholeHomeW(500);
    await heater.setCapabilityValue('measure_power', 0);
    await api.ui_refresh_devices({ homey: mockHomeyInstance as never });
    await pump(Math.ceil((DEADLINE_MS - Date.now()) / 60_000) + 1);

    const history = await api.ui_deferred_objective_history({ homey: mockHomeyInstance as never });
    expect(history.entriesByDeviceId[DEVICE_ID]).toEqual([expect.objectContaining({ outcome: 'device_idle' })]);
    expect(mockHomeyInstance.flow._triggerCardTriggers.deadline_ended?.[0]?.tokens)
      .toMatchObject({ outcome: 'device_idle' });
  });
});
