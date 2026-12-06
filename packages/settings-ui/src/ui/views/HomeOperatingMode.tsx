import type { OperatingModeSnapshot } from '../operatingMode.ts';
import { MdOutlinedButton, MdTextButton } from './materialWebJSX.tsx';

type Props = {
  mode: OperatingModeSnapshot;
  reviewing: boolean;
  simulating: boolean;
  busy: boolean;
  error: string | null;
  onChange: () => void;
  onCancel: () => void;
};

export const HomeOperatingMode = ({ mode, reviewing, simulating, busy, error, onChange, onCancel }: Props) => {
  const priceOnly = mode.mode === 'price_only';
  return <div class="field">
    <span class="field__label pels-text-settings-label">Main home control</span>
    <p class="field__hint">{priceOnly
      ? 'PELS follows electricity prices. Connect a whole-home meter to add power limits, the daily budget or solar surplus control.'
      : 'PELS uses whole-home power readings. Price-based control and Smart tasks can also run without a whole-home meter.'}</p>
    {reviewing && <p class="pels-notice-info">{priceOnly
      ? 'PELS will use live whole-home readings and your saved meter-based settings.'
      : 'Switching to prices only stops peak demand, grid import and main fuse protection. The daily budget and solar surplus controls also stop.'}</p>}
    {reviewing && !simulating && <p class="pels-card-supporting">
      Simulation mode is off. PELS will apply the new controls to your devices when you confirm.
    </p>}
    {error && <p role="alert" class="pels-notice-warning">{error}</p>}
    <div class="setup-recommendation-card__actions">
      <MdOutlinedButton type="button" disabled={busy} onClick={onChange}>
        {reviewing ? 'Confirm change' : priceOnly ? 'Use whole-home meter' : 'Use prices without a meter'}
      </MdOutlinedButton>
      {reviewing && <MdTextButton type="button" disabled={busy} onClick={onCancel}>Cancel</MdTextButton>}
    </div>
  </div>;
};
