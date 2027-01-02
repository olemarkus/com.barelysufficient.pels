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
  batteryIds: new Set(), everyDeviceRead: true,
});
const WITH_TANK = homeyLists({ tank: 'Tank', floor: 'Floor' });
const WITHOUT_TANK = homeyLists({ floor: 'Floor' });

describe('how long stored device data is kept for a device missing from Homey', () => {
  let database: UserdataDatabase;
  let settings: MockSettings;
  let logs: LoggerCapture;
  let running: DeviceData[] = [];
  let readFullDeviceList: () => Promise<void>;

  beforeEach(() => {
    vi.useFakeTimers({ now: START_MS });
    database = openUserdataDatabase(':memory:');
    settings = new MockSettings();
    logs = captureLogger('info');
    running = [];
    readFullDeviceList = vi.fn(async () => {});
  });

  afterEach(() => {
    for (const data of running) data.detach(settings);
    database.close();
    logs.restore();
    vi.useRealTimers();
  });

  const start = (...holders: DeviceDataHolder[]) => {
    const data = new DeviceData(settings, new TimerRegistry(), () => database, holders, () => readFullDeviceList());
    data.attach(settings);
    running.push(data);
    return data;
  };
  /** The time until `ms` passes, then Homey answers with `list`. */
  const listAt = async (data: DeviceData, ms: number, list: HomeyDeviceList) => {
    await vi.advanceTimersByTimeAsync(ms - Date.now());
    data.observeDeviceList(list);
    await vi.advanceTimersByTimeAsync(0);
  };
  const request = async (...deviceIds: string[]) => {
    settings.set(DEVICE_DATA_CLEAR_REQUEST, { id: REQUEST_ID, deviceIds });
    await vi.advanceTimersByTimeAsync(0);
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

  const HOUR_MS = 60 * 60 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  const sinceOf = (data: DeviceData) => (
    data.read().devices.find(({ deviceId }) => deviceId === 'tank')?.presence
  );

  it('keeps the name and the time counted across a restart, and clears only on a list of its own', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    const before = start(holder);
    await listAt(before, START_MS, WITH_TANK);
    await listAt(before, START_MS + 1, WITHOUT_TANK);
    await vi.advanceTimersByTimeAsync(MISSING_DEVICE_RETENTION_MS);
    before.detach(settings);

    const after = start(holder);
    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);
    // Homey has not answered this run yet.
    expect(after.read().devices).toEqual([{ deviceId: 'tank', name: 'Tank', presence: { state: 'listed' } }]);
    expect([...held]).toEqual(['tank']);

    await listAt(after, Date.now(), WITHOUT_TANK);
    expect([...held]).toEqual([]);
  });

  it('does not count the time PELS is not running', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    let data = start(holder);
    await listAt(data, START_MS, WITHOUT_TANK);
    await vi.advanceTimersByTimeAsync(DAY_MS);
    data.detach(settings);
    await vi.advanceTimersByTimeAsync(2 * MISSING_DEVICE_RETENTION_MS);
    data = start(holder);
    await listAt(data, Date.now(), WITHOUT_TANK);
    expect(sinceOf(data)).toEqual({ state: 'missing', sinceMs: Date.now() - DAY_MS });
    await listAt(data, Date.now() + MISSING_DEVICE_RETENTION_MS - DAY_MS - 1, WITHOUT_TANK);
    expect([...held]).toEqual(['tank']);
    await listAt(data, Date.now() + 1, WITHOUT_TANK);
    expect([...held]).toEqual([]);
  });

  it('loses at most an hour of the time counted when PELS is stopped without notice', async () => {
    const { holder } = heldIn('settings', 'tank');
    await listAt(start(holder), START_MS, WITHOUT_TANK);
    await vi.advanceTimersByTimeAsync(5 * HOUR_MS + 1);
    const after = start(holder);
    await listAt(after, Date.now(), WITHOUT_TANK);
    expect(sinceOf(after)).toEqual({ state: 'missing', sinceMs: Date.now() - 5 * HOUR_MS });
  });

  // Homey starts with its clock behind, and has it corrected while PELS runs or after a restart.
  it.each([
    { behindMs: 42 * DAY_MS, restart: false }, { behindMs: 42 * DAY_MS, restart: true },
    { behindMs: START_MS, restart: false }, { behindMs: -400 * DAY_MS, restart: false },
  ])('gives a device the full 30 days whatever the clock is corrected by: %o', async ({ behindMs, restart }) => {
    const { holder, held } = heldIn('settings', 'tank');
    vi.setSystemTime(START_MS - behindMs);
    let data = start(holder);
    await listAt(data, Date.now(), WITHOUT_TANK);
    await vi.advanceTimersByTimeAsync(60_000);
    if (restart) {
      data.detach(settings);
      data = start(holder);
      await listAt(data, Date.now(), WITHOUT_TANK);
    }
    vi.setSystemTime(START_MS);
    await listAt(data, START_MS, WITHOUT_TANK);
    expect([...held]).toEqual(['tank']);
    const sinceMs = START_MS - 60_000;
    expect(sinceOf(data)).toEqual({ state: 'missing', sinceMs });

    await listAt(data, sinceMs + MISSING_DEVICE_RETENTION_MS - 1, WITHOUT_TANK);
    expect([...held]).toEqual(['tank']);
    await listAt(data, sinceMs + MISSING_DEVICE_RETENTION_MS, WITHOUT_TANK);
    expect([...held]).toEqual([]);
  });

  it('starts at nothing for a device that was back while the store could not be read', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    let data = start(holder);
    await listAt(data, START_MS, WITHOUT_TANK);
    await vi.advanceTimersByTimeAsync(20 * DAY_MS);
    data.detach(settings);

    data = start(holder);
    vi.spyOn(database, 'transaction').mockImplementationOnce(() => { throw new Error('disk I/O error'); });
    await listAt(data, Date.now(), WITH_TANK);
    await listAt(data, Date.now() + DAY_MS, WITHOUT_TANK);
    expect(sinceOf(data)).toEqual({ state: 'missing', sinceMs: Date.now() });
    await listAt(data, Date.now() + MISSING_DEVICE_RETENTION_MS - 1, WITHOUT_TANK);
    expect([...held]).toEqual(['tank']);
  });

  it('asks Homey for a new list once a device is due, and clears on that list alone', async () => {
    const { holder, held } = heldIn('settings', 'tank', 'floor');
    const data = start(holder);
    await listAt(data, START_MS, WITHOUT_TANK);
    await vi.advanceTimersByTimeAsync(MISSING_DEVICE_RETENTION_MS - 1);
    expect(readFullDeviceList).not.toHaveBeenCalled();

    readFullDeviceList = vi.fn(async () => { throw new Error('Homey unavailable'); });
    await vi.advanceTimersByTimeAsync(1);
    expect(readFullDeviceList).toHaveBeenCalledOnce();
    expect([...held]).toEqual(['tank', 'floor']);

    readFullDeviceList = vi.fn(async () => { data.observeDeviceList(WITHOUT_TANK); });
    await vi.advanceTimersByTimeAsync(HOUR_MS + 1);
    expect([...held]).toEqual(['floor']);
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(readFullDeviceList).toHaveBeenCalledOnce();
  });

  it('keeps a device that the new list has again', async () => {
    const { holder, held } = heldIn('settings', 'tank');
    const data = start(holder);
    readFullDeviceList = vi.fn(async () => { data.observeDeviceList(WITH_TANK); });
    await listAt(data, START_MS, WITHOUT_TANK);
    await vi.advanceTimersByTimeAsync(MISSING_DEVICE_RETENTION_MS + 1);
    expect(readFullDeviceList).toHaveBeenCalledOnce();
    expect([...held]).toEqual(['tank']);
    expect(sinceOf(data)).toEqual({ state: 'listed' });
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
