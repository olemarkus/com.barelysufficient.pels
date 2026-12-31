// When stored device data is cleared, and when it is not: the 30 days a device
// may be missing from Homey's full list, over the real userdata database.
import type { DeviceDataHolder } from '../../lib/ports/deviceDataHolder';
import type { HomeyDeviceList } from '../../lib/ports/homeyDeviceList';
import { DeviceData } from '../../lib/deviceData';
import { MISSING_DEVICE_RETENTION_MS } from '../../lib/deviceData/devicePresence';
import { createSmartTaskDataHolder } from '../../lib/objectives/deferredObjectives/smartTaskDataHolder';
import { openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import type { SettingsUiSmartTaskCancelResponse } from '../../packages/contracts/src/smartTaskEdit';
import { DEVICE_DATA_CLEAR_REQUEST } from '../../packages/shared-domain/src/settings/deviceDataClear';
import { MockSettings } from '../mocks/homey';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';

const START_MS = Date.UTC(2026, 5, 1, 12);
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';

/** A store holding something for `ids`. */
const heldIn = (name: string, ...ids: string[]) => {
  const held = new Set(ids);
  const holder: DeviceDataHolder = {
    name,
    deviceIds: () => held,
    clear: (cleared) => { for (const id of cleared) held.delete(id); return true; },
  };
  return { holder, held };
};

const homeyLists = (names: Record<string, string>): HomeyDeviceList => ({
  names: new Map(Object.entries(names)), has: (id) => Object.hasOwn(names, id),
});
const WITH_TANK = homeyLists({ tank: 'Tank', floor: 'Floor' });
const WITHOUT_TANK = homeyLists({ floor: 'Floor' });

describe('how long stored device data is kept for a device missing from Homey', () => {
  let database: UserdataDatabase;
  let settings: MockSettings;
  let logs: LoggerCapture;
  let running: DeviceData[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ now: START_MS });
    database = openUserdataDatabase(':memory:');
    settings = new MockSettings();
    logs = captureLogger('info');
    running = [];
  });

  afterEach(() => {
    for (const data of running) data.detach(settings);
    database.close();
    logs.restore();
    vi.useRealTimers();
  });

  const start = (...holders: DeviceDataHolder[]) => {
    const data = new DeviceData(settings, new TimerRegistry(), () => database, holders);
    data.attach(settings);
    running.push(data);
    return data;
  };
  const listAt = async (data: DeviceData, ms: number, list: HomeyDeviceList) => {
    vi.setSystemTime(ms);
    data.observeDeviceList(list);
    await vi.advanceTimersByTimeAsync(1);
  };
  const request = async (...deviceIds: string[]) => {
    settings.set(DEVICE_DATA_CLEAR_REQUEST, { id: REQUEST_ID, deviceIds });
    await vi.advanceTimersByTimeAsync(1);
  };

  it('keeps everything until the device has been missing for 30 days, then clears it', async () => {
    const { holder, held } = heldIn('settings', 'tank', 'floor');
    const data = start(holder);
    await listAt(data, START_MS, WITH_TANK);
    await listAt(data, START_MS, WITHOUT_TANK);
    expect(data.isMissing('tank')).toBe(true);

    await listAt(data, START_MS + MISSING_DEVICE_RETENTION_MS - 1, WITHOUT_TANK);
    expect([...held]).toEqual(['tank', 'floor']);
    expect(data.read().devices).toContainEqual(
      { deviceId: 'tank', name: 'Tank', presence: { state: 'missing', sinceMs: START_MS } },
    );

    await listAt(data, START_MS + MISSING_DEVICE_RETENTION_MS, WITHOUT_TANK);
    expect([...held]).toEqual(['floor']);
    expect(data.read().devices.map(({ deviceId }) => deviceId)).toEqual(['floor']);
    expect(logs.findEvents('device_with_data_missing')).toHaveLength(1);
    expect(logs.findEvents('device_data_cleared')).toEqual([
      expect.objectContaining({ trigger: 'automatic', deviceIds: ['tank'] }),
    ]);
  });

  it('starts the 30 days again for a device that was back in between', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    const data = start(holder);
    await listAt(data, START_MS, WITHOUT_TANK);
    await listAt(data, START_MS + MISSING_DEVICE_RETENTION_MS - 2, WITH_TANK);
    expect(data.isMissing('tank')).toBe(false);
    expect(logs.findEvents('device_with_data_returned')).toHaveLength(1);

    const goneAgainMs = START_MS + MISSING_DEVICE_RETENTION_MS - 1;
    await listAt(data, goneAgainMs, WITHOUT_TANK);
    await listAt(data, goneAgainMs + MISSING_DEVICE_RETENTION_MS - 1, WITHOUT_TANK);
    expect([...held]).toEqual(['tank']);
    await listAt(data, goneAgainMs + MISSING_DEVICE_RETENTION_MS, WITHOUT_TANK);
    expect([...held]).toEqual([]);
  });

  it('keeps the name and the date across a restart, and clears only on a list of its own', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    const before = start(holder);
    await listAt(before, START_MS, WITH_TANK);
    await listAt(before, START_MS + 1, WITHOUT_TANK);
    before.detach(settings);

    vi.setSystemTime(START_MS + 1 + MISSING_DEVICE_RETENTION_MS);
    const after = start(holder);
    await vi.advanceTimersByTimeAsync(1);
    // Homey has not answered this run yet.
    expect(after.read().devices).toEqual([{ deviceId: 'tank', name: 'Tank', presence: { state: 'listed' } }]);
    expect([...held]).toEqual(['tank']);

    await listAt(after, START_MS + MISSING_DEVICE_RETENTION_MS, WITHOUT_TANK);
    expect(after.read().devices).toEqual([
      { deviceId: 'tank', name: 'Tank', presence: { state: 'missing', sinceMs: START_MS + 1 } },
    ]);
    await listAt(after, START_MS + 1 + MISSING_DEVICE_RETENTION_MS, WITHOUT_TANK);
    expect([...held]).toEqual([]);
  });

  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const sinceOf = (data: DeviceData) => (
    data.read().devices.find(({ deviceId }) => deviceId === 'tank')?.presence
  );

  it('names no date before the clock is set', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    const data = start(holder);
    await listAt(data, Date.UTC(1970, 0, 2), WITHOUT_TANK);
    expect(data.isMissing('tank')).toBe(true);
    expect(data.read().devices).toEqual([{ deviceId: 'tank', presence: { state: 'missing' } }]);
    await listAt(data, START_MS, WITHOUT_TANK);
    await listAt(data, START_MS + MISSING_DEVICE_RETENTION_MS - 1, WITHOUT_TANK);
    expect([...held]).toEqual(['tank']);
    await listAt(data, START_MS + MISSING_DEVICE_RETENTION_MS, WITHOUT_TANK);
    expect([...held]).toEqual([]);
  });

  it.each([false, true])('keeps a date while the clock is behind and after it is corrected (restart: %s)', async (restart) => {
    const { holder, held } = heldIn('settings', 'tank');
    let data = start(holder);
    await listAt(data, START_MS, WITHOUT_TANK);
    data.detach(settings);
    // Homey starts six weeks behind.
    vi.setSystemTime(START_MS - 6 * WEEK_MS);
    data = start(holder);
    await listAt(data, START_MS - 6 * WEEK_MS, WITHOUT_TANK);
    expect(sinceOf(data)).toEqual({ state: 'missing', sinceMs: START_MS });
    if (restart) {
      data.detach(settings);
      data = start(holder);
    }
    await listAt(data, START_MS + 60_000, WITHOUT_TANK);
    expect(sinceOf(data)).toEqual({ state: 'missing', sinceMs: START_MS });
    expect([...held]).toEqual(['tank']);
    await listAt(data, START_MS + MISSING_DEVICE_RETENTION_MS, WITHOUT_TANK);
    expect([...held]).toEqual([]);
  });

  it.each([false, true])(
    'gives a device first missed on a clock behind the full 30 days from its correction (restart: %s)',
    async (restart) => {
      const { holder, held } = heldIn('settings', 'tank');
      let data = start(holder);
      await listAt(data, START_MS, WITH_TANK);
      data.detach(settings);
      vi.setSystemTime(START_MS - 6 * WEEK_MS);
      data = start(holder);
      await listAt(data, START_MS - 6 * WEEK_MS, WITHOUT_TANK);
      expect(data.isMissing('tank')).toBe(true);
      expect(data.read().devices).toEqual([{ deviceId: 'tank', name: 'Tank', presence: { state: 'missing' } }]);
      if (restart) {
        data.detach(settings);
        data = start(holder);
      }
      const correctedMs = START_MS + 60_000;
      await listAt(data, correctedMs, WITHOUT_TANK);
      expect(sinceOf(data)).toEqual({ state: 'missing', sinceMs: correctedMs });
      await listAt(data, correctedMs + MISSING_DEVICE_RETENTION_MS - 1, WITHOUT_TANK);
      expect([...held]).toEqual(['tank']);
      await listAt(data, correctedMs + MISSING_DEVICE_RETENTION_MS, WITHOUT_TANK);
      expect([...held]).toEqual([]);
    },
  );

  it('takes a device back while the clock is behind', async () => {
    const { holder } = heldIn('settings', 'tank');
    const data = start(holder);
    await listAt(data, START_MS, WITHOUT_TANK);
    await listAt(data, START_MS - WEEK_MS, WITH_TANK);
    expect(sinceOf(data)).toEqual({ state: 'listed' });
    const goneAgainMs = START_MS + MISSING_DEVICE_RETENTION_MS;
    await listAt(data, goneAgainMs, WITHOUT_TANK);
    expect(sinceOf(data)).toEqual({ state: 'missing', sinceMs: goneAgainMs });
  });

  it('clears nothing when a due clear runs on a clock set back in the meantime', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    const data = start(holder);
    await listAt(data, START_MS, WITHOUT_TANK);
    vi.setSystemTime(START_MS + MISSING_DEVICE_RETENTION_MS);
    data.observeDeviceList(WITHOUT_TANK);
    vi.setSystemTime(START_MS + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect([...held]).toEqual(['tank']);
  });

  it('saves the time of the latest list once an hour while nothing else changes', async () => {
    const { holder } = heldIn('settings', 'tank');
    const data = start(holder);
    const savedMs = () => database.prepare('SELECT time_json FROM device_presence_lists').all()
      .map((row) => JSON.parse(String(row.time_json)).atMs);
    await listAt(data, START_MS, WITH_TANK);
    await listAt(data, START_MS + 60 * 60 * 1000 - 1, WITH_TANK);
    expect(savedMs()).toEqual([START_MS]);
    await listAt(data, START_MS + 60 * 60 * 1000, WITH_TANK);
    expect(savedMs()).toEqual([START_MS + 60 * 60 * 1000]);
  });

  it('clears the other stores when a Smart task cannot be cancelled, and tries again at the next list', async () => {
    let answer: SettingsUiSmartTaskCancelResponse = { ok: false, reason: 'unavailable' };
    let hasTask = true;
    const task = createSmartTaskDataHolder({
      readUserObjectiveStore: () => ({
        readRoster: () => ({
          status: 'resolved',
          settings: { objectivesByDeviceId: hasTask ? { tank: {
            enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 60, deadlineAtMs: START_MS,
          } } : {} },
        }),
      }) as ReturnType<Parameters<typeof createSmartTaskDataHolder>[0]['readUserObjectiveStore']>,
      cancelDeferredObjective: () => { hasTask = !answer.ok; return answer; },
    });
    const { holder, held } = heldIn('settings', 'tank');
    const data = start(task, holder);
    await listAt(data, START_MS, WITHOUT_TANK);
    const dueMs = START_MS + MISSING_DEVICE_RETENTION_MS;
    await listAt(data, dueMs, WITHOUT_TANK);
    await listAt(data, dueMs + 1, WITHOUT_TANK);
    expect([...held]).toEqual([]);
    expect(data.read().devices).toEqual([
      { deviceId: 'tank', presence: { state: 'missing', sinceMs: START_MS } },
    ]);
    expect(logs.findEvents('device_data_clear_incomplete')).toEqual([
      expect.objectContaining({ trigger: 'automatic', failures: [{ store: 'smart_tasks' }] }),
    ]);

    answer = { ok: true } as SettingsUiSmartTaskCancelResponse;
    await listAt(data, dueMs + 2, WITHOUT_TANK);
    expect(data.read().devices).toEqual([]);
    expect(logs.findEvents('device_data_cleared')).toHaveLength(1);
  });

  it('clears a listed device on request, and says when a store could not be cleared', async () => {
    const { holder, held } = heldIn('settings', 'tank', 'floor');
    let readable = false;
    const unread: DeviceDataHolder = { name: 'unread', deviceIds: () => null, clear: () => readable };
    const data = start(unread, holder);
    await listAt(data, START_MS, WITH_TANK);

    await request('tank');
    expect([...held]).toEqual(['floor']);
    expect(data.read().clear).toEqual({ state: 'failed', requestId: REQUEST_ID });

    readable = true;
    await request('tank');
    expect(data.read().clear).toEqual({ state: 'done', requestId: REQUEST_ID });
    expect(logs.findEvents('device_data_cleared')).toEqual([
      expect.objectContaining({ trigger: 'manual', deviceIds: ['tank'] }),
    ]);
  });

  it('does not carry out a request left from an earlier run', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    settings.set(DEVICE_DATA_CLEAR_REQUEST, { id: REQUEST_ID, deviceIds: ['tank'] });
    const data = start(holder);
    await listAt(data, START_MS, WITH_TANK);
    expect([...held]).toEqual(['tank']);
    expect(data.read().clear).toEqual({ state: 'idle' });
  });

  it('keeps the date of a device whose only store cannot be read for a while', async () => {
    let readable = true;
    const { holder, held } = heldIn('settings', 'tank');
    const data = start({ ...holder, deviceIds: () => (readable ? held : null) });
    await listAt(data, START_MS, WITHOUT_TANK);
    readable = false;
    await listAt(data, START_MS + 1000, WITHOUT_TANK);
    readable = true;
    await listAt(data, START_MS + 2000, WITHOUT_TANK);
    expect(data.read().devices).toEqual([
      { deviceId: 'tank', presence: { state: 'missing', sinceMs: START_MS } },
    ]);
  });
});
