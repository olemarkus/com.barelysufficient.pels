import type { InverterCurtailmentDevices } from '../../../../shared-domain/src/settings/inverterCurtailment.ts';
import { isInverterCurtailmentEnabled } from '../../../../shared-domain/src/settings/inverterCurtailment.ts';
import type { InverterControlOption, InverterSetupNeed } from '../../../../contracts/src/inverterControl.ts';
import type { HomeyApiKeyAccessProps } from '../homeyApiKeyAccess.ts';
import { HOMEY_API_KEY_HINT, HomeyApiKeyBlock } from './HomeyApiKeyBlock.tsx';
import type { HomeyApiKeyCopy } from './HomeyApiKeySetup.tsx';
import { MdOutlinedButton, MdSwitch } from './materialWebJSX.tsx';

export type InverterSettingsRead = {
  devices: InverterControlOption[];
  selected: InverterCurtailmentDevices;
};

export type InverterCurtailmentSettingsProps = {
  read: InverterSettingsRead | null;
  busy: boolean;
  error: string;
  keyAccess: HomeyApiKeyAccessProps;
  onEnabledChange(deviceId: string, enabled: boolean): void;
  onRetry(): void;
};

const SETUP_NEED_TEXT: Record<Exclude<InverterSetupNeed, 'none'>, string> = {
  homey_api_key: 'Add a Homey API key with Flow permission to let PELS control this inverter.',
  flow_permission: 'The key needs Flow permission. Replace it with a key that has this permission.',
  app_action: 'The action PELS needs is missing. Update the inverter’s app in Homey.',
};

const KEY_COPY: HomeyApiKeyCopy = {
  states: {
    not_configured: 'A Homey API key is needed for PELS to control these inverters.',
    not_checked: 'Check the saved key to let PELS control these inverters.',
    ready: 'API key verified.',
    permission_denied: 'The key needs Flow permission. Replace it with a key that has this permission.',
    unavailable: 'Homey access is unavailable. Check the key and try again.',
  },
  hint: HOMEY_API_KEY_HINT,
};

/** Inverter opt-in, beside the contract whose price drives it. */
export function InverterCurtailmentSettings({
  read, busy, error, keyAccess, onEnabledChange, onRetry,
}: InverterCurtailmentSettingsProps) {
  return (
    <section class="form-grid" aria-label="Avoid paying to export">
      <h4 class="section-title">Avoid paying to export</h4>
      <p>
        PELS reduces excess solar when your export price is below zero. Your home can still
        use solar, and your inverter returns to its previous setting afterwards.
        Include per-kWh fees and credits in the export price.
      </p>
      {read !== null && read.devices.length === 0 && (
        <p>No compatible inverter found. Its Homey app needs to offer a production limit or a zero-export mode PELS supports.</p>
      )}
      {read?.devices.map((device) => (
        <label class="md-switch-row" key={device.id}>
          {/* Material 2.5 keeps the clicked checkbox dirty after a remote value change. */}
          <MdSwitch
            key={String(isInverterCurtailmentEnabled(read.selected, device.id))}
            aria-label={`Avoid paying to export with ${device.name}`}
            selected={isInverterCurtailmentEnabled(read.selected, device.id)}
            disabled={busy}
            onChange={(event) => {
              onEnabledChange(device.id, (event.currentTarget as HTMLElement & { selected: boolean }).selected);
            }}
          />
          <span class="md-switch-row__content">
            <span class="md-switch-row__label pels-text-settings-label">{device.name}</span>
            {device.setupNeed !== 'none' && (
              <span class="field__hint">{SETUP_NEED_TEXT[device.setupNeed]}</span>
            )}
          </span>
        </label>
      ))}
      {read?.devices.some((device) => device.usesHomeyApiKey) && (
        <HomeyApiKeyBlock keyAccess={keyAccess} copy={KEY_COPY} />
      )}
      {error && <p role="status">{error}</p>}
      {((error && read === null) || read?.devices.length === 0) && (
        <MdOutlinedButton onClick={onRetry}>{read === null ? 'Retry' : 'Refresh'}</MdOutlinedButton>
      )}
    </section>
  );
}
