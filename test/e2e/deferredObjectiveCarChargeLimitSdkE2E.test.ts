// SDK-boundary e2e for an EV smart task capped at its car's own charge limit.
//
// WHAT THIS PROBES: an 80% task whose car's own charge limit is 70% plans to
// 70%, and a car stopped there reads Device idle instead of met, keeping the
// requested 80% as its recorded target. Once the task is over, ordinary control
// leaves the charger off at the car's limit until the limit is raised.
//
// HOW IT IS SIMULATED: through real Homey signals only. The car's limit is the
// one its Homey app reports (the Polestar app's charge-limit capability, 70 %);
// two earlier stops at 75 % in the persisted probe state must not override it,
// since a limit inferred from stops never sizes a smart task. The car is
// ticked for the charger, links on a coincident plug-in, and lends its battery
// level with the reported limit. Nothing inside PELS is mocked: the cap has to travel from the
// probe through the transport, the observer and the plan device to the smart
// task, and the outcome is read back through the settings-UI history endpoint.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import {
  cleanupApps, createApp, seedStoredEvCarLinkForTests,
} from '../utils/appTestUtils';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';
import { formatPlanHistoryPostmortem } from '../../packages/shared-domain/src/deferredPlanHistoryPostmortem';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  EV_CAR_ASSOCIATIONS,
  MANAGED_DEVICES,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import type { DeviceStateOfChargeSnapshot } from '../../packages/contracts/src/types';

const CAR_ID = 'polestar';
const CHARGER_ID = 'elbillader';
const CHARGING_PATH = `manager/devices/device/${CHARGER_ID}/capability/evcharger_charging`;
const BOOT_MS = Date.UTC(2026, 8, 26, 0, 15, 0);
const DEADLINE_MS = BOOT_MS + 3 * 60 * 60 * 1000;

const flushDetached = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => { process.nextTick(resolve); });
  }
};

const pumpMinutes = async (minutes: number): Promise<void> => {
  for (let i = 0; i < minutes; i += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
    await flushDetached();
  }
};

/** The charger's battery level as the settings UI receives it. */
const chargerLevel = async (): Promise<DeviceStateOfChargeSnapshot['level'] | undefined> => {
  const { devices } = await api.ui_devices({ homey: mockHomeyInstance as never });
  return devices.find((device) => device.id === CHARGER_ID)?.stateOfCharge?.level;
};

