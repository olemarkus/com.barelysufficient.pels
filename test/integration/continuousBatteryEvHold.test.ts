import { describe, expect, it } from 'vitest';
import { ContinuousBatteryEvHold } from '../../lib/battery/continuousBatteryEvHold';
import type { ContinuousBatteryPlanRead } from '../../packages/contracts/src/continuousBatteryPlan';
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
    const booked = owner.resolve(devices, 'booked', 'quiet', 0);
    const result = booked.devices;
    expect(booked.dischargeStopsForEv).toEqual(new Set(['supply', 'export']));
    expect(result[0]).toMatchObject({
      storage: { signedPowerW: -2000, continuousPlan: { reason: 'hold_for_ev', setpointW: 0, storesSurplus: true } },
    });
    expect(result[1]).toMatchObject({
      storage: { continuousPlan: { reason: 'hold_for_ev', setpointW: 0, storesSurplus: false } },
    });
    expect(result.slice(2)).toEqual(devices.slice(2));
    expect(devices[0].storage.continuousPlan).toBe(supply);
    expect(devices[1].storage.continuousPlan).toBe(exportEnergy);
    // Without a booking or charging, no hold applies, and the same batteries still stop for EV charging.
    const unbooked = owner.resolve(devices, 'not_booked', 'quiet', 1);
    expect(unbooked.devices).toBe(devices);
    expect(unbooked.dischargeStopsForEv).toEqual(new Set(['supply', 'export']));
  });

  it('pauses measured-deficit discharge while still storing spare solar', () => {
    const owner = new ContinuousBatteryEvHold(() => scheduledBatteryRead(true));
    const cover = {
      reason: 'hold_energy', setpointW: 0, validUntilMs: 120_000,
      storesSurplus: true, deficitDischargeCeilingW: 2000, surplusChargeCeilingW: 500,
    } as const;
    const devices = [scheduledBattery('battery', cover)];
    const charging = owner.resolve(devices, 'not_booked', 'charging', 1000);
    expect(charging.dischargeStopsForEv).toEqual(new Set(['battery']));
    expect(charging.devices[0]).toMatchObject({ storage: {
      continuousPlan: {
        reason: 'hold_for_ev', setpointW: 0, validUntilMs: 120_000, storesSurplus: true, surplusChargeCeilingW: 500,
      },
    } });
    expect(charging.devices[0]).not.toHaveProperty('storage.continuousPlan.deficitDischargeCeilingW');
  });

  it('treats an expired measured-deficit period as unplanned during a booked EV charge', () => {
    const owner = new ContinuousBatteryEvHold(() => scheduledBatteryRead(true));
    const expired = {
      reason: 'hold_energy', setpointW: 0, validUntilMs: 1000, storesSurplus: true,
      deficitDischargeCeilingW: 2000, surplusChargeCeilingW: 500,
    } as const;
    const devices = [scheduledBattery('battery', expired)];

    const device = owner.resolve(devices, 'booked', 'quiet', 1000).devices[0];
    expect(device).toMatchObject({ storage: {
      continuousPlan: { reason: 'hold_for_ev', setpointW: 0, validUntilMs: 31_000, storesSurplus: true },
    } });
    expect(device).not.toHaveProperty('storage.continuousPlan.deficitDischargeCeilingW');
  });

  it('bridges interruptions for 30 seconds from the first measured quiet cycle', () => {
    const owner = new ContinuousBatteryEvHold(() => scheduledBatteryRead(true));
    const devices = [scheduledBattery('battery', supply)];
    expect(owner.resolve(devices, 'not_booked', 'charging', 0).devices).not.toBe(devices);
    expect(owner.resolve(devices, 'not_booked', 'unmeasured', 1000).devices).toBe(devices);
    expect(owner.resolve(devices, 'booked', 'unmeasured', 2000).devices).not.toBe(devices);
    expect(owner.resolve(devices, 'not_booked', 'quiet', 5000).devices).not.toBe(devices);
    expect(owner.resolve(devices, 'not_booked', 'quiet', 34_999).devices).not.toBe(devices);
    expect(owner.resolve(devices, 'not_booked', 'quiet', 35_000).devices).toBe(devices);

    expect(owner.resolve(devices, 'not_booked', 'charging', 40_000).devices).not.toBe(devices);
    expect(owner.resolve(devices, 'not_booked', 'quiet', 41_000).devices).not.toBe(devices);
    expect(owner.resolve(devices, 'not_booked', 'charging', 51_000).devices).not.toBe(devices);
    expect(owner.resolve(devices, 'not_booked', 'quiet', 80_000).devices).not.toBe(devices);
  });

  it('does not start a grace period without an opted-in battery with a current strategy', () => {
    const owner = new ContinuousBatteryEvHold(id => scheduledBatteryRead(id !== 'opt-out'));
    const devices = [scheduledBattery('opt-in', supply)];
    owner.resolve([scheduledBattery('opt-out', supply)], 'not_booked', 'charging', 0);
    expect(owner.resolve(devices, 'not_booked', 'quiet', 1000).devices).toBe(devices);
  });

  it('pauses the house cover of a battery with planning on but no current plan, and leaves planning off alone', () => {
    const planned = scheduledBatteryRead(true);
    const reads: Record<string, ContinuousBatteryPlanRead> = {
      waiting: { status: 'waiting', config: planned.config, reason: 'prices_unavailable' },
      off: { status: 'disabled', config: { ...planned.config, enabled: false } },
    };
    const owner = new ContinuousBatteryEvHold(id => reads[id]);
    const unplanned = (id: string) => {
      const { continuousPlan: _plan, ...storage } = scheduledBattery(id, supply).storage;
      return { ...scheduledBattery(id, supply), storage };
    };
    const devices = [unplanned('waiting'), unplanned('off')];

    const charging = owner.resolve(devices, 'not_booked', 'charging', 1000);
    expect(charging.dischargeStopsForEv).toEqual(new Set(['waiting']));
    expect(charging.devices[0]).toMatchObject({
      storage: { continuousPlan: { reason: 'hold_for_ev', setpointW: 0, validUntilMs: 31_000, storesSurplus: true } },
    });
    expect(charging.devices[1]).toBe(devices[1]);

    // An expired plan counts as none.
    const expired = [scheduledBattery('waiting', { ...supply, validUntilMs: 1000 })];
    expect(owner.resolve(expired, 'booked', 'quiet', 1000).devices[0])
      .toMatchObject({ storage: { continuousPlan: { reason: 'hold_for_ev', validUntilMs: 31_000 } } });
  });
});
