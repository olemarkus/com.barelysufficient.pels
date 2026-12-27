import { describe, expect, it } from 'vitest';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import { inactiveTaskEvaluation, type TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import type { DeferredObjectiveHorizonPlan } from '../../lib/objectives/deferredObjectives/types';
import { buildSmartTaskCycleRecord } from '../../lib/objectives/deferredObjectives/smartTaskCycleRecord';
import { partialDouble } from '../helpers/partialDouble';

const diagnostic = (evaluation: TaskEvaluation = inactiveTaskEvaluation('heater', 60_000, 65)) =>
  partialDouble<DeferredObjectiveDiagnostic>({
    reasonCode: 'objective_progress_stale', trajectory: { kind: 'resolved', status: 'at_risk' }, currentValue: 40,
    energyNeededKWh: 20, planningSpeedKw: 7, kwhPerUnitSource: 'learned', kwhPerUnitAcceptedSamples: 4,
    evaluation,
  });

describe('smart task cycle record', () => {
  it('names the saved permissions the producer applied this cycle', () => {
    const record = buildSmartTaskCycleRecord(
      diagnostic({
        ...inactiveTaskEvaluation('heater', 60_000, 65),
        planning: { kind: 'allocated', plan: partialDouble<DeferredObjectiveHorizonPlan>({ currentHourClaim: 'claimed' }) },
        permissions: { budgetExempt: true, limitLowerPriority: false, pauseLowerPriority: true },
      }),
      { kind: 'idle', budgetExempt: true, holdCause: 'cheaper_hours' }, 1_000,
    );
    expect(record.permissionsInForce).toEqual(['exemptFromBudget', 'pauseLowerPriorityDevices']);
  });

  it('reports no rescue grants while ordinary settings govern the device', () => {
    const record = buildSmartTaskCycleRecord(diagnostic({
      ...inactiveTaskEvaluation('charger', 60_000, 80),
      permissions: { budgetExempt: true, limitLowerPriority: true, pauseLowerPriority: true },
    }), { kind: 'ordinary', budgetExempt: false }, 1_000);
    expect(record).not.toHaveProperty('permissionsInForce');
  });

  it('leaves the field out when none applied, as for a satisfied task', () => {
    const record = buildSmartTaskCycleRecord(diagnostic(), { kind: 'inactive', budgetExempt: false }, 1_000);
    expect(record).not.toHaveProperty('permissionsInForce');
  });
});
