import type { ComponentChildren } from 'preact';

type GroupProps = {
  title: string;
  /** Heading level that fits the page outline; both levels look the same. */
  level: 2 | 3;
  children: ComponentChildren;
};

/** A titled group of cards or rows inside a page. */
export const Group = ({ title, level, children }: GroupProps) => {
  const Heading = level === 2 ? 'h2' : 'h3';
  return (
    <section class="pels-group" aria-label={title}>
      <Heading class="pels-text-title">{title}</Heading>
      {children}
    </section>
  );
};
