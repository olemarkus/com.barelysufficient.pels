import {
  CREATE_SMART_TASK_WIDGET_COPY,
  formatSmartTaskGoalRangeHint,
} from '../../../../shared-domain/src/smartTaskCopy/createEditCopy.ts';
import { formatSmartTaskCarLimitGoalNote } from '../../../../shared-domain/src/smartTaskCopy/shortfallCauses.ts';
import type { SmartTaskEditSnapshot } from '../smartTaskEdit.ts';
import { parseSmartTaskGoal } from '../smartTaskDraft.ts';
import { MdDecimalField } from './materialWebJSX.tsx';

// The editor's goal, with its range and, above the car's own reported limit,
// where the task will stop.
export type SmartTaskEditGoalFieldProps = {
  snapshot: SmartTaskEditSnapshot;
  disabled: boolean;
  onInput: (value: string) => void;
};

export const SmartTaskEditGoalField = ({ snapshot: s, disabled, onInput }: SmartTaskEditGoalFieldProps) => {
  const carLimitNote = formatSmartTaskCarLimitGoalNote(s.context, parseSmartTaskGoal(s.draft.target));
  return (
    <label class="field">
      <span class="field__label pels-text-settings-label">{CREATE_SMART_TASK_WIDGET_COPY.goalLabel}</span>
      <MdDecimalField
        value={s.draft.target}
        min={String(s.context.min)}
        max={String(s.context.max)}
        step={String(s.context.step)}
        suffixText={s.context.unit}
        {...(disabled ? { disabled: true } : {})}
        onInput={(event: Event) => onInput((event.target as HTMLInputElement).value)}
      />
      <small class="field__hint">{formatSmartTaskGoalRangeHint(s.context.min, s.context.max, s.context.unit)}</small>
      {carLimitNote && <small class="field__hint" data-car-limit-note>{carLimitNote}</small>}
    </label>
  );
};
