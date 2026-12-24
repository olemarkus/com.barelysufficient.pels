import { describe, expect, it } from 'vitest';
import {
  createTrustedDeferredObjectiveSettingsReader,
  readAllObjectives,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import type {
  DeferredObjectiveSettingsEntry,
  DeferredObjectiveRoster,
} from '../../packages/contracts/src/deferredObjectiveSettings';
import { createInMemoryUserObjectives } from '../helpers/inMemoryUserObjectives';

const DEADLINE_MS = Date.UTC(2026, 0, 1, 18, 0, 0);
const HOUR_MS = 60 * 60 * 1000;

const evEntry: DeferredObjectiveSettingsEntry = {
  enabled: true,
  kind: 'ev_soc',
  enforcement: 'soft',
  targetPercent: 80,
  deadlineAtMs: DEADLINE_MS,
};

const tempEntry: DeferredObjectiveSettingsEntry = {
  enabled: true,
  kind: 'temperature',
  enforcement: 'soft',
  targetTemperatureC: 65,
  deadlineAtMs: DEADLINE_MS,
};

const roster = (
  entries: Record<string, DeferredObjectiveSettingsEntry>,
): DeferredObjectiveRoster => ({ objectivesByDeviceId: entries });

describe('readAllObjectives', () => {
  it('assembles the display roster from the user goal repository', () => {
    const store = createInMemoryUserObjectives();
    store.seed('ev-1', evEntry);
    store.seed('heater-1', tempEntry);
    expect(readAllObjectives(store)).toEqual(roster({ 'ev-1': evEntry, 'heater-1': tempEntry }));
  });

  it('throws when the repository roster is unavailable', () => {
    const store = createInMemoryUserObjectives();
    store.seed('ev-1', evEntry);
    store.setUnavailable(true);
    expect(() => readAllObjectives(store)).toThrow('Current Smart tasks are unavailable');
  });
});

describe('createTrustedDeferredObjectiveSettingsReader', () => {
  it('retains the last trusted roster when the repository becomes unreadable', () => {
    const store = createInMemoryUserObjectives();
    store.seed('ev-1', evEntry);
    const read = createTrustedDeferredObjectiveSettingsReader(() => store, () => 0);

    expect(read()).toEqual(roster({ 'ev-1': evEntry }));
    store.setUnavailable(true);
    expect(read()).toEqual(roster({ 'ev-1': evEntry }));
  });

  it('expires an unreadable roster after the abandon-grace window and recovers on a healthy read', () => {
    const store = createInMemoryUserObjectives();
    store.seed('ev-1', evEntry);
    let nowMs = 0;
    const read = createTrustedDeferredObjectiveSettingsReader(() => store, () => nowMs);

    expect(read()).toEqual(roster({ 'ev-1': evEntry }));
    store.setUnavailable(true);
    nowMs = HOUR_MS - 1;
    expect(read()).toEqual(roster({ 'ev-1': evEntry }));
    nowMs = HOUR_MS;
    expect(read()).toBeUndefined();

    const recovered = { ...evEntry, targetPercent: 90 };
    store.setUnavailable(false);
    store.seed('ev-1', recovered);
    expect(read()).toEqual(roster({ 'ev-1': recovered }));
  });

  it('stays unavailable before the first trusted roster and later recovers', () => {
    const store = createInMemoryUserObjectives();
    store.seed('ev-1', evEntry);
    store.setUnavailable(true);
    const read = createTrustedDeferredObjectiveSettingsReader(() => store, () => 0);

    expect(read()).toBeUndefined();
    store.setUnavailable(false);
    expect(read()).toEqual(roster({ 'ev-1': evEntry }));
  });
});
