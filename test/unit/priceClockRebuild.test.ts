import { needsPriceClockRebuild } from '../../lib/plan/planOperatingMode';
import type { DevicePlan, DevicePlanDevice } from '../../lib/plan/planTypes';
import { partialDouble } from '../helpers/partialDouble';

const idle: DevicePlan = {
  meta: partialDouble<DevicePlan['meta']>({ operatingMode: 'price_only', generation: 1 }),
  devices: [], storageReleases: [], inverterDecisions: [], chargingPhaseDecisions: [],
};

describe('price clock rebuilds', () => {
  it('starts a price plan on an empty or metered previous plan', () => {
    const metered = { ...idle, meta: partialDouble<DevicePlan['meta']>({ operatingMode: 'metered' }) };
    expect(needsPriceClockRebuild(null, false)).toBe(true);
    expect(needsPriceClockRebuild(metered, false)).toBe(true);
  });

  it('ticks for a current task and leaves an idle price plan alone', () => {
    expect(needsPriceClockRebuild(idle, true)).toBe(true);
    expect(needsPriceClockRebuild(idle, false)).toBe(false);
  });

  it.each([
    partialDouble<DevicePlanDevice>({ priceOnlyControl: 'temperature' }),
    partialDouble<DevicePlanDevice>({ isBatteryOrSolar: true }),
  ])('continues a device controlled on the price clock', device => {
    expect(needsPriceClockRebuild({ ...idle, devices: [device] }, false)).toBe(true);
  });

  it.each([
    { storageReleases: [{ deviceId: 'battery', reason: 'idle' }] },
    { inverterDecisions: [{ deviceId: 'solar', kind: 'release' }] },
    { chargingPhaseDecisions: [{ deviceId: 'charger', kind: 'release' }] },
  ] satisfies Partial<DevicePlan>[])('continues each outstanding device release', release => {
    expect(needsPriceClockRebuild({ ...idle, ...release }, false)).toBe(true);
  });
});
