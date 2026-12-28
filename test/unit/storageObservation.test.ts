import { describe, expect, it } from 'vitest';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { StorageLeverState } from '../../lib/plan/planState';
import { projectStorageDischargeObservations } from '../../lib/planInput/storageObservation';
import { resolveStorageDischargeW } from '../../lib/plan/battery/storageDischarge';
import { partialDouble } from '../helpers/partialDouble';

const battery = (signedW: number, managed = true): DeviceSurfaces => partialDouble<DeviceSurfaces>({
  id: String(signedW), available: true, managed, batteryPower: { signedW, observedAtMs: 1 },
});
const drivable = (): 'drivable' => 'drivable';
const held = (setpointW: number): StorageLeverState => partialDouble<StorageLeverState>({ setpointW });

describe('whole-home storage discharge observation', () => {
  it('keeps unmanaged discharge and does not cancel it against another battery charging', () => {
    const observations = projectStorageDischargeObservations([battery(-2500, false), battery(-500), battery(3000)], drivable);
    expect(resolveStorageDischargeW(observations, {}, [], 0)).toBe(3000);
  });

  it('retains unavailable discharge without releasing or double-counting a larger held reservation', () => {
    const unavailable = { ...battery(-2500, false), id: 'battery', available: false };
    const observations = projectStorageDischargeObservations([unavailable], drivable);
    expect(resolveStorageDischargeW(observations, {}, [], 0)).toBe(2500);
    expect(resolveStorageDischargeW(observations, { battery: held(-1500) }, [], 0)).toBe(2500);
    expect(resolveStorageDischargeW(observations, { battery: held(-3500) }, [], 0)).toBe(3500);

    const zero = { ...unavailable, batteryPower: { signedW: 0, observedAtMs: 2 } };
    expect(resolveStorageDischargeW(projectStorageDischargeObservations([zero], drivable), { battery: held(-3500) }, [], 0))
      .toBe(3500);
    expect(resolveStorageDischargeW(projectStorageDischargeObservations([{ ...zero, available: true }], drivable), {
      battery: held(-3500),
    }, [], 0)).toBe(0);
    expect(resolveStorageDischargeW(projectStorageDischargeObservations([], drivable), {}, [], 0)).toBe(0);
  });

  it('excludes unobserved batteries and ordinary loads while preserving an unread held discharge', () => {
    const observations = projectStorageDischargeObservations([
      partialDouble<DeviceSurfaces>({ id: 'unread-battery', available: true }),
      partialDouble<DeviceSurfaces>({ id: 'heater', available: true, measuredPowerKw: 2 }),
    ], drivable);
    expect(observations).toEqual(new Map());
    expect(resolveStorageDischargeW(observations, { 'unread-battery': held(-1200) }, [], 0)).toBe(1200);
  });

  it('leaves out a Bluetooth or cloud copy of a battery its local device already reports', () => {
    const local = { ...battery(-150), id: 'local' };
    const copy = { ...battery(-3200), id: 'copy' };
    const observations = projectStorageDischargeObservations([local, copy], (deviceId) => (
      deviceId === 'copy' ? 'controlled_through_local_device' : 'drivable'
    ));
    expect(resolveStorageDischargeW(observations, {}, [], 0)).toBe(150);
  });

  it('keeps a Bluetooth or cloud device when no local device reports the battery', () => {
    const ble = { ...battery(-800), id: 'ble' };
    const notReporting = { ...battery(0), id: 'local', batteryPower: undefined };
    const observations = projectStorageDischargeObservations([notReporting, ble], (deviceId) => (
      deviceId === 'ble' ? 'controlled_through_local_device' : 'not_reporting'
    ));
    expect(resolveStorageDischargeW(observations, {}, [], 0)).toBe(800);
  });

  it('keeps individual readings from overlapping inverter views out of household discharge', () => {
    const local = battery(-150);
    const emma = { ...battery(-2000), id: 'emma' };
    const inverter = { ...battery(-2000, false), id: 'inverter' };
    const observations = projectStorageDischargeObservations([local, emma, inverter], (deviceId) => (
      deviceId === local.id ? 'drivable' : 'device_only'
    ));
    expect(resolveStorageDischargeW(observations, {}, [], 0)).toBe(150);
  });
});
