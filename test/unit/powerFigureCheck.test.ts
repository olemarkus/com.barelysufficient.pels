import { describe, expect, it } from 'vitest';
import {
  FALL_WINDOW_MS,
  MAX_FALLS_PER_DEVICE,
  PowerFigureChecks,
  resolveAgreeingFallKw,
  resolvePowerFigureCheck,
  type PowerFigureCheckDevice,
} from '../../lib/device/powerFigureCheck';
import type { HomeMeterFall, HomeMeterFallRepository, HomeMeterFallsByDeviceId } from '../../lib/device/homeMeterFallStore';
import type { DeviceTransportPowerState } from '../../lib/device/transport/transportTypes';
import type { ExpectedPowerSource } from '../../packages/contracts/src/types';

const NOW = Date.UTC(2026, 10, 19, 12, 0, 0);
const MINUTE = 60_000;

const falls = (...kws: number[]): HomeMeterFall[] => kws.map((fallKw, index) => ({
  atMs: NOW - (kws.length - index) * 60 * MINUTE, fallKw,
}));

// Five lone switch-offs of a water heater that agree at about 4.5 kW, and three
// where other load moved in the same minute (one install, 2026-11).
const HEATER_FALLS = falls(4.25, 1.8, 4.45, 4.48, 1.87, 4.5, 3.69, 4.51);
// A floor thermostat in a busy house: no group of five agrees.
const SCATTERED_FALLS = falls(1.57, 0.6, 1.12, 0.41, 1.19, 5.15);

const powerState = (overrides: Partial<DeviceTransportPowerState> = {}): DeviceTransportPowerState => ({
  expectedPowerKwOverrides: {},
  lastKnownPowerKw: {},
  ...overrides,
});

const onOff = (expectedPowerKw: number, expectedPowerSource: ExpectedPowerSource): PowerFigureCheckDevice => ({
  id: 'heater', expectedPowerKw, expectedPowerSource, isEvCharger: false, isBatteryOrSolar: false,
});

const stepped = (highestW: number): PowerFigureCheckDevice => ({
  ...onOff(1, 'measured-peak'),
  steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: '100w', planningPowerW: 100 },
    { id: `${highestW}w`, planningPowerW: highestW }] },
});

describe('resolveAgreeingFallKw', () => {
  it('takes the median of the largest group of falls that agree', () => {
    expect(resolveAgreeingFallKw(HEATER_FALLS)).toBeCloseTo(4.465, 3);
  });

  it('answers nothing when no five falls agree', () => {
    expect(resolveAgreeingFallKw(SCATTERED_FALLS)).toBeNull();
    expect(resolveAgreeingFallKw(falls(2, 2, 2, 2))).toBeNull();
  });

  it('ignores falls where the home rose', () => {
    expect(resolveAgreeingFallKw(falls(-3, -3, -3, -3, -3, 2, 2, 2, 2))).toBeNull();
  });
});

describe('resolveAgreeingFallKw ties', () => {
  it('takes the lower of two groups the same size', () => {
    expect(resolveAgreeingFallKw(falls(2.1, 2.15, 2.2, 2.2, 2.25, 3.2, 3.25, 3.3, 3.3, 3.35))).toBeCloseTo(2.2, 3);
  });
});

