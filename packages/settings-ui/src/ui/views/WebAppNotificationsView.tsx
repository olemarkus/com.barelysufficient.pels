import { render } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { WebPushAlertType } from '../../../../shared-domain/src/settings/webPushSubscriptions.ts';
import type { MdSwitchElement } from '../dom.ts';
import { MdOutlinedButton, MdSwitch, readSwitchSelected } from './materialWebJSX.tsx';

// The web app's Notifications page under Settings: which alerts this Homey
// sends to this device. Rendered into `#webapp-notifications-mount` by the web
// app's own controller (`src/remote/webAppNotifications.ts`); the settings
// page inside Homey never shows it.

const ALERT_SWITCHES: ReadonlyArray<{ alert: WebPushAlertType; label: string; hint: string }> = [
  {
    alert: 'capacity_shortfall',
    label: 'Peak demand target alerts',
    hint: 'PELS notifies this device when your home is on pace to exceed the peak demand target and PELS has '
      + 'nothing left it can turn down.',
  },
  {
    alert: 'meter_silence',
    label: 'Power reading alerts',
    hint: 'PELS notifies this device when it has had no new power reading for 12 minutes, and again when '
      + 'readings return.',
  },
];

const HOME_SCREEN_HINT = 'To get notifications on this iPhone or iPad, tap the Share button, choose Add to '
  + 'Home Screen, and open PELS from the Home Screen. PELS on the Home Screen keeps its own list of Homeys, '
  + 'so add them there.';

export type WebAppNotificationsViewProps =
  | { kind: 'add-to-home-screen' }
  | {
    kind: 'switches';
    homeyName: string;
    /**
     * The alerts this Homey sends here, or, while a change is under way, the
     * ones the owner just chose; null until its entry has been read.
     */
    chosen: readonly WebPushAlertType[] | null;
    /** A change is under way: the switches wait. */
    busy: boolean;
    problem: string | null;
    onChange: (alert: WebPushAlertType, selected: boolean) => void;
    /** Reads this Homey's entry again, after a read that failed. */
    onRetry: () => void;
  };

type SwitchRowProps = {
  alert: WebPushAlertType;
  label: string;
  hint: string;
  selected: boolean;
  disabled: boolean;
  onChange: (alert: WebPushAlertType, selected: boolean) => void;
};

// The switch's state is set as properties on every render, so a change this
// Homey refused shows the switch back where it was.
const AlertSwitchRow = ({ alert, label, hint, selected, disabled, onChange }: SwitchRowProps) => {
  const ref = useRef<MdSwitchElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    ref.current.selected = selected;
    ref.current.disabled = disabled;
  });
  return (
    <label class="md-switch-row">
      <MdSwitch
        ref={ref}
        id={`webapp-notifications-${alert}`}
        aria-label={label}
        onChange={(event: Event) => onChange(alert, readSwitchSelected(event))}
      />
      <span class="md-switch-row__content">
        <span class="md-switch-row__label pels-text-settings-label">{label}</span>
        <small class="field__hint">{hint}</small>
      </span>
    </label>
  );
};

type SwitchesProps = Extract<WebAppNotificationsViewProps, { kind: 'switches' }>;

const Problem = ({ text }: { text: string }) => (
  <p class="field__hint field__hint--alert" id="webapp-notifications-problem" role="status">{text}</p>
);

// Until this Homey's entry has been read there is nothing truthful to show on
// a switch, so none is drawn: a line says it is being read, or that the read
// failed and can be tried again.
const UnreadChoices = ({ props }: { props: SwitchesProps }) => (
  props.problem === null
    ? <p class="field__hint" id="webapp-notifications-reading" role="status">Reading the choices for this Homey.</p>
    : (
      <>
        <Problem text={props.problem} />
        <MdOutlinedButton id="webapp-notifications-retry" onClick={props.onRetry}>Try again</MdOutlinedButton>
      </>
    )
);

const AlertSwitches = ({ props }: { props: SwitchesProps }) => {
  const { chosen } = props;
  return (
    <div class="settings-form-card">
      <p class="field__hint">Choose which alerts PELS on {props.homeyName} sends to this device.</p>
      {chosen === null && <UnreadChoices props={props} />}
      {chosen !== null && props.problem !== null && <Problem text={props.problem} />}
      {chosen !== null && ALERT_SWITCHES.map(({ alert, label, hint }) => (
        <AlertSwitchRow
          key={alert}
          alert={alert}
          label={label}
          hint={hint}
          selected={chosen.includes(alert)}
          disabled={props.busy}
          onChange={props.onChange}
        />
      ))}
    </div>
  );
};

const WebAppNotificationsView = (props: WebAppNotificationsViewProps) => (
  props.kind === 'add-to-home-screen'
    ? <div class="settings-form-card"><p class="field__hint" id="webapp-notifications-home-screen">{HOME_SCREEN_HINT}</p></div>
    : <AlertSwitches props={props} />
);

export const renderWebAppNotifications = (mount: HTMLElement, props: WebAppNotificationsViewProps): void => {
  render(<WebAppNotificationsView {...props} />, mount);
};
