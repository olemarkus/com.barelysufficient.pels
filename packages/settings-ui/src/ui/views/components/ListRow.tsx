import type { ComponentProps } from 'preact';
import { MdListItem } from '../materialWebJSX.tsx';

type ListRowProps = Omit<ComponentProps<typeof MdListItem>, 'type' | 'class' | 'className'>;

/** A tappable row in a `settings-nav-list` card, with a chevron at its end. */
export const ListRow = ({ children, ...props }: ListRowProps) => (
  <MdListItem {...props} type="button" class="pels-list-row">
    {children}
    <svg slot="end" class="settings-nav-card__chevron" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="m8.59 16.59 4.58-4.59-4.58-4.59L10 6l6 6-6 6-1.41-1.41z" fill="currentColor" />
    </svg>
  </MdListItem>
);
