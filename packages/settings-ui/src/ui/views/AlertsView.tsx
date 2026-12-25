import { render } from 'preact';
import {
  ALERTS_EMPTY,
  ALERTS_LEDE,
  ALERTS_MAIN_ONLY_READINGS,
  ALERTS_NOTIFICATION_SETTINGS,
  ALERTS_READ_FAILED,
  ALERTS_TITLE,
  ALERTS_TRY_AGAIN,
  type AlertRowCopy,
} from '../alertsCopy.ts';
import { AppBar } from './AppBar.tsx';
import { CheckCircleIcon, ChevronRightIcon, WarningIcon } from './icons.tsx';
import { MdList, MdListItem, MdOutlinedButton, MdTextButton } from './materialWebJSX.tsx';

/** One row as the controller resolved it: its words, its time and where a tap leads, if anywhere. */
export type AlertsViewRow = {
  id: string;
  copy: AlertRowCopy;
  time: string;
  onOpen: (() => void) | null;
};

/**
 * The list as far as it has been read: nothing yet, a first read that failed,
 * or the rows. A failed read is never shown as an empty week.
 */
export type AlertsViewList =
  | { status: 'pending' }
  | { status: 'failed' }
  | { status: 'read'; rows: readonly AlertsViewRow[] };

export type AlertsViewProps = {
  list: AlertsViewList;
  /** The Homey has meter areas, while power reading alerts cover Main only. */
  mainOnlyReadings: boolean;
  onBack: () => void;
  /** Reads the list again after a failed read. */
  onRetry: () => void;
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
      {/* Above the headline, so the sentence keeps the row's width at 320 px. */}
      <span slot="overline" class="alerts-row__time">{time}</span>
      <span slot="headline" class="alerts-row__title">{copy.title}</span>
      <span slot="supporting-text" class="alerts-row__body">{copy.body}</span>
      {onOpen && <ChevronRightIcon slot="end" class="settings-nav-card__chevron alerts-row__chevron" />}
    </MdListItem>
  );
};

const AlertsList = ({ list, onRetry }: Pick<AlertsViewProps, 'list' | 'onRetry'>) => {
  switch (list.status) {
    case 'pending':
      return null;
    case 'failed':
      return (
        <div class="alerts-page__problem">
          <p class="field__hint field__hint--alert alerts-page__problem-text" role="status">{ALERTS_READ_FAILED}</p>
          <MdOutlinedButton class="alerts-page__retry" onClick={onRetry}>{ALERTS_TRY_AGAIN}</MdOutlinedButton>
        </div>
      );
    case 'read':
      return list.rows.length === 0
        ? <p class="pels-text-body alerts-page__empty">{ALERTS_EMPTY}</p>
        : (
          <MdList class="alerts-page__list" aria-label={ALERTS_TITLE}>
            {list.rows.map((row) => <AlertRow key={row.id} row={row} />)}
          </MdList>
        );
    default: {
      const exhaustive: never = list;
      return exhaustive;
    }
  }
};

const AlertsRoot = ({ list, mainOnlyReadings, onBack, onRetry, onOpenNotificationSettings }: AlertsViewProps) => (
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
      <AlertsList list={list} onRetry={onRetry} />
    </div>
  </>
);

export const renderAlertsView = (surface: HTMLElement, props: AlertsViewProps): void => {
  render(<AlertsRoot {...props} />, surface);
};
