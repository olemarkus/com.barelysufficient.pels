import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { InformationIcon } from '../icons.tsx';
import { MdIconButton } from '../materialWebJSX.tsx';
import { DisclosureSummary } from './DisclosureSummary.tsx';

/**
 * A hero led by one answer: what is happening, and under it why or what to do.
 * `alarming` is for a state the owner has to act on; everything else is calm.
 * `help` explains the card and is the same any day, so live values never go there.
 */
export const StatusHero = ({ heading, support, alarming, help, children }: {
  heading: string;
  support: string | null;
  alarming: boolean;
  help: string;
  children: ComponentChildren;
}) => (
  <div class="plan-hero pels-hero pels-status-hero" data-alarming={alarming ? '' : undefined}>
    <div class="pels-status-hero__header">
      <div class="pels-status-hero__answer" aria-live="polite">
        <h2 class="pels-text-card-title">{heading}</h2>
        {support !== null && <p class="pels-text-supporting">{support}</p>}
      </div>
      <MdIconButton class="pels-status-hero__info" type="button" aria-label="About this card" data-tooltip={help}>
        <InformationIcon class="pels-status-hero__info-icon" width="20" height="20" />
      </MdIconButton>
    </div>
    {children}
  </div>
);

/**
 * The live values behind a hero's answer, closed unless `opensByItself` says
 * otherwise when it mounts. Later changes are ignored: readings change every few
 * seconds and the page must not move under the reader, so from then on only a
 * tap opens or closes it. A new `key` starts it over. `empty` hides it without
 * forgetting what the reader chose.
 */
export const StatusHeroDetails = ({ opensByItself, empty, children }: {
  opensByItself: boolean;
  empty: boolean;
  children: ComponentChildren;
}) => {
  const [initiallyOpen] = useState(opensByItself);
  return (
    <details class="pels-status-hero__details" open={initiallyOpen} hidden={empty}>
      <DisclosureSummary>Details</DisclosureSummary>
      {children}
    </details>
  );
};
