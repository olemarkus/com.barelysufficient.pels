import { useState } from 'preact/hooks';
import type {
  SettingsUiAppliance, SettingsUiApplianceNeed, SettingsUiApplianceStatus,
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

const unstartedParts = (
  reason: 'not_started' | 'start_refused' | 'cancelled', at: string,
): ApplianceStatusParts => {
  if (reason === 'start_refused') {
    return { headline: `Did not start at ${at}.`, detail: 'The machine refused the start.', join: ' ' };
  }
  return { headline: reason === 'cancelled' ? `Planned run cancelled at ${at}.` : `Did not start by ${at}.` };
};

export function applianceStatusParts(
  status: SettingsUiApplianceStatus, formatTime: (atMs: number) => string,
): ApplianceStatusParts {
  switch (status.kind) {
    case 'idle':
      return status.unstarted ? unstartedParts(status.unstarted.reason, formatTime(status.unstarted.atMs))
        : { headline: 'No run planned' };
    case 'armed': {
      const readyBy = `Ready by ${formatTime(status.readyByMs)}`;
      if (status.start.kind === 'planned') {
        return { headline: `Starts ${formatTime(status.start.atMs)}`, detail: readyBy, join: ' · ' };
      }
      if (status.start.kind === 'waiting_for_room') {
        return { headline: 'Starts when there is room under your limit', detail: readyBy, join: ' · ' };
      }
      return { headline: readyBy, detail: 'Start time not chosen yet', join: ' · ' };
    }
    case 'starting': return { headline: 'Starting' };
    case 'running':
      return status.started ? {
        headline: `Started ${formatTime(status.started.atMs)}`,
        detail: `Ready by ${formatTime(status.started.readyByMs)}`, join: ' · ',
      } : { headline: 'Running' };
    case 'paused': return { headline: status.by === 'pels' ? 'Paused by PELS' : 'Paused' };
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
export function applianceStatusText(status: SettingsUiApplianceStatus, formatTime: (atMs: number) => string): string {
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
  helper: 'Enter the highest power this appliance draws. PELS starts the program, and resumes it after a pause, only when there is room for that amount under your limit.',
  empty: 'Without a Maximum power, PELS starts the program at the cheapest time without waiting for room under your limit.',
  invalid: 'Enter the maximum power in whole watts.',
} as const;

/**
 * The Maximum power field, in the last-resort field's markup. A whole number
 * of watts saves on change and an emptied field clears it; anything else
 * stays a draft that says how to fix it and saves nothing.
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
  const invalid = shown !== '' && !isLastResortMaximumW(Number(shown));
  const hint = invalid ? APPLIANCE_MAXIMUM_POWER_TEXT.invalid
    : (shown === '' ? APPLIANCE_MAXIMUM_POWER_TEXT.empty : APPLIANCE_MAXIMUM_POWER_TEXT.helper);
  return (
    <div class="md-field-row">
      <MdFilledTextField type="number" min="1" step="1" inputmode="numeric" label="Maximum power" suffix-text="W"
        value={shown} aria-label={`${name} maximum power`} data-appliance-field="maximumW"
        aria-describedby="appliance-maximum-help"
        onInput={(event: Event) => setDraft(fieldValue(event))}
        onChange={(event: Event) => {
          const value = fieldValue(event).trim();
          const watts = value === '' ? undefined : Number(value);
          if (watts !== undefined && !isLastResortMaximumW(watts)) {
            setDraft(value);
            return;
          }
          // Saved: the field shows the saved value again, also when the write is put back.
          setDraft(null);
          onChange({ maximumW: watts });
        }} />
      <small class="field__hint" id="appliance-maximum-help" aria-live="polite" data-appliance-maximum-help>{hint}</small>
    </div>
  );
}

export type ApplianceDetailProps = {
  appliance: SettingsUiAppliance;
  settings: ApplianceSettings;
  /** Main runs price-only control: no room is checked, so Maximum power is not offered. */
  priceOnly: boolean;
  keyAccess: HomeyApiKeyAccessProps;
  /** Formats a time as the home's clock shows it, `HH:MM`. */
  formatTime(atMs: number): string;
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
        <label class="md-switch-row">
          <MdSwitch
            key={`enabled-${String(settings.enabled)}`}
            aria-label={`Let PELS start ${name}`}
            selected={settings.enabled}
            data-appliance-field="enabled"
            onChange={(event: Event) => onChange({ enabled: readSwitchSelected(event) })}
          />
          <span class="md-switch-row__content">
            <span class="md-switch-row__label pels-text-settings-label">Let PELS start this appliance</span>
            <span class="field__hint">When you turn on remote start on the machine, PELS starts the program once, at the cheapest time before Ready by. Turn this off to cancel a planned run.</span>
          </span>
        </label>
        <label class="field">
          <span class="field__label pels-text-settings-label">Ready by</span>
          <input type="time" class="smart-task-edit__time-input" value={settings.readyBy}
            aria-label={`${name} ready by`} data-appliance-field="readyBy"
            onChange={(event) => {
              const readyBy = fieldValue(event);
              if (isApplianceTimeOfDay(readyBy)) onChange({ readyBy });
            }} />
          <span class="field__hint">Used each time you turn on remote start on the machine. Changing it moves a planned run.</span>
        </label>
        {!priceOnly && <MaximumPowerField name={name} maximumW={settings.maximumW} onChange={onChange} />}
        {canPause && (
          <label class="md-switch-row">
            <MdSwitch
              key={`pause-${String(settings.pauseEnabled)}`}
              aria-label={`Pause ${name} when nothing else can be limited`}
              selected={settings.pauseEnabled}
              data-appliance-field="pauseEnabled"
              onChange={(event: Event) => onChange({ pauseEnabled: readSwitchSelected(event) })}
            />
            <span class="md-switch-row__content">
              <span class="md-switch-row__label pels-text-settings-label">Pause when nothing else can be limited</span>
              <span class="field__hint">PELS pauses the program only when every other device is already limited and your home is still over your limit, at most once an hour. It resumes the program when there is room, at the latest by the end of the next hour. The program can then finish after Ready by.</span>
            </span>
          </label>
        )}
      </div>
    </div>
  );
}
