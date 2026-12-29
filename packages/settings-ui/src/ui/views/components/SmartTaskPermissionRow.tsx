import { SettingsSwitchRow } from './SettingsSwitchRow.tsx';

type SmartTaskPermissionRowProps = {
  label: string;
  hint: string;
  selected: boolean;
  disabled: boolean;
  onToggle: (selected: boolean) => void;
};

export const SmartTaskPermissionRow = ({ disabled, onToggle, ...props }: SmartTaskPermissionRowProps) => (
  <SettingsSwitchRow
    {...props}
    class={disabled ? 'md-switch-row--disabled' : undefined}
    disabled={disabled}
    onChange={onToggle}
  />
);
