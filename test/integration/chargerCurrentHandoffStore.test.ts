import { expect, test, vi } from 'vitest';
import {
  CHARGER_HANDOFF_RECORD_PREFIX, CHARGER_HANDOFF_SETTLE_MS, ChargerCurrentHandoffStore,
} from '../../lib/device/transport/chargerCurrentHandoffStore';
import { MockSettings } from '../mocks/homey';
import { ChargerCurrentHandoffState } from '../../lib/device/transport/chargerCurrentHandoffState';
import { ControlContestRecord } from '../../lib/executor/controlContest';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const charger = 'wall-charger';
const key = `${CHARGER_HANDOFF_RECORD_PREFIX}${charger}`;
const startedAt = 1_000;
const reservation = { carId: 'car', step: { id: '6a', planningPowerW: 1380, planningCurrentA: 6 } };
const pending = { kind: 'pending', reservation };

test('recovers an interrupted write once and holds its reservation through a second restart', () => {
  const settings = new MockSettings();
  const from = new ChargerCurrentHandoffStore(settings);
  expect(from.begin(charger, reservation, startedAt)).toBe(true);
  expect(from.read(charger, startedAt + 2 * CHARGER_HANDOFF_SETTLE_MS)).toEqual(pending);

  const restartedAt = startedAt + 20_000;
  expect(new ChargerCurrentHandoffStore(settings).read(charger, restartedAt)).toEqual(pending);
  const untilMs = restartedAt + CHARGER_HANDOFF_SETTLE_MS;
  const restartedAgain = new ChargerCurrentHandoffStore(settings);
  expect(restartedAgain.read(charger, untilMs - 1)).toEqual(pending);
  expect(restartedAgain.read(charger, untilMs)).toEqual({ kind: 'clear' });
  expect(settings.getKeys()).not.toContain(key);
});

test('keeps the original settlement deadline across restart', () => {
  const settings = new MockSettings();
  const store = new ChargerCurrentHandoffStore(settings);
  expect(store.begin(charger, reservation, startedAt)).toBe(true);
  const finishedAt = startedAt + 5_000;
  store.settle(charger, finishedAt);

  const deadline = finishedAt + CHARGER_HANDOFF_SETTLE_MS;
  const restarted = new ChargerCurrentHandoffStore(settings);
  expect(restarted.read(charger, deadline - 1)).toEqual(pending);
  expect(restarted.read(charger, deadline)).toEqual({ kind: 'clear' });
});

test('keeps pending power when the deadline write fails and saves the original deadline on retry', () => {
  const settings = new MockSettings();
  const store = new ChargerCurrentHandoffStore(settings);
  expect(store.begin(charger, reservation, startedAt)).toBe(true);
  const set = vi.spyOn(settings, 'set').mockImplementation(() => { throw new Error('SDK unavailable'); });
  store.settle(charger, startedAt + 1_000);
  const deadline = startedAt + 1_000 + CHARGER_HANDOFF_SETTLE_MS;
  expect(store.read(charger, deadline)).toEqual(pending);
  set.mockRestore();
  expect(store.read(charger, deadline)).toEqual({ kind: 'clear' });
});

test('requires a readable settings state and successful write before handoff', () => {
  const settings = new MockSettings();
  settings.set(key, { kind: 'in_flight' });
  const store = new ChargerCurrentHandoffStore(settings);
  expect(store.read(charger, startedAt)).toEqual({ kind: 'unavailable' });
  expect(store.begin(charger, reservation, startedAt)).toBe(false);

  const empty = new MockSettings();
  vi.spyOn(empty, 'set').mockImplementation(() => { throw new Error('SDK unavailable'); });
  expect(new ChargerCurrentHandoffStore(empty).begin(charger, reservation, startedAt)).toBe(false);
  expect(empty.getKeys()).not.toContain(key);
});

test('ending an association releases the current hold and discards a late send on the old association', () => {
  const contests = new ControlContestRecord({ record: vi.fn() }, () => undefined, { onContestUpdated: vi.fn() });
  const state = new ChargerCurrentHandoffState(new MockSettings(), contests);
  const car: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: reservation.carId, name: 'Car',
    class: 'car', capabilities: [], capabilitiesObj: {} };
  const write = { capabilityId: 'charging_amps', value: 16 };

  expect(state.begin(charger, reservation, startedAt)).toBe(true);
  state.recordSent(charger, car, write, startedAt);
  state.report(car.id, 5, startedAt + 1);
  expect(state.isReassertHeld(car.id, 16, startedAt + 1)).toBe(true);

  state.endAssociation(charger);
  state.recordSent(charger, car, write, startedAt + 1);
  expect(state.isReassertHeld(car.id, 16, startedAt + 1)).toBe(false);
  expect(state.getStanding(charger)).toBeUndefined();
  state.settle(charger, startedAt + 1);

  const otherCharger = 'other-charger';
  expect(state.begin(otherCharger, reservation, startedAt + 2)).toBe(true);
  state.recordSent(otherCharger, car, write, startedAt + 2);
  state.endAssociation(charger);
  state.report(car.id, 5, startedAt + 3);
  expect(state.isReassertHeld(car.id, 16, startedAt + 3)).toBe(true);
});
