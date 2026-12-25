import type { ResolvedDeferredObjectivePlanHistoryEntry } from '../../../contracts/src/deferredObjectivePlanHistory.ts';
import { resolvedPlanHistoryEntry } from '../../../../test/utils/planHistoryFixtures.ts';

export const planHistoryEntry = (): ResolvedDeferredObjectivePlanHistoryEntry => resolvedPlanHistoryEntry({
  id: 'history-1',
  originalPlan: null,
  finalPlan: null,
  deviceId: 'heater',
  deviceName: 'Heater',
  objectiveKind: 'temperature',
  progressDirection: 'increasing',
  targetValue: 65,
  deadlineAtMs: Date.UTC(2026, 4, 6, 6),
  startedAtMs: Date.UTC(2026, 4, 6),
  finalizedAtMs: Date.UTC(2026, 4, 6, 6),
  startProgressValue: 50,
  finalProgressValue: 65,
  outcome: 'met',
  metAtMs: Date.UTC(2026, 4, 6, 4, 42),
  usedDeadlineReserve: false,
  observedIntervals: [],
  discoveredFrom: 'observation',
});
