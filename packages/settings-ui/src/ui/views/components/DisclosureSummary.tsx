import type { ComponentChildren } from 'preact';
import { ExpandMoreIcon } from '../icons.tsx';

export const DisclosureSummary = ({ children }: { children: ComponentChildren }) => (
  <summary class="pels-disclosure-summary">
    {children}
    <ExpandMoreIcon class="disclosure-chevron" />
  </summary>
);
