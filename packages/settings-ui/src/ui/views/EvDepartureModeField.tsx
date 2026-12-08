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

export const EvDepartureModeField = ({ mode, supportsPreheat, disabled, onChange }: EvDepartureModeFieldProps) => {
  const options = EV_DEPARTURE_MODE_OPTIONS.filter(([id]) => id !== 'preheat' || supportsPreheat || mode === 'preheat');
  const hint = mode === null ? null : getEvDepartureModeHint(mode, supportsPreheat);
  return (
    <div class="field">
      <MdFilledSelect label={EV_DEPARTURE_MODE_LABEL} value={mode ?? ''} disabled={disabled} onChange={(event: Event) => {
        const value = (event.currentTarget as HTMLElement & { value: string }).value;
        const option = options.find(([id]) => id === value);
        if (option) onChange(option[0]);
      }}>
        {options.map(([value, label]) => (
          <MdSelectOption key={value} value={value} displayText={label}>
            <div slot="headline">{label}</div>
          </MdSelectOption>
        ))}
      </MdFilledSelect>
      {hint && <small class="field__hint">{hint}</small>}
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
