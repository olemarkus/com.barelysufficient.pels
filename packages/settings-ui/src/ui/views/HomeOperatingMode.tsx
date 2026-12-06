import { MAIN_HOME_NAME } from '../homeScopeCopy.ts';
import type { OperatingModeSnapshot } from '../operatingMode.ts';
import { MdOutlinedButton, MdTextButton } from './materialWebJSX.tsx';

type Props = {
  mode: OperatingModeSnapshot | null;
  hasAreas: boolean;
  healthy: boolean;
  reviewing: boolean;
  simulating: boolean;
  busy: boolean;
  error: string | null;
  onChange: () => void;
  onCancel: () => void;
};

export const HomeOperatingMode = ({
  mode, hasAreas, healthy, reviewing, simulating, busy, error, onChange, onCancel,
}: Props) => {
  const heading = hasAreas ? `${MAIN_HOME_NAME} control` : 'Home control';
  if (!mode) return <div class="field">
    <span class="field__label pels-text-settings-label">{heading}</span>
    <p class="field__hint">Home control settings could not be read.</p>
  </div>;
  const priceOnly = mode.mode === 'price_only';
  const ChangeButton = priceOnly || reviewing ? MdOutlinedButton : MdTextButton;
  const changeLabel = priceOnly ? 'Use whole-home meter' : 'Use prices without a meter';
  return <div class="field">
    <span class="field__label pels-text-settings-label">{heading}</span>
    <p class="field__hint">{priceOnly
      ? "PELS follows electricity prices and each device's own readings. "
        + 'Connect a whole-home meter to add power limits, the daily budget and solar surplus control.'
      : 'PELS uses whole-home power readings to keep the home within its limits, '
        + 'follow the daily budget and use solar surplus.'}</p>
    {reviewing && <p class="pels-notice-info">{priceOnly
      ? 'PELS will use live whole-home readings and your saved meter-based settings.'
      : 'Switching to prices only pauses peak demand, grid import and main fuse limits, '
        + 'the daily budget and solar surplus control. Your settings are kept and apply again when you switch back.'}</p>}
    {reviewing && !simulating && <p class="pels-card-supporting">
      Simulation mode is off. PELS will apply the new controls to your devices when you confirm.
    </p>}
    {error && <p role="alert" class="pels-notice-warning">{error}</p>}
    <div class="setup-recommendation-card__actions">
      <ChangeButton type="button" disabled={busy || !healthy} onClick={onChange}>
        {reviewing ? 'Confirm change' : changeLabel}
      </ChangeButton>
      {reviewing && <MdTextButton type="button" disabled={busy} onClick={onCancel}>Cancel</MdTextButton>}
    </div>
  </div>;
};
