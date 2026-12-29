import type { OverviewDecisionItem } from '../overviewDecision.ts';
import { InformationIcon } from './icons.tsx';
import { MdTextButton } from './materialWebJSX.tsx';
import { OverviewCardDialog } from './components/OverviewCardDialog.tsx';

const STATE_LABELS: Record<OverviewDecisionItem['state'], string> = {
  met: 'Met',
  waiting: 'Waiting',
  not_checked: 'Not checked yet',
  unverified: 'Couldn’t verify',
  not_met: 'Not met',
  not_recorded: 'Not recorded',
  at_risk: 'At risk',
  held_back: 'Held back',
};

type OverviewDecisionInfoProps = {
  title: string;
  subject?: string;
  items: readonly OverviewDecisionItem[];
};

export const OverviewDecisionInfo = ({ title, subject, items }: OverviewDecisionInfoProps) => (
  <OverviewCardDialog title={title} triggerLabel={subject ? `${title} (${subject})` : title} icon={<InformationIcon />}>
    {(close) => (
      <>
        <div slot="headline">{title}</div>
        <div slot="content">
          <ul class="overview-decision-info__checks">
            {items.map((item) => (
              <li key={item.label} data-state={item.state}>
                <strong>{STATE_LABELS[item.state]}</strong> · {item.label}
                {item.detail && <p class="pels-card-supporting">{item.detail}</p>}
              </li>
            ))}
          </ul>
        </div>
        <div slot="actions">
          <MdTextButton type="button" onClick={() => close()}>Close</MdTextButton>
        </div>
      </>
    )}
  </OverviewCardDialog>
);
