const { info } = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock('../../lib/logging/logger', () => ({ getLogger: () => ({ info }) }));

import { createCallRateLog } from '../../lib/diagnostics/callRateLog';
import { countHomeyApiCall } from '../../lib/device/transport/homeyApiCallCount';
import { getPerfSnapshot, incPerfCounter } from '../../lib/utils/perfCounters';

const MINUTE = 60_000;

describe('countHomeyApiCall', () => {
  it('counts a call under its method and path, with ids collapsed', () => {
    countHomeyApiCall('GET', '/api/manager/devices/device/378bcd81-bc9c-4eb6-93e1-a97b7e84b743');
    countHomeyApiCall('PUT', '/api/manager/devices/device/378bcd81-bc9c-4eb6-93e1-a97b7e84b743/capability/onoff');
    countHomeyApiCall('GET', '/api/manager/zones/zone?x=1');
    const counts = getPerfSnapshot().counts;
    expect(counts['homey_api.GET manager/devices/device/:id']).toBeGreaterThanOrEqual(1);
    expect(counts['homey_api.PUT manager/devices/device/:id/capability/onoff']).toBeGreaterThanOrEqual(1);
    expect(counts['homey_api.GET manager/zones/zone']).toBeGreaterThanOrEqual(1);
  });
});

describe('createCallRateLog', () => {
  beforeEach(() => info.mockReset());

  it('logs the watched counters that ran more often than a healthy home runs them', () => {
    const log = createCallRateLog(0);
    for (let i = 0; i < 250; i += 1) incPerfCounter('device_refresh.temperature_recovery_total');
    for (let i = 0; i < 80; i += 1) incPerfCounter('device_refresh.device_poll_total');
    for (let i = 0; i < 40; i += 1) incPerfCounter('plan_rebuild_total');
    log.onInterval(10 * MINUTE);

    expect(info).toHaveBeenCalledOnce();
    expect(info.mock.calls[0]?.[0]).toMatchObject({
      event: 'frequent_calls',
      windowMinutes: 10,
      calls: [{ key: 'device_refresh.temperature_recovery_total', count: 250, perMinute: 25 }],
    });
  });

  it('attributes high device volume even when individual callers are below the threshold', () => {
    const log = createCallRateLog(0);
    incPerfCounter('device_refresh.inventory_live_feed_total', 4);
    incPerfCounter('device_refresh_read.full_inventory_total', 2);
    incPerfCounter('device_refresh_read.full_devices_total', 1300);
    log.onInterval(10 * MINUTE);
    expect(info.mock.calls[0]?.[0]).toMatchObject({
      calls: [{ key: 'device_refresh_read.full_devices_total', count: 1300, perMinute: 130 }],
      refreshCounts: {
        'device_refresh.inventory_live_feed_total': 4,
        'device_refresh_read.full_inventory_total': 2,
      },
    });
  });

  it('logs nothing in a window of the steady polling a healthy home runs', () => {
    const log = createCallRateLog(0);
    for (let i = 0; i < 120; i += 1) incPerfCounter('homey_api.GET manager/flow/flowcardtrigger');
    log.onInterval(10 * MINUTE);
    expect(info).not.toHaveBeenCalled();
  });

  it('measures each window from the previous one, not from start', () => {
    const log = createCallRateLog(0);
    for (let i = 0; i < 300; i += 1) incPerfCounter('homey_api.GET manager/energy/live');
    log.onInterval(10 * MINUTE);
    info.mockReset();
    log.onInterval(20 * MINUTE);
    expect(info).not.toHaveBeenCalled();
  });
});
