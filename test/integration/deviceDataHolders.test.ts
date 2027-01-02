// Clearing a device out of each kind of store: the settings maps filtered in
// place, and the owners that hold their rows in memory and write them again.
import type { UserdataDatabase } from '../../lib/store/userdataDatabase';
import { openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { BatteryManagedSettings } from '../../lib/battery/batteryControlSettings';
import { createBatteryDataHolders } from '../../lib/battery/batteryDataHolders';
import { createDeviceControlDataHolders } from '../../lib/device/deviceControlDataHolders';
import { createPowerCalibrationRepository, PowerCalibrationStore } from '../../lib/device/devicePowerCalibrationStore';
import { createEvCarLinkRepository, createPersistedEvCarLinkAccess } from '../../lib/device/evCarLinkStore';
import { EvCarOfferLimitStore } from '../../lib/device/evCarOfferLimitStore';
import { PhaseFootprintLearner } from '../../lib/phaseFootprint/phaseFootprintLearner';
import { createScheduleDataHolder } from '../../lib/schedules/scheduleDataHolder';
import { MockSettings } from '../mocks/homey';

const NOW = Date.UTC(2026, 5, 1, 12);
const GONE = new Set(['gone']);

describe('per-device settings maps', () => {
  let settings: MockSettings;
  const reload = vi.fn();
  const holderOf = (key: string) => {
    const holder = createDeviceControlDataHolders(settings, { reload }).find(({ name }) => name === key);
    if (!holder) throw new Error(`No holder for ${key}`);
    return holder;
  };

  beforeEach(() => {
    settings = new MockSettings();
    reload.mockClear();
  });

  it('writes the map without the device, an empty one when nothing is left, and nothing when it held none', () => {
    settings.set('managed_devices', { gone: true, kept: false });
    settings.set('controllable_devices', { gone: true });
    settings.set('budget_exempt_devices', { kept: true });
    const written: string[] = [];
    settings.on('set', (key: string) => written.push(key));
    for (const key of ['managed_devices', 'controllable_devices', 'budget_exempt_devices', 'last_resort_devices']) {
      expect(holderOf(key).clear(GONE)).toBe(true);
    }
    expect(written).toEqual(['managed_devices', 'controllable_devices']);
    expect(settings.get('managed_devices')).toEqual({ kept: false });
    expect(settings.get('controllable_devices')).toEqual({});
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('leaves a map its owner cannot read as it is, and says so', () => {
    const malformed = { gone: 'yes', kept: true };
    settings.set('managed_devices', malformed);
    expect(holderOf('managed_devices').deviceIds()).toBeNull();
    expect(holderOf('managed_devices').clear(GONE)).toBe(false);
    expect(settings.get('managed_devices')).toEqual(malformed);
  });

  it.each([
    ['another car', { carIds: ['gone', 'car-b'], assumedCarId: 'car-b' }, { carIds: ['car-b'], assumedCarId: 'car-b' }],
    ['the cleared car', { carIds: ['gone', 'car-b'], assumedCarId: 'gone' }, { carIds: ['car-b'] }],
  ])('keeps a charger that assumes %s with its other cars', (_name, stored, left) => {
    settings.set('ev_car_associations', { charger: stored, gone: { carIds: ['car-b'] }, empty: { carIds: ['gone'] } });
    expect([...holderOf('ev_car_associations').deviceIds() ?? []]).toContain('gone');
    expect(holderOf('ev_car_associations').clear(GONE)).toBe(true);
    expect(settings.get('ev_car_associations')).toEqual({ charger: left });
  });
});

describe('the Managed choice of a home battery', () => {
  it('stays off once cleared, and is not cleared while an older install still has to store it', () => {
    const settings = new MockSettings();
    settings.set('battery_control_devices', { gone: false, kept: true });
    const managed = new BatteryManagedSettings(settings);
    const holder = createBatteryDataHolders(settings).find(({ name }) => name === 'battery_control_devices')!;
    const list = {
      names: new Map(), batteryIds: new Set(['gone', 'kept']), everyDeviceRead: true, has: () => true,
    };

    expect(holder.clear(GONE)).toBe(false);
    expect(settings.get('battery_control_devices')).toEqual({ gone: false, kept: true });

    managed.settleExistingBatteries(list);
    expect(holder.clear(GONE)).toBe(true);
    managed.settleExistingBatteries(list);

    expect(settings.get('battery_control_devices')).toEqual({ kept: true });
    managed.reload();
    expect([managed.isManaged('gone'), managed.isManaged('kept')]).toEqual([false, true]);
    expect(settings.get('battery_managed_choices_settled')).toBe(true);
  });
});

describe('owners that write their rows from memory', () => {
  let database: UserdataDatabase;
  beforeEach(() => { database = openUserdataDatabase(':memory:'); });
  afterEach(() => { database.close(); });

  it('does not write a cleared calibration again with the next sample of another device', () => {
    const repository = createPowerCalibrationRepository(database);
    const store = new PowerCalibrationStore(repository);
    const sample = (deviceId: string, nowMs: number) => store.recordSample({
      deviceId, stepId: 'on', measuredPowerKw: 2, nameplateKw: 2, dataObservedAtMs: nowMs, nowMs,
    });
    expect(sample('gone', NOW).accepted).toBe(true);
    expect(sample('kept', NOW).accepted).toBe(true);

    expect(store.dataHolder.clear(GONE)).toBe(true);
    expect(sample('kept', NOW + 60_000).accepted).toBe(true);

    expect(Object.keys(repository.read().devices)).toEqual(['kept']);
  });

  it('does not write a cleared car link again with the next change', () => {
    const repository = createEvCarLinkRepository(database);
    const access = createPersistedEvCarLinkAccess(repository, () => NOW);
    const vote = { votes: 1, lastVotedAtMs: NOW };
    access.set({
      ...access.get(),
      pairs: { 'gone|charger': vote, 'car|gone': vote, 'car|charger': vote },
      sessions: { charger: { carId: 'gone', sinceMs: NOW }, gone: { carId: 'car', sinceMs: NOW } },
    });
    expect(access.dataHolder.clear(GONE)).toBe(true);
    access.set({ ...access.get(), cars: { car: { stopSocPct: [80], lastObservedAtMs: NOW } } });

    expect(repository.read(NOW)).toMatchObject({
      pairs: { 'car|charger': vote }, cars: { car: { stopSocPct: [80] } }, sessions: {},
    });
    expect(JSON.stringify(repository.read(NOW))).not.toContain('gone');
  });

  it('does not write a cleared offer limit again with the next limit', () => {
    const settings = new MockSettings();
    const store = new EvCarOfferLimitStore(settings);
    const limit = { limitA: 16, retryCount: 0, nextRetryAtMs: NOW };
    store.write({ kind: 'car', carId: 'gone' }, limit);
    store.write({ kind: 'charger', chargerId: 'gone' }, limit);
    expect([...store.dataHolder.deviceIds() ?? []]).toEqual(['gone', 'gone']);

    expect(store.dataHolder.clear(GONE)).toBe(true);
    store.write({ kind: 'car', carId: 'kept' }, limit);

    expect(settings.get('ev_car_offer_limits')).toEqual({ cars: { kept: limit }, chargers: {} });
  });

  it('forgets the phases learned for a device, and cannot before the store is bound', () => {
    let stored: unknown = { gone: { votes: ['L1'], settled: 'L1' }, kept: { votes: ['L2'], settled: 'L2' } };
    const learner = new PhaseFootprintLearner();
    expect(learner.dataHolder.deviceIds()).toBeNull();
    expect(learner.dataHolder.clear(GONE)).toBe(false);
    learner.bindStore({ get: () => stored, set: (next) => { stored = next; } });

    expect(learner.dataHolder.clear(GONE)).toBe(true);

    expect(stored).toEqual({ kept: { votes: ['L2'], settled: 'L2' } });
    expect(learner.dataHolder.deviceIds()).toEqual(['kept']);
  });
});

describe('schedules that run a device\'s Smart task', () => {
  it('cannot be cleared before the schedule service has started', () => {
    const holder = createScheduleDataHolder(() => undefined, new MockSettings());
    expect(holder.deviceIds()).toBeNull();
    expect(holder.clear(GONE)).toBe(false);
  });
});
