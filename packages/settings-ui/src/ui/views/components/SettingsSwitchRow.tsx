import { useLayoutEffect, useRef } from 'preact/hooks';
import type { MdSwitchElement } from '../../dom.ts';
import { MdSwitch, readSwitchSelected } from '../materialWebJSX.tsx';

type SettingsSwitchRowProps = {
  id?: string;
  rowId?: string;
  class?: string;
  label: string;
  'aria-label'?: string;
  hint?: string;
  selected: boolean;
  disabled?: boolean;
  onChange: (selected: boolean) => void;
};

export const SettingsSwitchRow = ({
  id, rowId, class: className, label, 'aria-label': accessibleName = label, hint, selected, disabled = false, onChange,
}: SettingsSwitchRowProps) => {
  const control = useRef<MdSwitchElement>(null);
  // Material updates its own selection on interaction. Reapply the accepted
  // state even when the props are unchanged after a failed save.
  useLayoutEffect(() => {
    if (control.current) {
      control.current.selected = selected;
      control.current.disabled = disabled;
    }
  });

  return <label class={`md-switch-row${className ? ` ${className}` : ''}`} id={rowId}>
    <MdSwitch
      ref={control}
      id={id}
      aria-label={accessibleName}
      {...(selected ? { selected: true } : {})}
      {...(disabled ? { disabled: true } : {})}
      onChange={(event: Event) => onChange(readSwitchSelected(event))}
    />
    <span class="md-switch-row__content">
      <span class="md-switch-row__label pels-text-settings-label">{label}</span>
      {hint && <small class="field__hint">{hint}</small>}
    </span>
  </label>;
};
