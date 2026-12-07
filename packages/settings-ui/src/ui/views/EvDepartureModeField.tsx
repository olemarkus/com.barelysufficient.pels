import type { EvDepartureMode } from '../../../../contracts/src/deferredObjectiveSettings.ts';
import type { SmartTaskEditSnapshot } from '../smartTaskEdit.ts';
import { MdFilledSelect, MdSelectOption } from './materialWebJSX.tsx';

const MODES = [
  ['ordinary', 'Cheapest times'],
  ['latest', 'Close to ready-by'],
  ['preheat', 'Final charge near ready-by'],
] as const;

type EvDepartureModeFieldProps = {
  mode: EvDepartureMode;
  supportsPreheat: boolean;
  disabled: boolean;
  onChange: (mode: EvDepartureMode) => void;
};

export const EvDepartureModeField = ({ mode, supportsPreheat, disabled, onChange }: EvDepartureModeFieldProps) => {
  const options = MODES.filter(([id]) => id !== 'preheat' || supportsPreheat || mode === 'preheat');
  return (
    <div class="field">
      <MdFilledSelect label="When to charge" value={mode} disabled={disabled} onChange={(event: Event) => {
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
      {mode === 'latest' && <small class="field__hint">Uses later charging times when they can meet the goal.</small>}
      {mode === 'preheat' && (
        <small class="field__hint">
          {supportsPreheat
            ? 'Reserves a small final charge at low current. Turn on preheating in your car separately.'
            : 'This charger cannot schedule a final low-current charge right now.'}
        </small>
      )}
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
