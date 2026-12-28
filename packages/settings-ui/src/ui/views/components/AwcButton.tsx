import { defineCustomElement } from '@awc-ui/core/components/awc-button';
import { h, type ComponentChildren } from 'preact';

defineCustomElement();

type AwcButtonProps = {
  id?: string;
  variant: 'outlined' | 'text';
  'data-settings-target': string;
  children: ComponentChildren;
};

export const AwcButton = ({ variant, ...props }: AwcButtonProps) => h('awc-button', {
  ...props,
  type: 'button',
  variant,
  'data-variant': variant,
});
