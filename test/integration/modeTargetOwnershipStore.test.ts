import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { MODE_TARGET_OWNERSHIP_STATE } from '../../lib/utils/settingsKeys';
import { HomeModeOwnershipStore } from '../../lib/home/modeTargetOwnershipStore';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';

const { settings } = mockHomeyInstance;

describe('HomeModeOwnershipStore', () => {
  beforeEach(() => {
    resetMockHomey();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads an empty store as unwritten', () => {
    expect(new HomeModeOwnershipStore(settings).read()).toEqual({ state: 'unwritten' });
  });

  it('reads a key the key list does not name as unwritten', () => {
    settings.set('operating_mode', 'Home');

    expect(new HomeModeOwnershipStore(settings).read()).toEqual({ state: 'unwritten' });
  });

  it.each([
    ['throws', () => { throw new Error('settings unavailable'); }],
    ['answers malformed', () => 'not-a-list'],
  ])('reads an absent key as suspect when the key list %s', (_label, getKeys) => {
    vi.spyOn(settings, 'getKeys').mockImplementation(getKeys as unknown as typeof settings.getKeys);

    expect(new HomeModeOwnershipStore(settings).read()).toEqual({ state: 'suspect' });
  });

  it('reads a listed key that answers empty as suspect', () => {
    settings.set(MODE_TARGET_OWNERSHIP_STATE, null);

    expect(new HomeModeOwnershipStore(settings).read()).toEqual({ state: 'suspect' });
  });

  it('round-trips a validated ownership ledger in one key', () => {
    settings.set('operating_mode', 'Home');
    const store = new HomeModeOwnershipStore(settings);

    expect(store.write(new Map([['heater', 'h_area']]))).toBe(true);
    expect(store.read()).toEqual({
      state: 'present',
      owners: { heater: 'h_area' },
    });
    expect(settings.getKeys()).toEqual(['operating_mode', MODE_TARGET_OWNERSHIP_STATE]);
  });

  it.each([
    ['array', ['h_area']],
    ['class instance', new (class Ledger { heater = 'h_area'; })()],
    ['invalid owner', { heater: 'invalid:home' }],
    ['mixed validity', { heater: 'h_area', broken: 'invalid:home' }],
  ])('rejects a malformed %s ledger as a whole', (_label, value) => {
    settings.set(MODE_TARGET_OWNERSHIP_STATE, value);

    expect(new HomeModeOwnershipStore(settings).read()).toEqual({ state: 'suspect' });
  });

  it('rejects dangerous device keys without salvaging other entries', () => {
    const value = { heater: 'h_area' };
    Object.defineProperty(value, '__proto__', {
      configurable: true,
      enumerable: true,
      value: 'main',
    });
    settings.set(MODE_TARGET_OWNERSHIP_STATE, value);

    expect(new HomeModeOwnershipStore(settings).read()).toEqual({ state: 'suspect' });
  });

  it('classifies a thrown value read as suspect', () => {
    settings.set('operating_mode', 'Home');
    const originalGet = settings.get.bind(settings);
    vi.spyOn(settings, 'get').mockImplementation((key) => {
      if (key === MODE_TARGET_OWNERSHIP_STATE) throw new Error('settings unavailable');
      return originalGet(key);
    });

    expect(new HomeModeOwnershipStore(settings).read()).toEqual({ state: 'suspect' });
  });

  it('reports a failed write and leaves the key unwritten', () => {
    settings.set('operating_mode', 'Home');
    vi.spyOn(settings, 'set').mockImplementation(() => { throw new Error('write failed'); });

    expect(new HomeModeOwnershipStore(settings).write(new Map([['heater', 'h_area']]))).toBe(false);
    expect(settings.getKeys()).not.toContain(MODE_TARGET_OWNERSHIP_STATE);
  });

  it('refuses to write an implausible ledger', () => {
    expect(new HomeModeOwnershipStore(settings).write(new Map([['heater', 'invalid:home']]))).toBe(false);
    expect(settings.getKeys()).not.toContain(MODE_TARGET_OWNERSHIP_STATE);
  });
});
