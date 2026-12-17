import { describe, expect, it } from 'vitest';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import {
  readGoalIdentity, resolveGoalIdentity, type GoalIdentity,
} from '../../lib/objectives/deferredObjectives/goalIdentity';

const START = Date.UTC(2026, 11, 17, 3);
const EDIT = Date.UTC(2026, 11, 17, 4);
const DEADLINE = Date.UTC(2026, 11, 17, 8);
const entry = {
  kind: 'energy', enabled: true, enforcement: 'soft', targetEnergyKWh: 5, deadlineAtMs: DEADLINE,
} satisfies DeferredObjectiveSettingsEntry;
const identity: GoalIdentity = { version: 1, id: 'existing', revision: 1, startsAtMs: START };

describe('goal identity', () => {
  it('creates a new identity for a fresh goal with otherwise identical settings', () => {
    expect(resolveGoalIdentity(undefined, entry, EDIT, 'new')).toEqual({
      version: 1, id: 'new', revision: 1, startsAtMs: EDIT,
    });
  });

  it('preserves the start and ID while revising a goal, including its permissions', () => {
    const changed = { ...entry, targetEnergyKWh: 7 };
    const previous = { ...entry, goalIdentity: identity };
    const targetRevision = resolveGoalIdentity(previous, changed, EDIT, 'unused');
    expect(targetRevision).toEqual({ ...identity, revision: 2, runRevision: 2 });
    expect(resolveGoalIdentity({ ...changed, goalIdentity: targetRevision }, {
      ...changed, rescue: { exemptFromBudget: 'always' },
    }, EDIT, 'unused')).toEqual({ ...identity, revision: 3, runRevision: 2 });
  });

  it('preserves the revision when the effective goal is unchanged', () => {
    expect(resolveGoalIdentity({ ...entry, goalIdentity: identity }, { ...entry }, EDIT, 'unused')).toBe(identity);
  });

  it('keeps the previous identity on an ended slot when settings change only its grants', () => {
    const ended = { ...entry, enabled: false };
    expect(resolveGoalIdentity({ ...ended, goalIdentity: identity }, {
      ...ended, rescue: { exemptFromBudget: 'always' },
    }, DEADLINE + 1, 'unused')).toEqual({ ...identity, revision: 2 });
  });

  it('preserves a paused goal when it is resumed in its original window', () => {
    expect(resolveGoalIdentity({ ...entry, enabled: false, goalIdentity: identity }, entry, EDIT, 'unused'))
      .toEqual({ ...identity, revision: 2 });
  });

  it('opens a new obligation when the deadline or producer changes', () => {
    const previous = { ...entry, goalIdentity: identity };
    const next = { version: 1, id: 'new', revision: 1, startsAtMs: EDIT };
    expect(resolveGoalIdentity(previous, { ...entry, deadlineAtMs: DEADLINE + 1 }, EDIT, 'new'))
      .toEqual(next);
    expect(resolveGoalIdentity(previous, { ...entry, scheduleSource: { id: 'schedule', name: 'Morning' } }, EDIT, 'new'))
      .toEqual(next);
  });

  it('leaves the start of an existing legacy obligation unresolved', () => {
    expect(resolveGoalIdentity(entry, { ...entry, targetEnergyKWh: 7 }, EDIT, 'unused'))
      .toBeUndefined();
  });

  it('requires a valid time and a nonempty future window to stamp a fresh goal', () => {
    expect(resolveGoalIdentity(undefined, entry, DEADLINE, 'unused')).toBeUndefined();
    expect(resolveGoalIdentity(undefined, entry, Number.NaN, 'unused')).toBeUndefined();
  });
});

describe('stored goal identity', () => {
  it('loads the stamp unchanged across reads', () => {
    expect(readGoalIdentity({ ...identity }, DEADLINE)).toEqual(identity);
  });

  it.each([
    { ...identity, id: ' ' },
    { ...identity, revision: 0 },
    { ...identity, revision: 1.5 },
    { ...identity, startsAtMs: DEADLINE },
    { ...identity, startsAtMs: Number.POSITIVE_INFINITY },
  ])('refuses an invalid stamp', (raw) => {
    expect(readGoalIdentity(raw, DEADLINE)).toBeUndefined();
  });

  it('leaves an absent legacy stamp unresolved', () => {
    expect(readGoalIdentity(undefined, DEADLINE)).toBeUndefined();
  });
});
