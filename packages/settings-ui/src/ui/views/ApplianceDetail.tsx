import { useState } from 'preact/hooks';
import type {
  SettingsUiAppliance, SettingsUiApplianceNeed, SettingsUiApplianceRunTarget, SettingsUiApplianceStatus,
} from '../../../../contracts/src/settingsUi/appliances.ts';
import {
  isApplianceTimeOfDay, type ApplianceSettings,
} from '../../../../shared-domain/src/settings/applianceSettings.ts';
import { isLastResortMaximumW } from '../../../../shared-domain/src/settings/lastResortDevices.ts';
import type { HomeyApiKeyAccessProps } from '../homeyApiKeyAccess.ts';
import { HOMEY_API_KEY_HINT, HomeyApiKeyBlock } from './HomeyApiKeyBlock.tsx';
import type { HomeyApiKeyCopy } from './HomeyApiKeySetup.tsx';
import { MdFilledTextField, MdSwitch, readSwitchSelected } from './materialWebJSX.tsx';

export const APPLIANCE_NEED_TEXT: Record<Exclude<SettingsUiApplianceNeed, 'none'>, string> = {
  homey_api_key: 'Add a Homey API key with Flow permission to let PELS start this appliance.',
  flow_permission: 'The key needs Flow permission. Replace it with a key that has this permission.',
  app_action: 'The action PELS needs is missing. Update the appliance’s app in Homey.',
  remote_start: 'Select a program and turn on remote start on the machine.',
  machine_not_ready: 'Select a program on the machine and leave it ready to start.',
  rearm_remote_start: 'Turn remote start off and on again on the machine to plan the next run.',
  unavailable: 'Waiting for an update from this appliance.',
};

/**
 * The line under an appliance's status. What the owner must set up shows
 * only while PELS may start the appliance; with the switch off it asks for
 * nothing. A missing reading is a state, not a request, and always shows.
 */
export function applianceNeedLine({ need }: SettingsUiAppliance, enabled: boolean): string | null {
  if (need === 'none') return null;
  if (need === 'unavailable') return APPLIANCE_NEED_TEXT.unavailable;
  return enabled ? APPLIANCE_NEED_TEXT[need] : null;
}

const KEY_COPY: HomeyApiKeyCopy = {
  states: {
    not_configured: 'A Homey API key is needed for PELS to start this appliance.',
    not_checked: 'Check the saved key to let PELS start this appliance.',
    ready: 'API key verified.',
    permission_denied: 'The key needs Flow permission. Replace it with a key that has this permission.',
    unavailable: 'Homey access is unavailable. Check the key and try again.',
  },
  hint: HOMEY_API_KEY_HINT,
};

/**
 * An appliance's status: a headline, and a detail the row joins to it on one
 * line (`·` between two facts, a space after a sentence) and the hero sets
 * as its subline.
 */
export type ApplianceStatusParts = { headline: string; detail?: string; join?: ' · ' | ' ' };

type Unstarted = NonNullable<Extract<SettingsUiApplianceStatus, { kind: 'idle' }>['unstarted']>;
type ApplianceTimeFormatter = (atMs: number, withDate?: boolean) => string;

const unstartedParts = (reason: Unstarted['reason'], at: string): ApplianceStatusParts => {
  if (reason === 'simulated_start') {
    return { headline: `Start simulated at ${at}.`, detail: 'No command sent to the appliance.', join: ' ' };
  }
  if (reason === 'start_refused') {
    return { headline: `Did not start at ${at}.`, detail: 'Its app refused the start.', join: ' ' };
  }
  return { headline: reason === 'cancelled' ? `Planned run cancelled at ${at}` : `Did not start by ${at}` };
};

const runParts = (
  headline: string, target: SettingsUiApplianceRunTarget | undefined, formatTime: ApplianceTimeFormatter,
): ApplianceStatusParts => {
  if (target === undefined) return { headline };
  const time = formatTime(target.atMs, true);
  return {
    headline,
    detail: target.mayFinishLate ? `May finish after the ${time} target` : `Target ${time}`,
    join: ' · ',
  };
};

