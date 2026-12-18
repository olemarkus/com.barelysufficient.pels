import { expect, it } from 'vitest';
import {
  ELIGIBILITY_ABANDON_GRACE_MS, TaskAllocationRoster,
} from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import { partialDouble } from '../helpers/partialDouble';

it('retains the last accepted presence through grace and keeps earlier reads isolated', () => {
  const startedAtMs = Date.UTC(2026, 0, 1);
  const roster = new TaskAllocationRoster(() => new Date(startedAtMs));
  const heater = partialDouble<ObjectiveDeviceInput>({ id: 'heater' });
  const included = () => false;
  expect(roster.read(startedAtMs).shouldReserveMissingDevice('heater', true)).toBe(true);
  expect(roster.read(startedAtMs).shouldReserveMissingDevice('heater', false)).toBe(false);

  const observedAtMs = startedAtMs + 30_000;
  roster.observe([heater], observedAtMs, included);
  roster.observe([], observedAtMs + 30_000, included);
  const graceEndsAtMs = observedAtMs + ELIGIBILITY_ABANDON_GRACE_MS;
  const before = roster.read(graceEndsAtMs - 1);
  expect(before.shouldReserveMissingDevice('heater', false)).toBe(true);
  roster.observe([], graceEndsAtMs, included);
  expect(roster.read(graceEndsAtMs).shouldReserveMissingDevice('heater', true)).toBe(false);

  roster.retainObjectiveDeviceIds(new Set());
  expect(before.shouldReserveMissingDevice('heater', false)).toBe(true);
  expect(roster.read(observedAtMs + 30_000).shouldReserveMissingDevice('heater', false)).toBe(false);
});
