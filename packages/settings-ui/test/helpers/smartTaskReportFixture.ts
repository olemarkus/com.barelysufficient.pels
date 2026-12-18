import type { DeferredObjectiveRoster } from '../../../contracts/src/deferredObjectiveSettings.ts';
import type { SmartTaskReport } from '../../src/ui/state.ts';

export const smartTaskReportFixture = (
  roster: DeferredObjectiveRoster | null = { objectivesByDeviceId: {} },
  plansByDeviceId: SmartTaskReport['plansByDeviceId'] = {},
): SmartTaskReport => ({
  version: 2,
  plansByDeviceId,
  liveUpdate: { sessionId: 'fixture', sequence: 1, roster },
});
