import { render } from 'preact';
import {
  ALERTS_EMPTY,
  ALERTS_LEDE,
  ALERTS_MAIN_ONLY_READINGS,
  ALERTS_NOTIFICATION_SETTINGS,
  ALERTS_TITLE,
  type AlertRowCopy,
} from '../alertsCopy.ts';
import { AppBar } from './AppBar.tsx';
import { CheckCircleIcon, WarningIcon } from './icons.tsx';
import { MdList, MdListItem, MdTextButton } from './materialWebJSX.tsx';

/** One row as the controller resolved it: its words, its time and where a tap leads, if anywhere. */
export type AlertsViewRow = {
  id: string;
  copy: AlertRowCopy;
  time: string;
  onOpen: (() => void) | null;
};

export type AlertsViewProps = {
  rows: readonly AlertsViewRow[];
  /** The Homey has meter areas, while power reading alerts cover Main only. */
  mainOnlyReadings: boolean;
  onBack: () => void;
  /** Present only where the Notifications page exists (the web app). */
  onOpenNotificationSettings: (() => void) | null;
};

const AlertRow = ({ row }: { row: AlertsViewRow }) => {
  const { copy, time, onOpen } = row;
  const Icon = copy.tone === 'positive' ? CheckCircleIcon : WarningIcon;
  return (
    <MdListItem
      type={onOpen ? 'button' : 'text'}
      class={`alerts-row alerts-row--${copy.tone}`}
      data-alert-id={row.id}
      {...(onOpen ? { onClick: onOpen } : {})}
    >
      <Icon slot="start" class="alerts-row__icon" />
      <span slot="headline" class="alerts-row__title">{copy.title}</span>
      <span slot="supporting-text" class="alerts-row__body">{copy.body}</span>
      <span slot="trailing-supporting-text" class="alerts-row__time">{time}</span>
    </MdListItem>
  );
};

const AlertsRoot = ({ rows, mainOnlyReadings, onBack, onOpenNotificationSettings }: AlertsViewProps) => (
  <>
    <AppBar back={{ onClick: onBack, label: 'Back' }} title={ALERTS_TITLE} />
    <div class="alerts-page">
      {onOpenNotificationSettings && (
        <MdTextButton type="button" class="settings-cross-link alerts-page__settings-link"
          onClick={onOpenNotificationSettings}>
          {ALERTS_NOTIFICATION_SETTINGS}
        </MdTextButton>
      )}
      <p class="pels-text-supporting muted alerts-page__lede">
        {ALERTS_LEDE}
        {mainOnlyReadings && ` ${ALERTS_MAIN_ONLY_READINGS}`}
      </p>
      {rows.length === 0
        ? <p class="pels-text-body alerts-page__empty">{ALERTS_EMPTY}</p>
        : (
          <MdList class="alerts-page__list" aria-label={ALERTS_TITLE}>
            {rows.map((row) => <AlertRow key={row.id} row={row} />)}
          </MdList>
        )}
    </div>
  </>
);

export const renderAlertsView = (surface: HTMLElement, props: AlertsViewProps): void => {
  render(<AlertsRoot {...props} />, surface);
};
