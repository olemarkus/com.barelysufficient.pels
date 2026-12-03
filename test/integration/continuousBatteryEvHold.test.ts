import { describe, expect, it } from 'vitest';
import { ContinuousBatteryEvHold } from '../../lib/battery/continuousBatteryEvHold';
import { scheduledBattery, scheduledBatteryRead } from '../helpers/batteryEvHoldFixture';

const supply = { reason: 'supply_house', setpointW: -2000, validUntilMs: 120_000, storesSurplus: true } as const;
const exportEnergy = { reason: 'export_energy', setpointW: -2000, validUntilMs: 120_000, netExportCeilingW: 2300 } as const;

describe('continuous battery EV hold', () => {
  it('resolves each battery independently without changing its economic schedule or readings', () => {
    const owner = new ContinuousBatteryEvHold(id => scheduledBatteryRead(id !== 'opt-out'));
    const devices = [
      scheduledBattery('supply', supply),
      scheduledBattery('export', exportEnergy),
      scheduledBattery('opt-out', supply),
      scheduledBattery('grid', { ...supply, reason: 'charge_grid', setpointW: 2000 }),
      scheduledBattery('solar', { reason: 'store_solar', setpointW: 1000, validUntilMs: 120_000 }),
    ];
    const result = owner.resolve(devices, true, 'quiet', 0);
    expect(result[0]).toMatchObject({
      storage: { signedPowerW: -2000, continuousPlan: { reason: 'hold_for_ev', setpointW: 0, storesSurplus: true } },
    });
    expect(result[1]).toMatchObject({
      storage: { continuousPlan: { reason: 'hold_for_ev', setpointW: 0, storesSurplus: false } },
    });
    expect(result.slice(2)).toEqual(devices.slice(2));
    expect(devices[0].storage.continuousPlan).toBe(supply);
    expect(devices[1].storage.continuousPlan).toBe(exportEnergy);
    expect(owner.resolve(devices, false, 'quiet', 1)).toBe(devices);
  });

  it('bridges interruptions for 30 seconds from the first measured quiet cycle', () => {
    const owner = new ContinuousBatteryEvHold(() => scheduledBatteryRead(true));
    const devices = [scheduledBattery('battery', supply)];
    expect(owner.resolve(devices, false, 'charging', 0)).not.toBe(devices);
    expect(owner.resolve(devices, false, 'unmeasured', 1000)).toBe(devices);
    expect(owner.resolve(devices, true, 'unmeasured', 2000)).not.toBe(devices);
    expect(owner.resolve(devices, false, 'quiet', 5000)).not.toBe(devices);
    expect(owner.resolve(devices, false, 'quiet', 34_999)).not.toBe(devices);
    expect(owner.resolve(devices, false, 'quiet', 35_000)).toBe(devices);

    expect(owner.resolve(devices, false, 'charging', 40_000)).not.toBe(devices);
    expect(owner.resolve(devices, false, 'quiet', 41_000)).not.toBe(devices);
    expect(owner.resolve(devices, false, 'charging', 51_000)).not.toBe(devices);
    expect(owner.resolve(devices, false, 'quiet', 80_000)).not.toBe(devices);
  });

  it('does not start a grace period without an opted-in battery with a current strategy', () => {
    const owner = new ContinuousBatteryEvHold(id => scheduledBatteryRead(id !== 'opt-out'));
    const devices = [scheduledBattery('opt-in', supply)];
    owner.resolve([scheduledBattery('opt-out', supply)], false, 'charging', 0);
    expect(owner.resolve(devices, false, 'quiet', 1000)).toBe(devices);
  });
});
