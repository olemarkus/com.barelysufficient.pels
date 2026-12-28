import { defineCustomElement } from '@awc-ui/core/components/awc-switch';
import { h } from 'preact';

defineCustomElement();

type AwcSwitchProps = {
  id: string;
  'aria-label': string;
  selected: boolean;
  disabled: boolean;
  onSelectionChange: (selected: boolean) => void;
};

export const AwcSwitch = ({ onSelectionChange, ...props }: AwcSwitchProps) => h('awc-switch', {
  ...props,
  onmdInput: (event: CustomEvent<{ selected: boolean }>) => {
    // The caller owns the displayed state, including rollback after a failed save.
    event.preventDefault();
    onSelectionChange(event.detail.selected);
  },
});
