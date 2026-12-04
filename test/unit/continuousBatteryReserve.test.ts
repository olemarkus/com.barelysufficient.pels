import { continuousReserveCeilingW } from '../../lib/battery/continuousBatteryReserve';
import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';

const config = { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, usableCapacityKWh: 10, minimumReservePercent: 20 };
const level = (percent: number) => ({ percent, observedAtMs: 0 });

describe('the minimum reserve as a discharge ceiling', () => {
  it('bounds discharge with planning off as with planning on', () => {
    const off = continuousReserveCeilingW({ status: 'disabled', config: { ...config, enabled: false } }, level(50));
    const on = continuousReserveCeilingW({ status: 'disabled', config: { ...config, enabled: true } }, level(50));
    expect(off).toBeGreaterThan(0);
    expect(off).toBe(on);
    expect(continuousReserveCeilingW({ status: 'disabled', config }, level(20))).toBe(0);
  });

  it('allows no discharge on an unread level', () => {
    expect(continuousReserveCeilingW({ status: 'disabled', config }, undefined)).toBe(0);
  });
});
