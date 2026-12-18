import { describe, expect, it, vi } from 'vitest';
import { resolvePvForecastSourceSetting } from '../../setup/pvForecastSourceSetting';

const settingsWith = (value: unknown): { get: (key: string) => unknown } => ({ get: () => value });

describe('resolvePvForecastSourceSetting', () => {
  it('passes through the three valid values in one read', () => {
    for (const value of ['auto', 'homey_energy', 'learned'] as const) {
      const get = vi.fn(() => value);
      expect(resolvePvForecastSourceSetting({ get })).toBe(value);
      expect(get).toHaveBeenCalledTimes(1);
    }
  });

  it('classifies a never-written key as auto in one read', () => {
    // Homey answers an unset key with null, and undefined is the other absence.
    for (const absent of [null, undefined]) {
      const get = vi.fn(() => absent);
      expect(resolvePvForecastSourceSetting({ get })).toBe('auto');
      expect(get).toHaveBeenCalledTimes(1);
    }
  });

  it('classifies junk as auto', () => {
    expect(resolvePvForecastSourceSetting(settingsWith('openmeteo'))).toBe('auto');
    expect(resolvePvForecastSourceSetting(settingsWith(1))).toBe('auto');
    expect(resolvePvForecastSourceSetting(settingsWith({ source: 'learned' }))).toBe('auto');
  });

  it('absorbs a thrown settings read', () => {
    const throwing = { get: () => { throw new Error('settings.get failure'); } };
    expect(resolvePvForecastSourceSetting(throwing)).toBe('auto');
  });
});