describe('EV smart task capped at the car\'s own charge limit (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(BOOT_MS);
    resetMockHomey();
    setMockDrivers({});
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // Links the car on plug-in and charges it to its reported limit, short of the
  // task's target, where it stops.
  const chargeToLimit = async (limit = 70, targetPercent = 80) => {
    const car = new MockDevice(
      CAR_ID, 'Polestar 3', ['ev_charging_state', 'measure_battery', 'target_polestarChargeLimit'], 'car',
    );
    car.setDriverIdentity({
      ownerUri: 'homey:app:com.Coderax.Polestar', driverId: 'homey:app:com.Coderax.Polestar:vehicle',
    });
    await car.setCapabilityValue('target_polestarChargeLimit', limit);
    await car.setCapabilityValue('ev_charging_state', 'plugged_out');
    await car.setCapabilityValue('measure_battery', 53);
    const charger = new MockDevice(
      CHARGER_ID,
      'Elbillader',
      ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
      'evcharger',
    );
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await charger.setCapabilityValue('measure_power', 0);
    setMockDrivers({ ev: new MockDriver('ev', [car, charger]) });

    const settings = mockHomeyInstance.settings;
    settings.set('power_source', 'homey_energy');
    settings.set('homey_energy_meter_device_id', 'meter-main');
    settings.set(CAPACITY_LIMIT_KW, 20);
    settings.set(CAPACITY_MARGIN_KW, 0);
    settings.set(CAPACITY_DRY_RUN, false);
    settings.set(OPERATING_MODE_SETTING, 'Home');
    settings.set(MANAGED_DEVICES, { [CHARGER_ID]: true });
    settings.set(CONTROLLABLE_DEVICES, { [CHARGER_ID]: true });
    settings.set('capacity_priorities', { Home: { [CHARGER_ID]: 1 } });
    settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: [CAR_ID] } });
    // Two earlier sessions where the car stopped on its own at 75 %.
    seedStoredEvCarLinkForTests({
      version: 2,
      pairs: {},
      cars: { [CAR_ID]: { stopSocPct: [75, 75], lastObservedAtMs: BOOT_MS - 60_000 } },
      sessions: {},
    });
    settings.set(`deferred_objective.${CHARGER_ID}`, {
      enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent, deadlineAtMs: DEADLINE_MS,
    });
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    // A live meter never repeats itself: a frozen reading would stop every plan.
    let poll = 0;
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
      path === 'manager/energy/live'
        ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 3_000 + (poll++ % 10) } }] }
        : originalGet(path)
    ));

    const app = createApp();
    await app.onInit();
    await pumpMinutes(2);

    // Plug in: both sides move together, so the probe links the pair.
    await car.setCapabilityValue('ev_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging', true);
    await charger.setCapabilityValue('measure_power', 7_000);
    // Allow the car poll and the extended competition window to settle.
    await pumpMinutes(26);

    // The car's level reaches the charger with the car's ceiling on it.
    await car.setCapabilityValue('measure_battery', 65);
    await pumpMinutes(6);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const level = await chargerLevel();
      if (level?.kind === 'known' && level.percent === 65) break;
      await flushDetached();
    }
    expect(await chargerLevel()).toMatchObject({ kind: 'known', percent: 65, carChargeLimitPercent: limit });
    expect(app.planService.getTaskDeliveryControl(CHARGER_ID)).toEqual({ kind: 'permitted' });
    // The persisted active plan the smart-task card and widget read carries the
    // cap, so they can say why the plan stops short of the 80 % shown.
    await pumpMinutes(1);
    expect(
      createActivePlanStore(app.getUserdataDatabase()).read()?.plansByDeviceId[CHARGER_ID],
    ).toMatchObject({ carChargeLimit: { limitValue: limit, reached: false } });

    // The car reaches its limit short of the target: the task reads device idle, not met.
    await car.setCapabilityValue('measure_battery', limit);
    await pumpMinutes(10);
    // The live snapshot: a stored device-idle completion reads back as unverified after a restart.
    expect(
      app.deferredObjectiveActivePlanRecorder?.getActivePlansSnapshot().plansByDeviceId[CHARGER_ID],
    ).toMatchObject({ carChargeLimit: { limitValue: limit, reached: true }, liveCompletion: { kind: 'device_idle' } });
    return { app, car, charger };
  };

  it('plans to the car\'s lower limit and records the run device idle there', async () => {
    const { car, charger } = await chargeToLimit();

    // The car stops, the charger ends the session; the deadline passes.
    await car.setCapabilityValue('ev_charging_state', 'plugged_in');
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await charger.setCapabilityValue('measure_power', 0);
    await pumpMinutes(3 * 60);

    const history = await api.ui_deferred_objective_history({ homey: mockHomeyInstance as never });
    expect(history.entriesByDeviceId[CHARGER_ID]).toEqual([
      expect.objectContaining({ outcome: 'device_idle', metAtMs: null, targetValue: 80, finalProgressValue: 70 }),
    ]);
    expect(history.entriesByDeviceId[CHARGER_ID][0].metReason).toBeUndefined();
    expect(formatPlanHistoryPostmortem(history.entriesByDeviceId[CHARGER_ID][0]).sentence).toBe(
      'The car stopped charging at 70 %, below this smart task’s 80 % target.',
    );
    expect(JSON.stringify(history.entriesByDeviceId[CHARGER_ID][0].deliveryExplanation)).not.toContain('capacity_limited');
  });

  it('reopens a task stopped at the car\'s limit and charges again when only the limit is raised', async () => {
    const { app, car, charger } = await chargeToLimit();
    // The car stopped at 70 %: PELS holds the charger off.
    await car.setCapabilityValue('ev_charging_state', 'plugged_in');
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
    await charger.setCapabilityValue('measure_power', 0);
    await pumpMinutes(5);
    expect(app.planService.getTaskDeliveryControl(CHARGER_ID)).not.toEqual({ kind: 'permitted' });

    // The owner raises the limit in the car; the battery level does not move.
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    await car.setCapabilityValue('target_polestarChargeLimit', 90);
    await pumpMinutes(6);
    expect(await chargerLevel()).toMatchObject({ carChargeLimitPercent: 90 });
    expect(
      app.deferredObjectiveActivePlanRecorder?.getActivePlansSnapshot().plansByDeviceId[CHARGER_ID]?.liveCompletion,
    ).not.toEqual({ kind: 'device_idle' });
    expect(app.planService.getTaskDeliveryControl(CHARGER_ID)).toEqual({ kind: 'permitted' });
    expect(putSpy.mock.calls.some(([path, body]) => path === CHARGING_PATH
      && (body as { value?: unknown }).value === true)).toBe(true);
  });

  it('sends no start after the deadline while the car is at its limit, and charges when it is raised', async () => {
    const { app, car, charger } = await chargeToLimit(80, 100);
    // The car takes no power at its limit: a start leaves the charger paused.
    const starts: number[] = [];
    let carTakesPower = false;
    const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
      await originalPut(path, body);
      if (path !== CHARGING_PATH) return;
      const on = (body as { value?: unknown }).value === true;
      if (on) starts.push(Date.now());
      const charging = on && carTakesPower;
      await charger.setCapabilityValue('evcharger_charging', charging);
      await charger.setCapabilityValue('evcharger_charging_state', charging ? 'plugged_in_charging' : 'plugged_in_paused');
      await charger.setCapabilityValue('measure_power', charging ? 7_000 : 0);
    });
    await car.setCapabilityValue('ev_charging_state', 'plugged_in');
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
    await charger.setCapabilityValue('measure_power', 0);
    await pumpMinutes(5);

    const card = async () => {
      const { plan } = await api.ui_plan({ homey: app.homey });
      const status = plan?.devices?.find(({ id }) => id === CHARGER_ID)?.status;
      return { label: status?.label, limited: status?.limited, fact: status?.factText, reason: status?.reason?.text };
    };
    const atLimit = {
      label: 'Idle', limited: false, fact: 'Not charging · 80 %',
      reason: 'At the car’s own charge limit (80%). Raise it in the car to charge more.',
    };
    const cards = [await card()];
    while (Date.now() < DEADLINE_MS + 75 * 60_000) {
      await pumpMinutes(1);
      cards.push(await card());
    }
    const history = await api.ui_deferred_objective_history({ homey: app.homey });
    expect(history.entriesByDeviceId[CHARGER_ID]).toMatchObject([{ outcome: 'device_idle', targetValue: 100 }]);
    expect(new Set(cards.map((entry) => JSON.stringify(entry)))).toEqual(new Set([JSON.stringify(atLimit)]));
    expect(starts.filter((at) => at >= DEADLINE_MS)).toEqual([]);

    // Raised in the car: the line goes and the charger starts.
    carTakesPower = true;
    await car.setCapabilityValue('target_polestarChargeLimit', 90);
    await pumpMinutes(6);
    expect(starts.length).toBeGreaterThan(0);
    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(true);
    expect((await card()).reason).not.toBe(atLimit.reason);
  });
});
