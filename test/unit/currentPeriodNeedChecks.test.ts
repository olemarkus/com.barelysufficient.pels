import { describe, expect, it, vi } from 'vitest';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';

const objective = {
  enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 22,
  deadlineAtMs: 3600_000, goalIdentity: { version: 1, id: 'heat', revision: 1, startsAtMs: 0 },
} as const satisfies StoredObjectiveEntry;

describe('current period release latch', () => {
  it('keeps an unavailable answer until the exact commitment span changes', () => {
    const owner = new CurrentPeriodNeedChecks();
    const check = vi.fn<() => boolean | null>().mockReturnValueOnce(null).mockReturnValue(true);
    const obligation = { objective, revisionKey: 'rev:4,window:[0,300)' };
    expect(owner.isCoveredLater('heater', obligation, 1000, check)).toBe(false);
    expect(owner.isCoveredLater('heater', obligation, 2000, check)).toBe(false);
    expect(check).toHaveBeenCalledOnce();
    expect(owner.isCoveredLater('heater', { ...obligation, revisionKey: 'rev:4,window:[300,900)' }, 300_000, check)).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('separates identical replacements and revisions inside the same quarter', () => {
    const owner = new CurrentPeriodNeedChecks();
    const check = vi.fn<() => boolean | null>().mockReturnValueOnce(true).mockReturnValue(false);
    const revisionKey = 'revision';
    expect(owner.isCoveredLater('heater', { objective, revisionKey }, 1000, check)).toBe(true);
    const replacement = { ...objective, goalIdentity: { ...objective.goalIdentity, id: 'replacement' } };
    expect(owner.isCoveredLater('heater', { objective: replacement, revisionKey }, 2000, check)).toBe(false);
    const changed = { ...replacement, goalIdentity: { ...replacement.goalIdentity, revision: 2 } };
    expect(owner.isCoveredLater('heater', { objective: changed, revisionKey }, 3000, check)).toBe(false);
    expect(check).toHaveBeenCalledTimes(3);
  });
});
