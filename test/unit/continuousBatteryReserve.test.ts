import { continuousReserveCeilingW } from '../../lib/battery/continuousBatteryReserve';
import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';

const config = { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, usableCapacityKWh: 10, minimumReservePercent: 20 };
const level = (percent: number) => ({ percent, observedAtMs: 0 });
const off = { status: 'disabled', config: { ...config, enabled: false } } as const;
const on = { status: 'disabled', config: { ...config, enabled: true } } as const;

describe('the minimum reserve as a discharge ceiling', () => {
  it('with planning on, bounds discharge by the energy above the reserve within the hour', () => {
    const atHalf = continuousReserveCeilingW(on, level(50), 5000);
    expect(atHalf).toBeGreaterThan(0);
    expect(atHalf).toBeLessThan(5000 * 10);
    expect(continuousReserveCeilingW(on, level(30), 5000)).toBeCloseTo(10 * 10 * 10 * Math.sqrt(0.9));
    expect(continuousReserveCeilingW(on, level(20), 5000)).toBe(0);
  });

  it('with planning on, allows no discharge on an unread level', () => {
    expect(continuousReserveCeilingW(on, undefined, 5000)).toBe(0);
  });

  it('with planning off, is a floor only: the delivery ceiling stands above the reserve', () => {
    // A 20 kWh, 5 kW battery the owner never sized: the default capacity must not cap it.
    expect(continuousReserveCeilingW(off, level(30), 5000)).toBe(5000);
    expect(continuousReserveCeilingW(off, level(21), 5000)).toBe(5000);
  });

  it('with planning off, allows no discharge at or below the reserve', () => {
    expect(continuousReserveCeilingW(off, level(20), 5000)).toBe(0);
    expect(continuousReserveCeilingW(off, level(5), 5000)).toBe(0);
  });

  it('with planning off, leaves the delivery ceiling on an unread level', () => {
    expect(continuousReserveCeilingW(off, undefined, 5000)).toBe(5000);
  });
});
