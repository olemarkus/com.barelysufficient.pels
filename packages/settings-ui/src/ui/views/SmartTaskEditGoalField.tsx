import type { EverydayTarget } from '../../../../shared-domain/src/everydayTarget.ts';
import {
  CREATE_SMART_TASK_WIDGET_COPY,
  formatSmartTaskGoalRangeHint,
} from '../../../../shared-domain/src/smartTaskCopy/createEditCopy.ts';
import { SmartTaskGoalNotes } from './SmartTaskGoalNotes.tsx';
import type { SmartTaskEditSnapshot } from '../smartTaskEdit.ts';
import { MdDecimalField } from './materialWebJSX.tsx';

// The editor's goal, with its range and, above the car's own reported limit,
// where the task will stop.
export type SmartTaskEditGoalFieldProps = {
  snapshot: SmartTaskEditSnapshot;
  everydayTarget: EverydayTarget | undefined;
  disabled: boolean;
  onInput: (value: string) => void;
};

export const SmartTaskEditGoalField = ({ snapshot: s, everydayTarget, disabled, onInput }: SmartTaskEditGoalFieldProps) => {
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
      <SmartTaskGoalNotes goal={s.context} raw={s.draft.target} everyday={everydayTarget} />
    </label>
  );
};