describe('resolvePowerFigureCheck', () => {
  it('names the source of an on/off device figure the home meter contradicts', () => {
    const cases: [ExpectedPowerSource, string][] = [
      ['load-setting', 'load_setting'], ['measured-peak', 'device_reading'],
      ['homey-energy', 'homey_energy'], ['default', 'default'],
    ];
    for (const [source, figure] of cases) {
      expect(resolvePowerFigureCheck(onOff(2.6, source), HEATER_FALLS, powerState(), NOW)).toEqual({
        measuredKw: expect.closeTo(4.465, 3), figureKw: 2.6, figure,
      });
    }
  });

  it('names a manual figure as the Flow\'s, the only writer of one', () => {
    const byFlow = powerState({ expectedPowerKwOverrides: { heater: { kw: 2.6, ts: 1, origin: 'flow' } } });
    expect(resolvePowerFigureCheck(onOff(2.6, 'manual'), HEATER_FALLS, byFlow, NOW)?.figure).toBe('flow');
  });

  it('stays quiet unless the home meter is both 1.5 times and 0.4 kW above the figure', () => {
    expect(resolvePowerFigureCheck(onOff(3.1, 'default'), HEATER_FALLS, powerState(), NOW)).toBeUndefined();
    const small = falls(0.95, 0.95, 0.95, 0.95, 0.95);
    expect(resolvePowerFigureCheck(onOff(0.6, 'default'), small, powerState(), NOW)).toBeUndefined();
    expect(resolvePowerFigureCheck(onOff(0.5, 'default'), small, powerState(), NOW)?.measuredKw).toBe(0.95);
    expect(resolvePowerFigureCheck(onOff(2, 'default'), SCATTERED_FALLS, powerState(), NOW)).toBeUndefined();
  });

  it('stays quiet while the falls that confirm the draw outweigh the group above it', () => {
    // A 2.1 kW heater: six falls inflated by other load, three that match it.
    const mixed = falls(2.15, 3.21, 3.24, 2.23, 3.28, 3.83, 2.23, 3.89, 3.89);
    expect(resolvePowerFigureCheck(onOff(2.26, 'measured-peak'), mixed, powerState(), NOW)).toBeUndefined();
    const fewConfirming = falls(2.15, 3.21, 3.24, 3.28, 3.83, 3.89, 3.89);
    expect(resolvePowerFigureCheck(onOff(2.26, 'measured-peak'), fewConfirming, powerState(), NOW))
      .toEqual({ measuredKw: expect.closeTo(3.555, 3), figureKw: 2.26, figure: 'device_reading' });
  });

  it('confirms a fall against the device\'s own reading at that switch-off, at each of its levels', () => {
    // A water heater with elements that come on together or alone: its reading matched each fall.
    const atLevel = (fallKw: number, deviceDrawBeforeKw: number, hour: number): HomeMeterFall => ({
      atMs: NOW - hour * 60 * MINUTE, fallKw, deviceDrawBeforeKw,
    });
    const levels = [
      atLevel(3.2, 3.15, 1), atLevel(3.25, 3.2, 2), atLevel(3.3, 3.2, 3), atLevel(3.2, 3.2, 4),
      atLevel(3.3, 3.25, 5), atLevel(3.25, 3.2, 6),
    ];
    expect(resolvePowerFigureCheck(onOff(2.1, 'measured-peak'), levels, powerState(), NOW)).toBeUndefined();
    const unconfirmed = levels.map((fall) => ({ ...fall, deviceDrawBeforeKw: 2.1 }));
    expect(resolvePowerFigureCheck(onOff(2.1, 'measured-peak'), unconfirmed, powerState(), NOW)?.measuredKw)
      .toBeCloseTo(3.25, 3);
  });

  it('forgets falls older than the window', () => {
    const old = HEATER_FALLS.map((fall) => ({ ...fall, atMs: fall.atMs - FALL_WINDOW_MS }));
    expect(resolvePowerFigureCheck(onOff(2.6, 'default'), old, powerState(), NOW)).toBeUndefined();
  });

  it('leaves chargers and batteries out', () => {
    for (const flags of [{ isEvCharger: true }, { isBatteryOrSolar: true }]) {
      expect(resolvePowerFigureCheck({ ...onOff(2.6, 'default'), ...flags }, HEATER_FALLS, powerState(), NOW))
        .toBeUndefined();
    }
  });

  it('checks a stepped device by its own highest reading against its highest level', () => {
    const peaks = powerState({ lastKnownPowerKw: { heater: { kw: 0.9, observedAtMs: NOW - MINUTE } } });
    expect(resolvePowerFigureCheck(stepped(200), [], peaks, NOW)).toEqual({
      measuredKw: 0.9, figureKw: 0.2, figure: 'highest_level',
    });
    expect(resolvePowerFigureCheck(stepped(700), [], peaks, NOW)).toBeUndefined();
    expect(resolvePowerFigureCheck(stepped(200), HEATER_FALLS, powerState(), NOW)).toBeUndefined();
  });
});

