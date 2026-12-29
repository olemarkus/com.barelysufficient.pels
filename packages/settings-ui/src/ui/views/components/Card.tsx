import type { ComponentProps } from 'preact';

type CardProps = Omit<ComponentProps<'section'>, 'class' | 'className'> & {
  class?: string;
};

export const Card = ({ class: className, children, ...props }: CardProps) => (
  <section {...props} class={className ? `pels-surface-card ${className}` : 'pels-surface-card'}>
    {children}
  </section>
);
