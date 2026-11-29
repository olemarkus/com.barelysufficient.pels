import { render } from 'preact';
import type { NorwayMonthlyCapacityRead, NorwayCapacityChoiceState } from '../../../../contracts/src/norwayMonthlyCapacity.ts';
import { MdElevation, MdTextButton } from './materialWebJSX.tsx';
import { MonthlyCapacityActions, kw } from './NorwayMonthlyCapacity.tsx';

type Props = {
  read: NorwayMonthlyCapacityRead;
  choice: NorwayCapacityChoiceState;
  busy: boolean;
  message: string;
  onApply: () => void;
  onCancel: () => void;
};
const MonthlyCapacityLimits = ({ read, choice, busy, message, onApply, onCancel }: Props) => {
  const recommendation = read.state === 'ready' ? read.hardCapRecommendation : { state: 'none' } as const;
  const active = choice.state === 'active';
  if (recommendation.state === 'none' && !active && !message) return null;
  return <section class="pels-surface-card usage-card monthly-capacity-settings" aria-labelledby="monthly-capacity-limits-title">
    <MdElevation aria-hidden="true" />
    <h3 class="plan-card__title" id="monthly-capacity-limits-title">Monthly {active ? 'peak demand target' : 'capacity recommendation'}</h3>
    {read.state === 'ready' && <>
      {recommendation.state !== 'none' && !active && <p class="monthly-capacity-copy">
        {(read.advice.state !== 'suggestion' || read.advice.actionable) && <>Recommended peak demand target: <strong>{kw(recommendation.limitKw)}</strong>. </>}
        PELS reserves {kw(recommendation.marginKw)} below the target for unmanaged usage late in the hour.
      </p>}
      {read.coverage === 'partial' && <p class="pels-card-supporting">{read.advice.state === 'suggestion' && !read.advice.actionable
        ? 'Some hours are missing. A higher monthly target cannot be applied from these estimates.'
        : 'Some hours are missing. Your billed tier could be higher.'}</p>}
    </>}
    <MonthlyCapacityActions read={read} choice={choice} busy={busy} message={message} onApply={onApply} onCancel={onCancel} />
    {active && <p class="pels-card-supporting">Editing your usual target or safety margin ends this temporary setting.</p>}
    <MdTextButton class="monthly-capacity-nav" type="button" data-settings-target="usage">View daily peaks in Usage</MdTextButton>
  </section>;
};
export const renderMonthlyCapacityLimits = (props: Props): void => {
  const mount = document.getElementById('monthly-capacity-limits-mount');
  if (!mount) return;
  render(props.read.state === 'hidden' ? null : <MonthlyCapacityLimits {...props} />, mount);
  mount.hidden = mount.firstElementChild === null;
};