export function applianceStatusParts(
  status: SettingsUiApplianceStatus, formatTime: ApplianceTimeFormatter,
): ApplianceStatusParts {
  switch (status.kind) {
    case 'idle':
      return status.unstarted ? unstartedParts(status.unstarted.reason, formatTime(status.unstarted.atMs))
        : { headline: 'No run planned' };
    case 'armed': {
      const readyBy = `Ready by ${formatTime(status.readyByMs, true)}`;
      if (status.start.kind === 'planned') {
        return { headline: `Starts ${formatTime(status.start.atMs, true)}`, detail: readyBy, join: ' · ' };
      }
      if (status.start.kind === 'waiting_for_room') {
        return { headline: 'Starts when there is room under your limit', detail: readyBy, join: ' · ' };
      }
      return {
        headline: readyBy,
        detail: status.start.kind === 'waiting_for_prices'
          ? 'Waiting for electricity prices'
          : 'Start time not chosen yet',
        join: ' · ',
      };
    }
    case 'starting': return runParts('Starting', status.target, formatTime);
    case 'running': {
      const headline = status.startedAtMs === undefined ? 'Running' : `Started ${formatTime(status.startedAtMs)}`;
      return runParts(headline, status.target, formatTime);
    }
    case 'paused':
      return status.by === 'pels'
        ? { headline: 'Paused by PELS', detail: 'Resumes when there is room', join: ' · ' }
        : { headline: 'Paused', detail: 'Resume it on the machine', join: ' · ' };
    case 'done': return { headline: `Done at ${formatTime(status.endedAtMs)}` };
    case 'unavailable':
      return { headline: 'PELS starts no program.', detail: 'It cannot read its record of this appliance.', join: ' ' };
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

/** The one-line status of an appliance's run, as its Devices list row shows it. */
export function applianceStatusText(status: SettingsUiApplianceStatus, formatTime: ApplianceTimeFormatter): string {
  const { headline, detail, join } = applianceStatusParts(status, formatTime);
  if (detail === undefined) return headline;
  // A no-break space keeps the dot on the first fact's line when the row wraps.
  return `${headline}${join === ' · ' ? '\u00a0· ' : ' '}${detail}`;
}

/** The appliance needs the shared Homey API key, or a key with Flow permission. */
export const needsHomeyApiKey = ({ need }: SettingsUiAppliance): boolean => (
  need === 'homey_api_key' || need === 'flow_permission'
);

const fieldValue = (event: Event): string => (event.currentTarget as HTMLInputElement).value;

export const APPLIANCE_MAXIMUM_POWER_TEXT = {
  helper: 'Enter the highest power this appliance draws. At the cheapest time, PELS waits for room for that amount under your limit before it starts the program. If there’s still no room at the latest start, PELS starts the program anyway.',
  empty: 'Enter the highest power this appliance draws, in watts, to have PELS wait for room under your limit. Without it, PELS starts the program at the cheapest time.',
  invalid: 'Enter the maximum power in whole watts.',
} as const;

const WHOLE_WATTS = /^\d+$/u;

/** The watts a Maximum power field's text holds: digits only, a positive whole number. */
const readMaximumW = (text: string): number | null => {
  const trimmed = text.trim();
  if (!WHOLE_WATTS.test(trimmed)) return null;
  const watts = Number(trimmed);
  return isLastResortMaximumW(watts) ? watts : null;
};

/**
 * The Maximum power field. It is a text field with a numeric keypad: a number
 * field reads text it cannot parse, such as `1,5`, as empty, which would clear
 * the saved value. A whole number of watts saves on change and only an
 * emptied field clears it; anything else stays a draft in the error state
 * and saves nothing. The helper under the field keeps its text; the field's
 * error text, under the field, is what is announced.
 */
type MaximumPowerFieldProps = {
  name: string;
  maximumW: number | undefined;
  onChange(patch: Partial<ApplianceSettings>): void;
};

function MaximumPowerField({ name, maximumW, onChange }: MaximumPowerFieldProps) {
  const saved = maximumW === undefined ? '' : String(maximumW);
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? saved;
  const invalid = shown !== '' && readMaximumW(shown) === null;
  const hint = shown === '' ? APPLIANCE_MAXIMUM_POWER_TEXT.empty : APPLIANCE_MAXIMUM_POWER_TEXT.helper;
  return (
    <div class="md-field-row">
      <MdFilledTextField type="text" inputmode="numeric" label="Maximum power" suffix-text="W"
        value={shown} aria-label={`${name} maximum power`} data-appliance-field="maximumW"
        {...(invalid
          ? { error: true, 'error-text': APPLIANCE_MAXIMUM_POWER_TEXT.invalid }
          : { 'aria-describedby': 'appliance-maximum-help' })}
        onInput={(event: Event) => setDraft(fieldValue(event))}
        onChange={(event: Event) => {
          const value = fieldValue(event);
          const watts = value === '' ? undefined : readMaximumW(value);
          if (watts === null) {
            setDraft(value);
            return;
          }
          // Saved: the field shows the saved value again, also when the write is put back.
          setDraft(null);
          onChange({ maximumW: watts });
        }} />
      <small class="field__hint" id="appliance-maximum-help" data-appliance-maximum-help>{hint}</small>
    </div>
  );
}

export type ApplianceDetailProps = {
  appliance: SettingsUiAppliance;
  settings: ApplianceSettings;
  /** Main runs price-only control: no room is checked, so Maximum power is not offered. */
  priceOnly: boolean;
  keyAccess: HomeyApiKeyAccessProps;
  /** Formats a time in the home's time zone, with the calendar date for scheduled times. */
  formatTime: ApplianceTimeFormatter;
  onChange(patch: Partial<ApplianceSettings>): void;
};

/**
 * An appliance's device page, in the device page's grammar: the status in the
 * hero with what the machine needs as its subline, the Homey API key block
 * under it when the key is what is missing, then one card of settings.
 */
export function ApplianceDetail({
  appliance, settings, priceOnly, keyAccess, formatTime, onChange,
}: ApplianceDetailProps) {
  const { name, status, canPause } = appliance;
  const keyNeeded = settings.enabled && needsHomeyApiKey(appliance);
  // The key block states what is missing, so the hero does not repeat it.
  const needLine = keyNeeded ? null : applianceNeedLine(appliance, settings.enabled);
  const { headline, detail } = applianceStatusParts(status, formatTime);
  return (
    <div class="form-grid" data-appliance-id={appliance.id}>
      <div class="plan-hero pels-hero device-detail-live-status" data-appliance-hero>
        <div class="plan-hero__section">
          <div class="plan-hero__headline-row">
            <span class="plan-hero__headline device-detail-live-status__state" role="status" data-appliance-status>
              {headline}
            </span>
          </div>
          {detail !== undefined && (
            <span class="plan-hero__subline plan-hero__subline--muted device-detail-live-status__fact" data-appliance-status-detail>
              {detail}
            </span>
          )}
          {needLine !== null && (
            <span class="plan-hero__subline device-detail-live-status__reason pels-text-status-line" data-appliance-need>
              {needLine}
            </span>
          )}
        </div>
      </div>
      {keyNeeded && (
        <div class="settings-form-card" data-appliance-key>
          <HomeyApiKeyBlock keyAccess={keyAccess} copy={KEY_COPY} />
        </div>
      )}
      <div class="settings-form-card" data-appliance-settings>
        {/* The description sits under the row, full width, so it stays a short paragraph at 320 px. */}
        <div>
          <label class="md-switch-row">
            <MdSwitch
              key={`enabled-${String(settings.enabled)}`}
              aria-label={`Let PELS start ${name}`}
              aria-describedby="appliance-enabled-hint"
              selected={settings.enabled}
              data-appliance-field="enabled"
              onChange={(event: Event) => onChange({ enabled: readSwitchSelected(event) })}
            />
            <span class="md-switch-row__content">
              <span class="md-switch-row__label pels-text-settings-label">Let PELS start this appliance</span>
            </span>
          </label>
          <p class="pels-card-supporting" id="appliance-enabled-hint">When you turn on remote start on the machine, PELS starts the program once, at the cheapest time before Ready by. Turn this off to cancel a planned run.</p>
        </div>
        <label class="field">
          <span class="field__label pels-text-settings-label">Ready by</span>
          <input type="time" class="smart-task-edit__time-input" value={settings.readyBy}
            aria-label={`${name} ready by`} data-appliance-field="readyBy"
            onChange={(event) => {
              const readyBy = fieldValue(event);
              if (isApplianceTimeOfDay(readyBy)) onChange({ readyBy });
            }} />
          <span class="field__hint">The target finish time for each run. Changing it moves a planned run.</span>
        </label>
        {!priceOnly && <MaximumPowerField name={name} maximumW={settings.maximumW} onChange={onChange} />}
        {canPause && (
          <div>
            <label class="md-switch-row">
              <MdSwitch
                key={`pause-${String(settings.pauseEnabled)}`}
                aria-label={`Pause ${name} when nothing else can be limited`}
                aria-describedby="appliance-pause-hint"
                selected={settings.pauseEnabled}
                data-appliance-field="pauseEnabled"
                onChange={(event: Event) => onChange({ pauseEnabled: readSwitchSelected(event) })}
              />
              <span class="md-switch-row__content">
                <span class="md-switch-row__label pels-text-settings-label">Pause when nothing else can be limited</span>
              </span>
            </label>
            <p class="pels-card-supporting" id="appliance-pause-hint">PELS pauses the program only when every other device is already limited and your home is still over your limit, at most once an hour. It resumes its own pause when there is room, at the latest by the end of the next hour. A paused program can finish after Ready by.</p>
          </div>
        )}
      </div>
    </div>
  );
}
