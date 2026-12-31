import { describe, expect, it } from 'vitest';
import { DevicePowerReserves } from '../../lib/objectives/deferredObjectives/devicePowerReserve';
import { resolveLowerRankedPower } from '../../lib/objectives/deferredObjectives/lowerRankedPower';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { DeviceHourlyEnergyRead } from '../../lib/ports/deviceHourlyEnergy';

const HOUR_MS = 3_600_000;
const NOW = Date.parse('2026-12-01T18:20:00Z');
const NEXT_HOUR = Date.parse('2026-12-01T19:00:00Z');

const device = (id: string, powerKw: number, overrides: Partial<ObjectiveDeviceInput> = {}): ObjectiveDeviceInput => ({
  id, name: id, deviceType: 'onoff', isEvCharger: false, energyIdleCapable: false,
  currentDrawKw: 0, expectedPowerKw: powerKw,
  control: { managed: true, commandAuthority: true },
  objectiveSessionInactive: false, waitingForCarAssociation: false, thermalDirection: 'heating',
  steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'on', planningPowerW: powerKw * 1000 }] },
  ...overrides,
});
const unknownSteps = (id: string): ObjectiveDeviceInput => (
  device(id, 3, { steppedLoadProfile: undefined, steppedLadderMissing: true })
);

/** Learned in every hour but the one at 21:00 UTC. */
const uses = (highestKWh: number): DeviceHourlyEnergyRead => {
  const learned = (atMs: number) => new Date(atMs).getUTCHours() !== 21;
  return {
    kind: 'learned_hours', meteredDays: [], measuredHoursAt: () => [],
    hourAt: (atMs) => (learned(atMs) ? { meanKWh: highestKWh / 2, observedHours: 14 } : undefined),
    highestKWhAt: (atMs) => (learned(atMs) ? highestKWh : undefined),
  };
};

const powerOf = (
  devices: readonly ObjectiveDeviceInput[], reads: Record<string, DeviceHourlyEnergyRead> = {},
  ids = devices.map(({ id }) => id),
) => resolveLowerRankedPower({ lowerRankedDeviceIds: ids }, new DevicePowerReserves(
  new Map(devices.map((entry) => [entry.id, entry])),
  { read: (id) => reads[id] ?? { kind: 'insufficient_history' } }, NOW,
));

describe('resolveLowerRankedPower', () => {
  it('is zero when nothing ranks below the task', () => {
    expect(powerOf([])(NEXT_HOUR)).toBe(0);
  });

  it('sums the most the lower-ranked devices with command authority have used in the hour', () => {
    const borrowed = device('borrowed', 5, { control: { managed: true, commandAuthority: false } });
    const power = powerOf([device('heater', 2), device('tank', 3), borrowed], {
      heater: uses(0.4), tank: uses(0.25), borrowed: uses(4),
    });
    expect(power(NEXT_HOUR)).toBeCloseTo(0.65, 12);
  });

  it('takes the maximum step of a device whose history does not cover the hour or cannot be read', () => {
    const devices = [device('heater', 2), device('tank', 3)];
    expect(powerOf(devices)(NEXT_HOUR)).toBe(5);
    expect(powerOf(devices, { heater: { kind: 'unavailable' }, tank: uses(0.25) })(NEXT_HOUR)).toBe(2.25);
    expect(powerOf(devices, { heater: uses(0.4), tank: uses(0.25) })(NEXT_HOUR + 2 * HOUR_MS)).toBe(5);
  });

  it('never exceeds the maximum step', () => {
    expect(powerOf([device('heater', 2)], { heater: uses(3) })(NEXT_HOUR)).toBe(2);
  });

  it('keeps at least the present draw for the rest of the hour containing now', () => {
    const power = powerOf([device('heater', 2, { currentDrawKw: 1.5 })], { heater: uses(0.4) });
    expect(power(NOW)).toBe(1.5);
    expect(power(NEXT_HOUR)).toBe(0.4);
  });

  it('is unknown while a device has neither a known maximum step nor history for the hour', () => {
    expect(powerOf([device('heater', 2), unknownSteps('unknown')])(NEXT_HOUR)).toBeNull();
    expect(powerOf([device('heater', 2)], {}, ['heater', 'missing'])(NEXT_HOUR)).toBeNull();
    const learned = powerOf([unknownSteps('unknown')], { unknown: uses(0.4), missing: uses(0.2) }, ['unknown', 'missing']);
    expect(learned(NEXT_HOUR)).toBeCloseTo(0.6, 12);
    expect(learned(NEXT_HOUR + 2 * HOUR_MS)).toBeNull();
  });
});
