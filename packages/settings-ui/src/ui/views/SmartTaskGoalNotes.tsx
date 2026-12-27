import type { SmartTaskCandidateDevice } from '../../../../contracts/src/smartTaskEdit.ts';
import { type EverydayTarget, taskAddsDemand } from '../../../../shared-domain/src/everydayTarget.ts';
import { formatSmartTaskCarLimitGoalNote } from '../../../../shared-domain/src/smartTaskCopy/shortfallCauses.ts';
import { formatSmartTaskGoalValue } from '../../../../shared-domain/src/smartTaskCopy/valueFormat.ts';
import { parseSmartTaskGoal } from '../smartTaskDraft.ts';
import type { SmartTaskEditContext } from '../smartTaskEdit.ts';

type Goal = SmartTaskCandidateDevice | SmartTaskEditContext;

const everydayTargetNote = (goal: Goal, value: number | null, everyday: EverydayTarget | undefined): string | null => {
  if (!everyday || everyday.kind !== goal.kind || value === null) return null;
  const min = 'goalMin' in goal ? goal.goalMin : goal.min;
  const max = 'goalMax' in goal ? goal.goalMax : goal.max;
  if (value < min || value > max || taskAddsDemand(everyday, value)) return null;

  const target = everyday.kind === 'ev_soc' ? everyday.targetPercent : everyday.targetC;
  const label = everyday.kind === 'ev_soc'
    ? `your everyday charge target of ${formatSmartTaskGoalValue(target, '%')}`
    : `the current mode target of ${formatSmartTaskGoalValue(target, '°C')}`;
  if (value === target) return `This goal matches ${label}.`;
  return `This goal is ${value < target ? 'below' : 'above'} ${label}.`;
};

export const SmartTaskGoalNotes = ({ goal, raw, everyday }: {
  goal: Goal;
  raw: string;
  everyday: EverydayTarget | undefined;
}) => {
  const value = parseSmartTaskGoal(raw);
  const carLimit = formatSmartTaskCarLimitGoalNote(goal, value);
  const warning = everydayTargetNote(goal, value, everyday);
  return (
    <>
      {carLimit && <small class="field__hint" data-car-limit-note>{carLimit}</small>}
      {warning && <small class="pels-notice-warning" role="status" data-everyday-target-note>{warning}</small>}
    </>
  );
};
