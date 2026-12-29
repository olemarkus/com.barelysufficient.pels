import type { ComponentProps } from 'preact';
import { MdElevation } from '../materialWebJSX.tsx';

type CardProps = Omit<ComponentProps<'section'>, 'class' | 'className'> & {
  class?: string;
};

export const Card = ({ class: className, children, ...props }: CardProps) => (
  <section {...props} class={className ? `pels-surface-card ${className}` : 'pels-surface-card'}>
    <MdElevation aria-hidden="true" />
    {children}
  </section>
);
