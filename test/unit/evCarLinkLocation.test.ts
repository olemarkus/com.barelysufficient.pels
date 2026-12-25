import { describe, expect, it } from 'vitest';
import {
  applyCarLocationReport, mergeCarLocation, pickCarAtHome, readCarLocation, resolveCarPresence, type CarLocation,
} from '../../lib/device/evCarLinkLocation';
import { resolvePresenceAt } from '../../lib/device/carPresence';
import type { CarPresence } from '../../lib/device/deviceAdapter';

const HOME = { latitude: 59.9139, longitude: 10.7522 };
const at = <T>(value: T, atMs: number) => ({ value, atMs });

describe('resolvePresenceAt', () => {
  it('is home within 100 m of the hub and away beyond', () => {
    expect(resolvePresenceAt({ latitude: 59.9147, longitude: 10.7522 }, HOME)).toBe('home');
    expect(resolvePresenceAt({ latitude: 59.9150, longitude: 10.7522 }, HOME)).toBe('away');
  });

  it('reads a position of exactly 0, 0 as no fix', () => {
    expect(resolvePresenceAt({ latitude: 0, longitude: 0 }, HOME)).toBeUndefined();
  });
});

describe('resolveCarPresence', () => {
  const near: CarLocation = { latitude: at(59.9140, 1), longitude: at(10.7522, 1) };
  const far: CarLocation = { latitude: at(60.5, 1), longitude: at(10.7522, 1) };

  it('takes the app at-home flag first', () => {
    expect(resolveCarPresence({ ...near, atHome: at(false, 1) }, HOME, 'home')).toBe('away');
    expect(resolveCarPresence({ atHome: at(true, 1) }, undefined, undefined)).toBe('home');
  });

  it('compares coordinates with the hub', () => {
    expect(resolveCarPresence(near, HOME, undefined)).toBe('home');
    expect(resolveCarPresence(far, HOME, undefined)).toBe('away');
  });

  it('needs both coordinates and the hub location, then falls back to a companion', () => {
    expect(resolveCarPresence(near, undefined, undefined)).toBeUndefined();
    expect(resolveCarPresence({ latitude: near.latitude }, HOME, undefined)).toBeUndefined();
    expect(resolveCarPresence(near, undefined, 'away')).toBe('away');
    expect(resolveCarPresence(undefined, HOME, 'home')).toBe('home');
  });
});

describe('car location readings', () => {
  it('keeps each valid capability with its own date and drops invalid ones', () => {
    const location = readCarLocation({
      pels_car_at_home: { value: 'yes', lastUpdated: 1 },
      pels_car_latitude: { value: 59.9, lastUpdated: 2 },
      pels_car_longitude: { value: 200, lastUpdated: 3 },
    }, (capability) => Number(capability.lastUpdated));
    expect(location).toEqual({ latitude: at(59.9, 2) });
  });

  it('merges per capability, newest wins, and keeps what a read lacks', () => {
    const held: CarLocation = { atHome: at(true, 10), latitude: at(59.9, 10) };
    expect(mergeCarLocation(held, { atHome: at(false, 5), longitude: at(10.7, 12) })).toEqual({
      atHome: at(true, 10), latitude: at(59.9, 10), longitude: at(10.7, 12),
    });
    expect(mergeCarLocation(held, { atHome: at(false, 11) })).toMatchObject({ atHome: at(false, 11) });
  });

  it('applies a newer valid report and ignores older, invalid or unrelated ones', () => {
    const held: CarLocation = { atHome: at(true, 10) };
    expect(applyCarLocationReport(held, 'pels_car_at_home', false, 11)).toEqual({ atHome: at(false, 11) });
    expect(applyCarLocationReport(held, 'pels_car_at_home', false, 9)).toBeNull();
    expect(applyCarLocationReport(held, 'pels_car_at_home', true, 10)).toBeNull();
    expect(applyCarLocationReport(held, 'pels_car_at_home', 1, 11)).toBeNull();
    expect(applyCarLocationReport(held, 'measure_battery', 50, 11)).toBeNull();
    expect(applyCarLocationReport(held, 'pels_car_latitude', -91, 11)).toBeNull();
    expect(applyCarLocationReport(held, 'pels_car_latitude', 59.9, 11)).toEqual({
      atHome: at(true, 10), latitude: at(59.9, 11),
    });
  });

  it('dates a repeated value forward, so a delayed older read cannot roll it back', () => {
    const repeated = applyCarLocationReport({ atHome: at(true, 10) }, 'pels_car_at_home', true, 30);
    expect(repeated).toEqual({ atHome: at(true, 30) });
    expect(mergeCarLocation(repeated ?? {}, { atHome: at(false, 20) })).toEqual({ atHome: at(true, 30) });
  });
});

describe('pickCarAtHome', () => {
  const pick = (
    presence: Record<string, CarPresence | undefined>,
    admits = (_carId: string) => true,
    isHeldElsewhere = (_carId: string) => false,
    isWaitedForElsewhere = (_carId: string) => false,
  ) => pickCarAtHome(
    Object.keys(presence), (carId) => presence[carId], admits, isHeldElsewhere, isWaitedForElsewhere,
  );

  it('picks the car at home when it is the only plugged-in car', () => {
    expect(pick({ a: 'home' })).toBe('a');
  });

  it('picks nothing when another plugged-in car could be the one, whatever its app says', () => {
    expect(pick({ a: 'home', b: undefined })).toBeUndefined();
    expect(pick({ a: 'away', b: 'home', c: 'away' })).toBeUndefined();
    expect(pick({ a: 'home', b: 'home' })).toBeUndefined();
    expect(pick({ a: 'away' })).toBeUndefined();
    expect(pick({})).toBeUndefined();
  });

  it('picks nothing for a car the charger does not admit, held elsewhere, or another charger waits for', () => {
    expect(pick({ a: 'home' }, () => false)).toBeUndefined();
    expect(pick({ a: 'home' }, undefined, () => true)).toBeUndefined();
    expect(pick({ a: 'home' }, undefined, undefined, () => true)).toBeUndefined();
  });
});
