// Unit tests for the past-tasks device-filter shared-domain helpers (v2.7.4
// PR-19). Two concerns: unique-device derivation order, and list narrowing
// (including stale-filter self-heal). Both feed the chip-row affordance on the
// past-tasks list — keeping the helpers in shared-domain so the UI and runtime
// log breadcrumbs render identical strings (per
// `feedback_ui_text_shared_with_logs.md`). The active-filter empty-state copy
// was removed in PR-29: the self-heal makes the filtered list never empty, so
// the branch and its string were dead.
import type { PlanHistoryFixture } from '../../../test/utils/planHistoryFixtures.ts';
import {
  filterPlanHistoryByDevice,
  resolveSmartTaskHistoryFilterDevices,
} from '../src/ui/deferredPlanHistoryDeviceFilter.ts';

type EntryShape = Pick<PlanHistoryFixture, 'deviceId' | 'deviceName'>;

const buildEntry = (deviceId: string, deviceName: string = deviceId): EntryShape => ({
  deviceId,
  deviceName,
});

describe('resolveSmartTaskHistoryFilterDevices', () => {
  it('returns one entry per unique device id in first-seen order', () => {
    const result = resolveSmartTaskHistoryFilterDevices([
      buildEntry('dev_a', 'Boiler'),
      buildEntry('dev_b', 'Connected 300'),
      buildEntry('dev_a', 'Boiler'),
      buildEntry('dev_c', 'Tesla'),
    ]);
    expect(result.map((d) => d.deviceId)).toEqual(['dev_a', 'dev_b', 'dev_c']);
    expect(result.map((d) => d.deviceName)).toEqual(['Boiler', 'Connected 300', 'Tesla']);
  });

  it('returns an empty list for an empty input', () => {
    expect(resolveSmartTaskHistoryFilterDevices([])).toEqual([]);
  });
});

describe('filterPlanHistoryByDevice', () => {
  const entries: ReadonlyArray<{ deviceId: string; tag: string }> = [
    { deviceId: 'dev_a', tag: 'a1' },
    { deviceId: 'dev_b', tag: 'b1' },
    { deviceId: 'dev_a', tag: 'a2' },
  ];

  it('returns the entries unchanged when deviceId is null (the "All" case)', () => {
    const result = filterPlanHistoryByDevice(entries, null);
    expect(result.map((e) => e.tag)).toEqual(['a1', 'b1', 'a2']);
  });

  it('narrows to a single device when deviceId matches', () => {
    const result = filterPlanHistoryByDevice(entries, 'dev_a');
    expect(result.map((e) => e.tag)).toEqual(['a1', 'a2']);
  });

  it('self-heals to the unfiltered list when deviceId is unknown', () => {
    // Stale persisted filter pointing at a removed device must not leave the
    // user staring at an empty archive when entries exist for other devices.
    const result = filterPlanHistoryByDevice(entries, 'dev_z');
    expect(result.map((e) => e.tag)).toEqual(['a1', 'b1', 'a2']);
  });

  it('returns a defensive shallow copy so the caller can mutate freely', () => {
    const result = filterPlanHistoryByDevice(entries, null);
    expect(result).not.toBe(entries);
  });
});
