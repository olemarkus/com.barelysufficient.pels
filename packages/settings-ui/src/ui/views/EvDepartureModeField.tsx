import type { EvDepartureMode } from '../../../../contracts/src/deferredObjectiveSettings.ts';
import {
  EV_DEPARTURE_MODE_LABEL, EV_DEPARTURE_MODE_OPTIONS, getEvDepartureModeHint,
} from '../../../../shared-domain/src/smartTaskCopy/departureCopy.ts';
import type { SmartTaskEditSnapshot } from '../smartTaskEdit.ts';
import { MdFilledSelect, MdSelectOption } from './materialWebJSX.tsx';

type EvDepartureModeFieldProps = {
  /** Null when nothing is chosen yet, as for a schedule saved without a preference. */
  mode: EvDepartureMode | null;
  supportsPreheat: boolean;
  disabled: boolean;
  onChange: (mode: EvDepartureMode) => void;
};

// Said on the unavailable choice itself, so the form carries no note about a
// choice nobody opened. The full line stays for a saved choice that stopped working.
const FINAL_CHARGE_UNAVAILABLE = 'Needs built-in current control from 6 A';
const FINAL_CHARGE_REQUIREMENTS = 'Final charge near ready-by needs built-in current control with a 6 A minimum '
  + 'on a charger that does not share current. If Charging phases is available, choose Leave to charger.';

export const EvDepartureModeField = ({ mode, supportsPreheat, disabled, onChange }: EvDepartureModeFieldProps) => {
  const canSelectPreheat = supportsPreheat || mode === 'preheat';
  const hint = mode === null ? null : getEvDepartureModeHint(mode, supportsPreheat);
  return (
    <div class="field">
      <MdFilledSelect label={EV_DEPARTURE_MODE_LABEL} value={mode ?? ''} disabled={disabled} onChange={(event: Event) => {
        const value = (event.currentTarget as HTMLElement & { value: string }).value;
        if (value === 'preheat' && !canSelectPreheat) return;
        const option = EV_DEPARTURE_MODE_OPTIONS.find(([id]) => id === value);
        if (option) onChange(option[0]);
      }}>
        {EV_DEPARTURE_MODE_OPTIONS.map(([value, label]) => (
          <MdSelectOption key={value} value={value} displayText={label}
            disabled={value === 'preheat' && !canSelectPreheat}>
            <div slot="headline">{label}</div>
            {value === 'preheat' && !supportsPreheat && <div slot="supporting-text">{FINAL_CHARGE_UNAVAILABLE}</div>}
          </MdSelectOption>
        ))}
      </MdFilledSelect>
      {hint && <small class="field__hint">{hint}</small>}
      {mode === 'preheat' && !supportsPreheat && <small class="field__hint">{FINAL_CHARGE_REQUIREMENTS}</small>}
    </div>
  );
};


type EvDepartureEditFieldProps = Pick<EvDepartureModeFieldProps, 'disabled' | 'onChange'> & {
  snapshot: SmartTaskEditSnapshot;
};

export const EvDepartureEditField = ({ snapshot, disabled, onChange }: EvDepartureEditFieldProps) => {
  const { departure } = snapshot.context;
  const { departureMode } = snapshot.draft;
  if (!departure || !departureMode) return null;
  return <EvDepartureModeField
    mode={departureMode} supportsPreheat={departure.supportsPreheat} disabled={disabled} onChange={onChange}
  />;
};