const memoryRepository = (initial: HomeMeterFallsByDeviceId = new Map()) => {
  let stored = initial;
  const writes: HomeMeterFallsByDeviceId[] = [];
  const repository: HomeMeterFallRepository = {
    read: () => stored,
    write: (next) => { stored = next; writes.push(next); },
  };
  return { repository, writes, stored: () => stored };
};

describe('PowerFigureChecks', () => {
  it('records lone switch-offs and reads them back for the check', () => {
    const { repository, stored } = memoryRepository();
    const checks = new PowerFigureChecks(() => repository, () => powerState());
    for (const fall of HEATER_FALLS) {
      checks.recordSoleSwitchOffFall({ deviceId: 'heater', decidedAtMs: fall.atMs, fallKw: fall.fallKw });
    }
    expect(stored().get('heater')).toHaveLength(HEATER_FALLS.length);
    expect(checks.read(onOff(2.6, 'default'), NOW)?.figure).toBe('default');
    expect(checks.readAll([{ ...onOff(2.6, 'default'), name: 'VVB' }], NOW)).toEqual([
      expect.objectContaining({ deviceId: 'heater', deviceName: 'VVB', figure: 'default' }),
    ]);
    checks.recordSoleSwitchOffFall({ deviceId: 'heater', decidedAtMs: NOW, fallKw: 2, deviceDrawBeforeKw: 1.9, deviceDrawAfterKw: 0 });
    expect(stored().get('heater')?.at(-1)).toEqual({ atMs: NOW, fallKw: 2, deviceDrawBeforeKw: 1.9 });
  });

  it('leaves out a fall read before the device\'s own reading showed it off', () => {
    const { repository, stored } = memoryRepository();
    const checks = new PowerFigureChecks(() => repository, () => powerState());
    const heater = onOff(0.8, 'measured-peak');
    const record = (deviceDrawAfterKw?: number) => {
      for (const [index, fallKw] of [2.9, 3, 3.1, 3.2, 3.3].entries()) {
        checks.recordSoleSwitchOffFall({
          deviceId: 'heater', decidedAtMs: NOW - index * MINUTE, fallKw, deviceDrawBeforeKw: 0.8, deviceDrawAfterKw,
        });
      }
    };
    record(0.8);
    record(undefined);
    expect(stored().has('heater')).toBe(false);
    expect(checks.read(heater, NOW)).toBeUndefined();
    record(0.001);
    expect(checks.read(heater, NOW)?.measuredKw).toBeCloseTo(3.1, 3);
  });

  it('keeps the newest falls inside the window', () => {
    const { repository, stored } = memoryRepository(new Map([['heater', [{ atMs: NOW - FALL_WINDOW_MS - 1, fallKw: 9 }]]]));
    const checks = new PowerFigureChecks(() => repository, () => powerState());
    for (let index = 0; index < MAX_FALLS_PER_DEVICE + 3; index += 1) {
      checks.recordSoleSwitchOffFall({ deviceId: 'heater', decidedAtMs: NOW + index, fallKw: index });
    }
    const kept = stored().get('heater') ?? [];
    expect(kept).toHaveLength(MAX_FALLS_PER_DEVICE);
    expect(kept[0]?.fallKw).toBe(3);
  });

  it('records nothing while the stored falls cannot be read, so no write drops them', () => {
    const { writes } = memoryRepository();
    const checks = new PowerFigureChecks(() => ({
      read: () => { throw new Error('disk'); },
      write: (next) => { writes.push(next); },
    }), () => powerState());
    checks.recordSoleSwitchOffFall({ deviceId: 'heater', decidedAtMs: NOW, fallKw: 4 });
    expect(writes).toHaveLength(0);
    expect(checks.read(onOff(2.6, 'default'), NOW)).toBeUndefined();
    expect(() => checks.readAll([{ ...onOff(2.6, 'default'), name: 'VVB' }], NOW)).toThrow();
  });
});
