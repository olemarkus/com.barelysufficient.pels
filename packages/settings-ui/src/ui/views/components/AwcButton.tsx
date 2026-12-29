import { defineCustomElement as defineButton } from '@awc-ui/core/components/awc-button';
import { defineCustomElement as defineIconButton } from '@awc-ui/core/components/awc-icon-button';
import { h, type ComponentChildren, type Ref } from 'preact';

defineButton();
defineIconButton();

type AwcButtonProps = {
  id?: string;
  disabled?: boolean;
  variant: 'outlined' | 'text';
  'data-settings-target'?: string;
  onClick?: () => void;
  children: ComponentChildren;
};

export const AwcButton = ({ variant, ...props }: AwcButtonProps) => h('awc-button', {
  ...props,
  type: 'button',
  variant,
  'data-variant': variant,
});

type AwcIconButtonProps = {
  buttonRef?: Ref<HTMLElement>;
  class?: string;
  'aria-label': string;
  'aria-haspopup'?: 'dialog';
  'aria-expanded'?: boolean;
  onClick: () => void;
  children: ComponentChildren;
};

export const AwcIconButton = ({ buttonRef, ...props }: AwcIconButtonProps) => h('awc-icon-button', {
  ...props,
  ref: buttonRef,
  type: 'button',
});
