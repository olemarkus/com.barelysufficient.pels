import { describe, expect, it, vi } from 'vitest';
import { createHomeModeCatalog } from '../../lib/home/homeModeCatalog';
import { getLogger } from '../../lib/logging/logger';
import {
  CAPACITY_PRIORITIES, MAIN_HOME_ID, MODE_ALIASES, MODE_DEVICE_TARGETS, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';

const buildCatalog = (readDeviceControlAdapter: (deviceId: string) => undefined = () => undefined) => {
  resetMockHomey();
  const { settings } = mockHomeyInstance;
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_PRIORITIES, { Home: { a: 1, b: 2 }, Ranked: { b: 1, a: 2 } });
  settings.set(MODE_DEVICE_TARGETS, { Home: { a: 21 }, Night: { a: 18 } });
  settings.set(MODE_ALIASES, { sleep: 'Night', old: 'Ranked' });
  return createHomeModeCatalog(
    MAIN_HOME_ID, settings as never, () => { throw new Error('Main reads its own catalog'); },
    () => ({ a: true, b: true }), () => undefined, () => getLogger('homes'),
    { readHomeBatteryDevices: () => ({ status: 'resolved', deviceIds: new Set() }), readDeviceControlAdapter },
  );
};

describe('home mode names', () => {
  it('lists the modes of the priorities and the targets, the operating mode first', () => {
    expect([...buildCatalog().getAllModes()]).toEqual(['Home', 'Ranked', 'Night']);
  });

  it('resolves a renamed mode whether only its targets or only its priorities are stored', () => {
    const catalog = buildCatalog();
    expect(catalog.resolveModeName('Sleep')).toBe('Night');
    expect(catalog.resolveModeName('Old')).toBe('Ranked');
    expect(catalog.resolveModeName('Home')).toBe('Home');
  });

  // Schedules and mode preparations resolve names many times in one plan build.
  it('reads no device to name a mode', () => {
    const readDeviceControlAdapter = vi.fn(() => undefined);
    const catalog = buildCatalog(readDeviceControlAdapter);
    catalog.getSnapshot();
    expect(readDeviceControlAdapter).toHaveBeenCalled();
    readDeviceControlAdapter.mockClear();
    catalog.resolveModeName('Sleep');
    catalog.getAllModes();
    expect(readDeviceControlAdapter).not.toHaveBeenCalled();
  });
});
